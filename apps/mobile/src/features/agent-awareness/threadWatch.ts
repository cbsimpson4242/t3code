import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { encodeThreadDeepLink } from "./notificationPayload";

/**
 * What a thread is doing, as far as alerts care. `busy` covers everything that is still
 * working toward a result, including a parent parked on agents it started. `stopped` is a run
 * the user cancelled or interrupted, which never alerts.
 */
export type ThreadWatchPhase =
  | "busy"
  | "finished"
  | "failed"
  | "approval"
  | "input"
  | "stopped"
  | "idle";

export type ThreadAlertOutcome = "finished" | "failed" | "approval" | "input";

export interface WatchedThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly projectName: string;
  readonly phase: ThreadWatchPhase;
  /** The latest run; a new id means a new turn. */
  readonly runId: string | null;
  /** Identifies the open approval or question, so each new one alerts once. */
  readonly requestId: string | null;
  /** Settled threads have been dealt with; a finish that settles during the hold stays quiet. */
  readonly settled: boolean;
}

export interface ThreadWatchInput {
  readonly nowMs: number;
  /** Every environment the app knows; memory of the others is dropped. */
  readonly environmentIds: ReadonlySet<string>;
  /** Environments that are connected and whose thread list is live (not cached or resyncing). */
  readonly liveEnvironmentIds: ReadonlySet<string>;
  readonly threads: ReadonlyArray<WatchedThread>;
}

export interface ThreadAlert {
  /** Stable per thread, run and outcome: the dedupe key, also used as the notification id. */
  readonly id: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly outcome: ThreadAlertOutcome;
  readonly title: string;
  readonly body: string;
  readonly deepLink: string;
}

interface ThreadMemory {
  readonly phase: ThreadWatchPhase;
  readonly runId: string | null;
  readonly requestId: string | null;
  /** Mid-run: working, or paused on an approval or question that resumes the run. */
  readonly active: boolean;
}

interface PendingFinish {
  readonly dueAtMs: number;
  readonly runId: string | null;
}

export interface ThreadWatchState {
  /** Environments whose first live snapshot has been recorded as the starting point. */
  readonly baselined: ReadonlySet<string>;
  readonly threads: ReadonlyMap<string, ThreadMemory>;
  /** Finishes waiting out the confirmation hold, by thread key. */
  readonly pending: ReadonlyMap<string, PendingFinish>;
  /** Alert ids already delivered, oldest first, bounded. */
  readonly delivered: ReadonlyArray<string>;
}

export interface ThreadWatchResult {
  readonly state: ThreadWatchState;
  readonly alerts: ReadonlyArray<ThreadAlert>;
  /** When to call again to release held finishes; null when nothing is held. */
  readonly nextCheckAtMs: number | null;
  /** Threads working right now in live environments. */
  readonly runningCount: number;
}

/**
 * A run can end moments before its continuation starts (the server's relay waits the same
 * five seconds), so a finish is held briefly and dropped if the thread picks up again.
 */
export const THREAD_FINISH_HOLD_MS = 5_000;
const DELIVERED_CAPACITY = 256;

export const EMPTY_THREAD_WATCH_STATE: ThreadWatchState = {
  baselined: new Set(),
  threads: new Map(),
  pending: new Map(),
  delivered: [],
};

export function watchedThreadKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

function isActivePhase(phase: ThreadWatchPhase): boolean {
  return phase === "busy" || phase === "approval" || phase === "input";
}

