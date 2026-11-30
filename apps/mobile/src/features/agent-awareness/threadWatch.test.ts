import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceThreadWatch,
  EMPTY_THREAD_WATCH_STATE,
  resolveThreadWatchKeepAlive,
  resolveThreadWatchPhase,
  THREAD_FINISH_HOLD_MS,
  THREAD_WATCH_RECONNECT_GRACE_MS,
  threadAlertBody,
  watchedThreadFromShell,
  type ThreadAlert,
  type ThreadWatchInput,
  type ThreadWatchPhase,
  type ThreadWatchState,
  type WatchedThread,
} from "./threadWatch";

const ENV = "env-1";

function thread(phase: ThreadWatchPhase, overrides: Partial<WatchedThread> = {}): WatchedThread {
  return {
    environmentId: ENV,
    threadId: "thread-1",
    title: "Fix the login page",
    projectName: "Website",
    phase,
    runId: "run-1",
    requestId: phase === "approval" || phase === "input" ? "request-1" : null,
    settled: false,
    ...overrides,
  };
}

function input(
  threads: ReadonlyArray<WatchedThread>,
  nowMs: number,
  options: { readonly live?: ReadonlyArray<string>; readonly known?: ReadonlyArray<string> } = {},
): ThreadWatchInput {
  return {
    nowMs,
    environmentIds: new Set(options.known ?? [ENV]),
    liveEnvironmentIds: new Set(options.live ?? [ENV]),
    threads,
  };
}

/** Runs the steps in order and returns every alert with the final state. */
function run(
  steps: ReadonlyArray<ThreadWatchInput>,
  start: ThreadWatchState = EMPTY_THREAD_WATCH_STATE,
) {
  let state = start;
  const alerts: ThreadAlert[] = [];
  let last = null as ReturnType<typeof advanceThreadWatch> | null;
  for (const step of steps) {
    last = advanceThreadWatch(state, step);
    state = last.state;
    alerts.push(...last.alerts);
  }
  return { state, alerts, last: last! };
}

