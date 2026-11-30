import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { AppRegistry, AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentConnectionSummariesAtom } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import {
  ANDROID_THREAD_WATCH_TASK_KEY,
  postAndroidLocalThreadAlert,
  requestAndroidBatteryExemptionOnce,
  setAndroidThreadWatchState,
  supportsAndroidThreadWatch,
} from "./androidNotifications";
import { requestAgentNotificationPermission } from "./notificationPermissions";
import { getAgentAwarenessRegistrationStatus } from "./remoteRegistration";
import {
  advanceThreadWatch,
  EMPTY_THREAD_WATCH_STATE,
  resolveThreadWatchKeepAlive,
  watchedThreadFromShell,
  type ThreadAlert,
  type ThreadWatchConnectionPhase,
  type ThreadWatchState,
} from "./threadWatch";

interface WatchedEnvironment {
  readonly environmentId: string;
  readonly phase: ThreadWatchConnectionPhase;
  /** Connected, with a live thread list rather than a cached or resyncing one. */
  readonly live: boolean;
}

const threadWatchEnvironmentsAtom = Atom.make((get): ReadonlyArray<WatchedEnvironment> =>
  get(environmentConnectionSummariesAtom).map((summary) => {
    const connected = summary.isEnabled && summary.connectionState === "connected";
    return {
      environmentId: summary.environmentId,
      phase: summary.isEnabled ? summary.connectionState : "available",
      live:
        connected && get(environmentShell.stateValueAtom(summary.environmentId)).status === "live",
    };
  }),
).pipe(Atom.withLabel("thread-watch-environments"));

function projectNames(): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const project of appAtomRegistry.get(environmentProjects.projectsAtom)) {
    names.set(
      JSON.stringify([project.environmentId, project.id]),
      project.isScratch === true ? "No project" : project.title,
    );
  }
  return names;
}

function postAlert(alert: ThreadAlert): void {
  // A device registered for relay push already gets this alert from the server.
  if (getAgentAwarenessRegistrationStatus() === "registered") return;
  postAndroidLocalThreadAlert({
    alert_id: alert.id,
    alert_title: alert.title,
    alert_body: alert.body,
    alert_path: alert.deepLink,
    alert_group: `thread-watch:${alert.environmentId}/${alert.threadId}`,
  });
}

/**
 * Keeps the native keep-alive's headless JS task pending until the app is opened again; the
 * service also ends it natively. While it is pending React Native keeps firing timers.
 */
function registerKeepAliveTask(): void {
  AppRegistry.registerHeadlessTask(
    ANDROID_THREAD_WATCH_TASK_KEY,
    () => () =>
      new Promise<void>((resolve) => {
        if (AppState.currentState === "active") {
          resolve();
          return;
        }
        const subscription = AppState.addEventListener("change", (state) => {
          if (state !== "active") return;
          subscription.remove();
          resolve();
        });
      }),
  );
}

/**
 * App-lifetime watcher for Android builds without relay push: notices threads that finish,
 * fail or wait on the user across every connected environment and posts a local notification
 * that opens the thread. While anything is connected, backgrounding the app starts a
 * foreground service so the connection, and this watcher, keep running.
 */
export function installThreadFinishedNotifications(): () => void {
  if (Platform.OS !== "android" || !supportsAndroidThreadWatch()) return () => undefined;
  registerKeepAliveTask();

  let disposed = false;
  let state: ThreadWatchState = EMPTY_THREAD_WATCH_STATE;
  let scheduled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerAtMs: number | null = null;
  let lastConnectedAtMs: number | null = null;
  let permissionRequested = false;
  let reported: string | null = null;

  const armTimer = (atMs: number | null, nowMs: number) => {
    if (atMs === timerAtMs) return;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    timerAtMs = atMs;
    if (atMs === null) return;
    timer = setTimeout(
      () => {
        timer = null;
        timerAtMs = null;
        evaluate();
      },
      Math.max(0, atMs - nowMs),
    );
  };

  const requestPermissionOnce = () => {
    if (permissionRequested || AppState.currentState !== "active") return;
    permissionRequested = true;
    void Effect.runPromise(
      requestAgentNotificationPermission.pipe(
        Effect.orElseSucceed(() => ({ type: "denied", canAskAgain: false }) as const),
      ),
    ).then((result) => {
      if (disposed) return;
      // Ask about battery optimization only once notifications can actually be shown.
      if (result.type === "granted") requestAndroidBatteryExemptionOnce();
      schedule();
    });
  };

  function evaluate(): void {
    scheduled = false;
    if (disposed) return;
    const nowMs = Date.now();
    const environments = appAtomRegistry.get(threadWatchEnvironmentsAtom);
    const names = projectNames();
    const threads = appAtomRegistry
      .get(environmentThreadShells.navigationThreadShellsAtom)
      .map((thread) =>
        watchedThreadFromShell(
          thread,
          names.get(JSON.stringify([thread.environmentId, thread.projectId])) ?? "",
        ),
      );
    const result = advanceThreadWatch(state, {
      nowMs,
      environmentIds: new Set(environments.map((environment) => environment.environmentId)),
      liveEnvironmentIds: new Set(
        environments.filter((environment) => environment.live).map((e) => e.environmentId),
      ),
      threads,
    });
    state = result.state;
    for (const alert of result.alerts) postAlert(alert);

    if (environments.some((environment) => environment.phase === "connected")) {
      lastConnectedAtMs = nowMs;
      requestPermissionOnce();
    }
    const keepAlive = resolveThreadWatchKeepAlive({
      phases: environments.map((environment) => environment.phase),
      lastConnectedAtMs,
      nowMs,
    });
    const report = JSON.stringify([
      keepAlive.wanted,
      result.runningCount,
      keepAlive.connectedCount,
    ]);
    if (report !== reported) {
      reported = report;
      setAndroidThreadWatchState(keepAlive.wanted, result.runningCount, keepAlive.connectedCount);
    }

    const checks = [result.nextCheckAtMs, keepAlive.recheckAtMs].filter(
      (atMs): atMs is number => atMs !== null,
    );
    armTimer(checks.length === 0 ? null : Math.min(...checks), nowMs);
  }

  // Shell lists change on every streaming tick; evaluate once per burst.
  function schedule(): void {
    if (scheduled || disposed) return;
    scheduled = true;
    void Promise.resolve().then(evaluate);
  }

  const unsubscribers = [
    appAtomRegistry.subscribe(environmentThreadShells.navigationThreadShellsAtom, schedule),
    appAtomRegistry.subscribe(threadWatchEnvironmentsAtom, schedule),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, schedule),
  ];
  const appState = AppState.addEventListener("change", schedule);
  schedule();

  return () => {
    disposed = true;
    for (const unsubscribe of unsubscribers) unsubscribe();
    appState.remove();
    if (timer !== null) clearTimeout(timer);
    setAndroidThreadWatchState(false, 0, 0);
  };
}