/** Mirrors the server's agent-awareness phases, plus the user-stopped case. */
export function resolveThreadWatchPhase(
  thread: Pick<EnvironmentThreadShell, "source" | "pendingSubagentRequest">,
): ThreadWatchPhase {
  const source = thread.source;
  const request = source.pendingRuntimeRequest;
  if (request?.kind === "user_input" || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  if (
    (request !== null && request !== undefined && request.kind !== "auth_refresh") ||
    thread.pendingSubagentRequest === "approval"
  ) {
    return "approval";
  }
  const holds = backgroundWorkHoldsCompletion(source.pendingBackgroundTasks ?? []);
  switch (source.activityRunStatus ?? source.status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return "busy";
    case "completed":
      if (holds) return "busy";
      return source.latestRunStopRequested === true ? "stopped" : "finished";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "stopped";
    case "idle":
      return holds ? "busy" : "idle";
  }
}

export function watchedThreadFromShell(
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "title" | "source" | "pendingSubagentRequest" | "settledOverride"
  >,
  projectName: string,
): WatchedThread {
  const phase = resolveThreadWatchPhase(thread);
  const request = thread.source.pendingRuntimeRequest;
  return {
    environmentId: thread.environmentId,
    threadId: thread.id,
    title: thread.title,
    projectName,
    phase,
    runId: thread.source.latestRunId,
    requestId:
      phase === "approval" || phase === "input"
        ? (request?.id ?? `subagent-${thread.pendingSubagentRequest ?? phase}`)
        : null,
    settled: thread.settledOverride === "settled",
  };
}

const OUTCOME_LABEL: Record<ThreadAlertOutcome, string> = {
  finished: "Finished",
  failed: "Failed",
  approval: "Needs your approval",
  input: "Waiting for your input",
};

export function threadAlertBody(projectName: string, outcome: ThreadAlertOutcome): string {
  const project = projectName.trim();
  return project.length === 0 ? OUTCOME_LABEL[outcome] : `${project} · ${OUTCOME_LABEL[outcome]}`;
}

function alertFor(thread: WatchedThread, outcome: ThreadAlertOutcome): ThreadAlert | null {
  const deepLink = encodeThreadDeepLink({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
  });
  if (deepLink === null) return null;
  const turn =
    outcome === "approval" || outcome === "input"
      ? `${thread.runId ?? "no-run"}:${thread.requestId ?? outcome}`
      : (thread.runId ?? "no-run");
  const title = thread.title.trim();
  return {
    id: `thread-watch:${thread.environmentId}/${thread.threadId}:${turn}:${outcome}`,
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    outcome,
    title: title.length === 0 ? "Untitled thread" : title,
    body: threadAlertBody(thread.projectName, outcome),
    deepLink,
  };
}

/**
 * One step of the watcher. Only connected environments with a live thread list are compared,
 * so a disconnect freezes their memory and a reconnect catches up; an environment's first live
 * snapshot is only recorded. Alerts are deduped by thread, run and outcome.
 */
export function advanceThreadWatch(
  state: ThreadWatchState,
  input: ThreadWatchInput,
): ThreadWatchResult {
  const threads = new Map(state.threads);
  const pending = new Map(state.pending);
  const baselined = new Set(state.baselined);
  const delivered = [...state.delivered];
  const deliveredSet = new Set(delivered);
  const alerts: ThreadAlert[] = [];
  const emit = (thread: WatchedThread, outcome: ThreadAlertOutcome) => {
    const alert = alertFor(thread, outcome);
    if (alert === null || deliveredSet.has(alert.id)) return;
    deliveredSet.add(alert.id);
    delivered.push(alert.id);
    alerts.push(alert);
  };

  // Forget environments that were removed, so re-adding one starts from a fresh baseline.
  for (const environmentId of baselined) {
    if (!input.environmentIds.has(environmentId)) baselined.delete(environmentId);
  }
  for (const key of threads.keys()) {
    const [environmentId] = JSON.parse(key) as [string, string];
    if (!input.environmentIds.has(environmentId)) {
      threads.delete(key);
      pending.delete(key);
    }
  }

  const current = new Map<string, WatchedThread>();
  const seenByEnvironment = new Map<string, Set<string>>();
  let runningCount = 0;
  for (const thread of input.threads) {
    if (!input.liveEnvironmentIds.has(thread.environmentId)) continue;
    const key = watchedThreadKey(thread.environmentId, thread.threadId);
    current.set(key, thread);
    let seen = seenByEnvironment.get(thread.environmentId);
    if (seen === undefined) {
      seen = new Set();
      seenByEnvironment.set(thread.environmentId, seen);
    }
    seen.add(key);
    if (thread.phase === "busy") runningCount += 1;

    const prev = threads.get(key);
    if (baselined.has(thread.environmentId) && prev !== undefined) {
      const newRun = thread.runId !== null && thread.runId !== prev.runId;
      const wasWorking = prev.active || newRun;
      switch (thread.phase) {
        case "finished": {
          const held = pending.get(key);
          if (wasWorking && held?.runId !== thread.runId) {
            pending.set(key, { dueAtMs: input.nowMs + THREAD_FINISH_HOLD_MS, runId: thread.runId });
          }
          break;
        }
        case "failed":
          pending.delete(key);
          if (wasWorking) emit(thread, "failed");
          break;
        case "approval":
        case "input":
          pending.delete(key);
          if (
            wasWorking &&
            (prev.phase !== thread.phase || prev.requestId !== thread.requestId || newRun)
          ) {
            emit(thread, thread.phase);
          }
          break;
        case "busy":
        case "stopped":
        case "idle":
          // Picking up again drops a held finish; its continuation alerts when it ends.
          pending.delete(key);
          break;
      }
    }
    threads.set(key, {
      phase: thread.phase,
      runId: thread.runId,
      requestId: thread.requestId,
      active: isActivePhase(thread.phase),
    });
  }

  // A live environment no longer listing a thread archived or deleted it.
  for (const environmentId of input.liveEnvironmentIds) {
    const seen = seenByEnvironment.get(environmentId) ?? new Set<string>();
    if (baselined.has(environmentId)) {
      for (const key of threads.keys()) {
        if (!seen.has(key) && (JSON.parse(key) as [string, string])[0] === environmentId) {
          threads.delete(key);
          pending.delete(key);
        }
      }
    }
    baselined.add(environmentId);
  }

  // Release held finishes whose thread is still finished on the same run.
  let nextCheckAtMs: number | null = null;
  for (const [key, hold] of pending) {
    const thread = current.get(key);
    if (thread === undefined) continue; // Environment not live right now; wait for it.
    if (thread.phase !== "finished" || thread.runId !== hold.runId) {
      pending.delete(key);
      continue;
    }
    if (hold.dueAtMs <= input.nowMs) {
      pending.delete(key);
      if (!thread.settled) emit(thread, "finished");
      continue;
    }
    nextCheckAtMs = nextCheckAtMs === null ? hold.dueAtMs : Math.min(nextCheckAtMs, hold.dueAtMs);
  }

  return {
    state: {
      baselined,
      threads,
      pending,
      delivered:
        delivered.length > DELIVERED_CAPACITY ? delivered.slice(-DELIVERED_CAPACITY) : delivered,
    },
    alerts,
    nextCheckAtMs,
    runningCount,
  };
}

export type ThreadWatchConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";

/** How long a lost connection keeps the background service up while it reconnects. */
export const THREAD_WATCH_RECONNECT_GRACE_MS = 10 * 60_000;

/**
 * Whether the background connection should be kept: an environment is connected, or one that
 * was connected recently is reconnecting (dropping the service would stop its retries).
 */
export function resolveThreadWatchKeepAlive(input: {
  readonly phases: ReadonlyArray<ThreadWatchConnectionPhase>;
  readonly lastConnectedAtMs: number | null;
  readonly nowMs: number;
}): {
  readonly wanted: boolean;
  readonly connectedCount: number;
  readonly recheckAtMs: number | null;
} {
  const connectedCount = input.phases.filter((phase) => phase === "connected").length;
  if (connectedCount > 0) return { wanted: true, connectedCount, recheckAtMs: null };
  const recovering = input.phases.some(
    (phase) =>
      phase === "connecting" ||
      phase === "reconnecting" ||
      phase === "offline" ||
      phase === "error",
  );
  if (!recovering || input.lastConnectedAtMs === null) {
    return { wanted: false, connectedCount, recheckAtMs: null };
  }
  const graceEndsAtMs = input.lastConnectedAtMs + THREAD_WATCH_RECONNECT_GRACE_MS;
  return graceEndsAtMs > input.nowMs
    ? { wanted: true, connectedCount, recheckAtMs: graceEndsAtMs }
    : { wanted: false, connectedCount, recheckAtMs: null };
}