describe("advanceThreadWatch", () => {
  it("alerts once when a running thread finishes, after the confirmation hold", () => {
    const first = run([input([thread("busy")], 0), input([thread("finished")], 1_000)]);
    expect(first.alerts).toEqual([]);
    expect(first.last.nextCheckAtMs).toBe(1_000 + THREAD_FINISH_HOLD_MS);

    const released = run([input([thread("finished")], 1_000 + THREAD_FINISH_HOLD_MS)], first.state);
    expect(released.alerts).toEqual([
      {
        id: "thread-watch:env-1/thread-1:run-1:finished",
        environmentId: ENV,
        threadId: "thread-1",
        outcome: "finished",
        title: "Fix the login page",
        body: "Website · Finished",
        deepLink: "/threads/env-1/thread-1",
      },
    ]);
    expect(released.last.nextCheckAtMs).toBeNull();

    const replayed = run(
      [input([thread("finished")], 20_000), input([thread("finished")], 30_000)],
      released.state,
    );
    expect(replayed.alerts).toEqual([]);
  });

  it("drops a held finish when the thread picks up a continuation", () => {
    const { alerts } = run([
      input([thread("busy")], 0),
      input([thread("finished")], 1_000),
      input([thread("busy", { runId: "run-2" })], 2_000),
      input([thread("busy", { runId: "run-2" })], 10_000),
    ]);
    expect(alerts).toEqual([]);

    const later = run([
      input([thread("busy")], 0),
      input([thread("finished")], 1_000),
      input([thread("busy", { runId: "run-2" })], 2_000),
      input([thread("finished", { runId: "run-2" })], 3_000),
      input([thread("finished", { runId: "run-2" })], 3_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(later.alerts.map((alert) => alert.id)).toEqual([
      "thread-watch:env-1/thread-1:run-2:finished",
    ]);
  });

  it("alerts failures immediately and approvals or questions once per request", () => {
    const { alerts } = run([
      input([thread("busy")], 0),
      input([thread("approval")], 1_000),
      input([thread("approval")], 2_000),
      input([thread("busy")], 3_000),
      input([thread("input", { requestId: "request-2" })], 4_000),
      input([thread("input", { requestId: "request-2" })], 5_000),
      input([thread("busy")], 6_000),
      input([thread("failed")], 7_000),
    ]);
    expect(alerts.map((alert) => [alert.outcome, alert.body])).toEqual([
      ["approval", "Website · Needs your approval"],
      ["input", "Website · Waiting for your input"],
      ["failed", "Website · Failed"],
    ]);
  });

  it("finishes after an approval even when the resumed run was never observed busy", () => {
    const { alerts } = run([
      input([thread("busy")], 0),
      input([thread("approval")], 1_000),
      input([thread("finished")], 2_000),
      input([thread("finished")], 2_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(alerts.map((alert) => alert.outcome)).toEqual(["approval", "finished"]);
  });

  it("stays quiet for runs the user stopped", () => {
    const { alerts, last } = run([
      input([thread("busy")], 0),
      input([thread("stopped")], 1_000),
      input([thread("stopped")], 1_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(alerts).toEqual([]);
    expect(last.nextCheckAtMs).toBeNull();
  });

  it("does not alert for threads already settled in the first snapshot", () => {
    const { alerts } = run([
      input(
        [
          thread("finished"),
          thread("failed", { threadId: "thread-2" }),
          thread("approval", { threadId: "thread-3" }),
        ],
        0,
      ),
      input(
        [
          thread("finished"),
          thread("failed", { threadId: "thread-2" }),
          thread("approval", { threadId: "thread-3" }),
        ],
        THREAD_FINISH_HOLD_MS * 2,
      ),
    ]);
    expect(alerts).toEqual([]);
  });

  it("ignores cached snapshots until the environment is live, then baselines", () => {
    const { alerts } = run([
      // Cached shell from the last session still says running.
      input([thread("busy")], 0, { live: [] }),
      // The first live snapshot says it finished long ago: no alert.
      input([thread("finished")], 1_000),
      input([thread("finished")], 1_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(alerts).toEqual([]);
  });

  it("catches up once on a thread that finished during a disconnect", () => {
    const { alerts } = run([
      input([thread("busy")], 0),
      // Disconnected: the stale data is not compared.
      input([thread("busy")], 1_000, { live: [] }),
      input([thread("finished")], 60_000, { live: [] }),
      // Reconnected and live again.
      input([thread("finished")], 120_000),
      input([thread("finished")], 120_000 + THREAD_FINISH_HOLD_MS),
      // Another reconnect replays the same snapshot.
      input([thread("finished")], 130_000, { live: [] }),
      input([thread("finished")], 140_000),
      input([thread("finished")], 140_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(alerts.map((alert) => alert.id)).toEqual(["thread-watch:env-1/thread-1:run-1:finished"]);
  });

  it("keeps a held finish across a disconnect and releases it when live again", () => {
    const { alerts } = run([
      input([thread("busy")], 0),
      input([thread("finished")], 1_000),
      input([thread("finished")], 1_000 + THREAD_FINISH_HOLD_MS, { live: [] }),
      input([thread("finished")], 30_000),
    ]);
    expect(alerts.map((alert) => alert.outcome)).toEqual(["finished"]);
  });

  it("alerts a whole run that started and ended between two snapshots", () => {
    const { alerts } = run([
      input([thread("finished")], 0),
      input([thread("finished", { runId: "run-2" })], 1_000),
      input([thread("finished", { runId: "run-2" })], 1_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(alerts.map((alert) => alert.id)).toEqual(["thread-watch:env-1/thread-1:run-2:finished"]);
  });

  it("stays quiet when the thread is settled before the hold ends", () => {
    const { alerts } = run([
      input([thread("busy")], 0),
      input([thread("finished")], 1_000),
      input([thread("finished", { settled: true })], 1_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(alerts).toEqual([]);
  });

  it("does not alert for threads first seen after the baseline", () => {
    const { alerts } = run([
      input([], 0),
      input([thread("finished")], 1_000),
      input([thread("failed", { threadId: "thread-2" })], 2_000),
      input([thread("finished")], 1_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(alerts).toEqual([]);
  });

  it("forgets archived threads and removed environments", () => {
    const archived = run([
      input([thread("busy")], 0),
      input([], 1_000),
      input([thread("finished")], 2_000),
      input([thread("finished")], 2_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(archived.alerts).toEqual([]);

    const removed = run([
      input([thread("busy")], 0),
      input([], 1_000, { live: [], known: [] }),
      input([thread("finished")], 2_000),
      input([thread("finished")], 2_000 + THREAD_FINISH_HOLD_MS),
    ]);
    expect(removed.alerts).toEqual([]);
    expect(removed.state.threads.size).toBe(1);
  });

  it("tracks environments independently and counts running threads", () => {
    const other = (phase: ThreadWatchPhase) =>
      thread(phase, { environmentId: "env-2", projectName: "API" });
    const known = [ENV, "env-2"];
    const { alerts, last } = run([
      input([thread("busy")], 0, { known }),
      // env-2 connects later; its first snapshot is only a baseline.
      input([thread("busy"), other("finished")], 1_000, { known, live: known }),
      input([thread("busy"), other("busy")], 2_000, { known, live: known }),
      input([thread("busy"), other("failed")], 3_000, { known, live: known }),
    ]);
    expect(alerts.map((alert) => [alert.environmentId, alert.body])).toEqual([
      ["env-2", "API · Failed"],
    ]);
    expect(last.runningCount).toBe(1);
  });

  it("bounds the delivered history", () => {
    let state = run([input([thread("busy")], 0)]).state;
    for (let index = 0; index < 600; index += 1) {
      const step = advanceThreadWatch(
        state,
        input([thread(index % 2 === 0 ? "failed" : "busy", { runId: `run-${index}` })], index),
      );
      state = step.state;
    }
    expect(state.delivered.length).toBe(256);
  });
});

describe("threadAlertBody", () => {
  it("names the project and the outcome", () => {
    expect(threadAlertBody("Website", "finished")).toBe("Website · Finished");
    expect(threadAlertBody("  ", "failed")).toBe("Failed");
  });
});

function shell(
  source: Record<string, unknown>,
  pendingSubagentRequest: EnvironmentThreadShell["pendingSubagentRequest"] = null,
) {
  return {
    environmentId: ENV,
    id: "thread-1",
    title: "Title",
    settledOverride: null,
    pendingSubagentRequest,
    source: {
      latestRunId: "run-1",
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      status: "running",
      ...source,
    },
  } as unknown as EnvironmentThreadShell;
}

describe("resolveThreadWatchPhase", () => {
  it("maps run statuses like the server's agent awareness", () => {
    expect(resolveThreadWatchPhase(shell({ status: "running" }))).toBe("busy");
    expect(resolveThreadWatchPhase(shell({ status: "queued" }))).toBe("busy");
    expect(
      resolveThreadWatchPhase(shell({ status: "completed", activityRunStatus: "running" })),
    ).toBe("busy");
    expect(resolveThreadWatchPhase(shell({ status: "completed" }))).toBe("finished");
    expect(resolveThreadWatchPhase(shell({ status: "failed" }))).toBe("failed");
    expect(resolveThreadWatchPhase(shell({ status: "interrupted" }))).toBe("stopped");
    expect(resolveThreadWatchPhase(shell({ status: "cancelled" }))).toBe("stopped");
    expect(
      resolveThreadWatchPhase(shell({ status: "completed", latestRunStopRequested: true })),
    ).toBe("stopped");
    expect(resolveThreadWatchPhase(shell({ status: "idle" }))).toBe("idle");
  });

  it("keeps a parent busy while work it waits on holds its completion", () => {
    const tasks = [{ kind: "subagent", awaited: false }];
    expect(
      resolveThreadWatchPhase(shell({ status: "completed", pendingBackgroundTasks: tasks })),
    ).toBe("busy");
    expect(resolveThreadWatchPhase(shell({ status: "idle", pendingBackgroundTasks: tasks }))).toBe(
      "busy",
    );
  });

  it("reports requests waiting on the user, including a child's", () => {
    const request = (kind: string) => ({
      id: "request-1",
      kind,
      createdAt: "2026-11-30T00:00:00Z",
    });
    expect(resolveThreadWatchPhase(shell({ pendingRuntimeRequest: request("user_input") }))).toBe(
      "input",
    );
    expect(resolveThreadWatchPhase(shell({ pendingRuntimeRequest: request("command") }))).toBe(
      "approval",
    );
    expect(resolveThreadWatchPhase(shell({ pendingRuntimeRequest: request("auth_refresh") }))).toBe(
      "busy",
    );
    expect(resolveThreadWatchPhase(shell({}, "approval"))).toBe("approval");
    expect(resolveThreadWatchPhase(shell({}, "user_input"))).toBe("input");
  });

  it("builds the watched thread with the request identity", () => {
    expect(
      watchedThreadFromShell(
        shell({ pendingRuntimeRequest: { id: "request-9", kind: "command" } }),
        "Website",
      ),
    ).toEqual({
      environmentId: ENV,
      threadId: "thread-1",
      title: "Title",
      projectName: "Website",
      phase: "approval",
      runId: "run-1",
      requestId: "request-9",
      settled: false,
    });
    expect(watchedThreadFromShell(shell({}, "approval"), "").requestId).toBe("subagent-approval");
  });
});

describe("resolveThreadWatchKeepAlive", () => {
  it("keeps the service while connected, and briefly while reconnecting", () => {
    expect(
      resolveThreadWatchKeepAlive({
        phases: ["connected", "offline"],
        lastConnectedAtMs: 0,
        nowMs: 5,
      }),
    ).toEqual({ wanted: true, connectedCount: 1, recheckAtMs: null });
    expect(
      resolveThreadWatchKeepAlive({
        phases: ["reconnecting"],
        lastConnectedAtMs: 1_000,
        nowMs: 2_000,
      }),
    ).toEqual({
      wanted: true,
      connectedCount: 0,
      recheckAtMs: 1_000 + THREAD_WATCH_RECONNECT_GRACE_MS,
    });
    expect(
      resolveThreadWatchKeepAlive({
        phases: ["reconnecting"],
        lastConnectedAtMs: 1_000,
        nowMs: 1_000 + THREAD_WATCH_RECONNECT_GRACE_MS,
      }),
    ).toEqual({ wanted: false, connectedCount: 0, recheckAtMs: null });
    expect(
      resolveThreadWatchKeepAlive({ phases: ["reconnecting"], lastConnectedAtMs: null, nowMs: 0 }),
    ).toEqual({ wanted: false, connectedCount: 0, recheckAtMs: null });
    expect(
      resolveThreadWatchKeepAlive({ phases: ["error"], lastConnectedAtMs: 0, nowMs: 1 }),
    ).toEqual({ wanted: true, connectedCount: 0, recheckAtMs: THREAD_WATCH_RECONNECT_GRACE_MS });
    expect(
      resolveThreadWatchKeepAlive({
        phases: ["available", "unsupported"],
        lastConnectedAtMs: 0,
        nowMs: 1,
      }),
    ).toEqual({ wanted: false, connectedCount: 0, recheckAtMs: null });
  });
});
