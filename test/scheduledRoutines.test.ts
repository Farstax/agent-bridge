import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDb, type BridgeDb } from "../src/db.js";
import { IDLE_UPGRADE_FENCE_KEY, RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";
import { ProviderFallbackChain } from "../src/providerFallback.js";
import { dispatchInteractiveTurnWithFallback, setUserCliPreference } from "../src/interactiveBot.js";
import {
  buildScheduledInteractiveTurn,
  claimScheduledRoutineOccurrence,
  createScheduledRoutine,
  deleteScheduledRoutine,
  disableScheduledRoutine,
  latestDueScheduledOccurrence,
  nextScheduledRoutineAt,
  listScheduledRoutines,
  requestScheduledRoutineRun,
  scanScheduledRoutines,
  ScheduledRoutineRunner,
  updateScheduledRoutine,
  type ScheduledRoutine,
} from "../src/scheduledRoutines.js";
import { parseScheduledOccurrenceEvidence, scheduledOccurrenceKey } from "../src/scheduledRunCorrelation.js";

const paths: string[] = [];

function setup() {
  const path = join(tmpdir(), `scheduled-routines-${Date.now()}-${Math.random()}.sqlite`);
  paths.push(path);
  return openDb(path, { serviceId: "scheduled-routine-test", runId: "test-process" });
}

function weekly(overrides: Partial<ScheduledRoutine> = {}): ScheduledRoutine {
  return {
    id: "routine-1",
    name: "Morning priorities",
    instruction: "Review current work and tell me the top three priorities.",
    kind: "companion",
    surfaceIdentity: "telegram:interactive",
    chatKey: "-100:42",
    ownerKey: "owner:test",
    timezone: "Europe/Madrid",
    schedule: { type: "weekly", weekdays: [1, 2, 3, 4, 5], time: "08:00" },
    enabled: true,
    createdAt: "2026-08-29T12:00:00.000Z",
    delivery: { chatId: -100, chatType: "supergroup", threadId: 42 },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of paths.splice(0)) try { rmSync(path); } catch { /* already removed */ }
});

describe("routine management while rollout admission is closed", () => {
  const actions: Array<[string, (db: BridgeDb, r: ScheduledRoutine) => unknown]> = [
    ["create", (db, r) => createScheduledRoutine(db, { ...r, id: "new" })],
    ["update", (db, r) => updateScheduledRoutine(db, r.id, r.surfaceIdentity, r.chatKey, r.ownerKey, { name: "changed" })],
    ["disable", (db, r) => disableScheduledRoutine(db, r.id, r.surfaceIdentity, r.chatKey, r.ownerKey)],
    ["delete", (db, r) => deleteScheduledRoutine(db, r.id, r.surfaceIdentity, r.chatKey, r.ownerKey)],
    ["manual trigger", (db, r) => requestScheduledRoutineRun(db, r.id, r.surfaceIdentity, r.chatKey, r.ownerKey)],
  ];

  function snapshot(db: BridgeDb) {
    return db.raw.prepare("SELECT key, value FROM settings WHERE key LIKE 'scheduled-routine%' ORDER BY key").all();
  }

  describe.each(["receipt", "legacy marker"])("%s", (gate) => {
    function closeGate(db: BridgeDb) {
      if (gate === "legacy marker") {
        db.setSetting(IDLE_UPGRADE_FENCE_KEY, "even a malformed marker is closed");
        return () => db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      }
      let closed = true;
      db.raw.function("bridge_admit", { directOnly: true }, value => {
        expect(db.raw.inTransaction).toBe(true);
        if (closed) throw new RolloutAdmissionError();
        return value;
      });
      return () => { closed = false; };
    }

    it.each(actions)("refuses %s without changing the schedule or trigger and accepts a retry after reopening", (_name, action) => {
      const db = setup();
      try {
        const routine = createScheduledRoutine(db, weekly());
        const before = snapshot(db);
        const reopen = closeGate(db);
        expect(() => action(db, routine)).toThrow("workspace_rollout_in_progress");
        expect(snapshot(db)).toEqual(before);
        reopen();
        action(db, routine);
        expect(snapshot(db)).not.toEqual(before);
      } finally { db.close(); }
    });

    it("reads a legacy routine without rewriting it until admission reopens", () => {
      const db = setup();
      try {
        const { delivery: _delivery, ...legacy } = weekly();
        db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("scheduled-routine:v1:routine-1", JSON.stringify(legacy));
        const before = snapshot(db);
        const reopen = closeGate(db);
        expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:test")[0].delivery).toEqual(weekly().delivery);
        expect(snapshot(db)).toEqual(before);
        reopen();
        expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:test")[0].delivery).toEqual(weekly().delivery);
        expect(snapshot(db)).not.toEqual(before);
      } finally { db.close(); }
    });
  });

  it("releases an admitted occurrence when dispatch defers after closing the receipt, without losing the one-shot", async () => {
    const db = setup();
    try {
      const r = createScheduledRoutine(db, weekly({ schedule: { type: "once", localDateTime: "2026-08-31T08:00" } }));
      let closed = false;
      db.raw.function("bridge_admit", { directOnly: true }, value => {
        if (closed) throw new RolloutAdmissionError();
        return value;
      });
      const now = Date.parse("2026-08-31T06:00:30.000Z");
      await scanScheduledRoutines(db, r.surfaceIdentity, async () => {
        closed = true;
        return "deferred";
      }, now);
      expect(listScheduledRoutines(db, r.surfaceIdentity)[0].enabled).toBe(true);
      expect(db.getSetting(scheduledOccurrenceKey(r.id, "2026-08-31T06:00:00.000Z"))).toBeNull();
      closed = false;
      const dispatch = vi.fn(async () => "committed" as const);
      await scanScheduledRoutines(db, r.surfaceIdentity, dispatch, now);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(listScheduledRoutines(db, r.surfaceIdentity)[0].enabled).toBe(false);
    } finally { db.close(); }
  });
});

describe("scheduled companion routines", () => {
  it("stores only an explicitly supplied agreed instruction and scopes management to its conversation owner", () => {
    const db = setup();
    createScheduledRoutine(db, weekly());
    createScheduledRoutine(db, weekly({ id: "other-chat", chatKey: "999", name: "Other chat" }));
    createScheduledRoutine(db, weekly({ id: "other-owner", ownerKey: "owner:other", name: "Other owner" }));

    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:test")).toEqual([
      expect.objectContaining({ id: "routine-1", instruction: "Review current work and tell me the top three priorities.", enabled: true }),
    ]);
    expect(disableScheduledRoutine(db, "other-owner", "telegram:interactive", "-100:42", "owner:test")).toBe(false);
    expect(deleteScheduledRoutine(db, "other-owner", "telegram:interactive", "-100:42", "owner:test")).toBe(false);
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:other")).toHaveLength(1);

    expect(disableScheduledRoutine(db, "routine-1", "telegram:interactive", "-100:42", "owner:test")).toBe(true);
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:test")[0].enabled).toBe(false);
    expect(deleteScheduledRoutine(db, "routine-1", "telegram:interactive", "-100:42", "owner:test")).toBe(true);
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:test")).toEqual([]);
    expect(listScheduledRoutines(db, "telegram:interactive", "999", "owner:test")).toHaveLength(1);
    db.close();
  });

  it("resolves an explicit local recurring schedule in its timezone", () => {
    const due = latestDueScheduledOccurrence(weekly(), Date.parse("2026-08-31T06:00:30.000Z"));
    expect(due).toEqual({ intendedAt: "2026-08-31T06:00:00.000Z", stale: false });
  });

  it("projects the next scheduled wall time using the dispatch timezone and skips nonexistent DST times", () => {
    expect(nextScheduledRoutineAt(weekly(), Date.parse("2026-08-31T06:00:30.000Z"))).toBe("2026-09-01T06:00:00.000Z");
    const sunday = weekly({ createdAt: "2026-03-01T00:00:00.000Z", timezone: "Europe/London",
      schedule: { type: "weekly", weekdays: [7], time: "01:30" } });
    expect(nextScheduledRoutineAt(sunday, Date.parse("2026-03-28T12:00:00.000Z"))).toBe("2026-04-05T00:30:00.000Z");
    expect(nextScheduledRoutineAt({ ...sunday, enabled: false }, Date.parse("2026-03-28T12:00:00.000Z"))).toBeNull();
  });

  it("does not catch up a recurring occurrence that predates routine creation", () => {
    const routine = weekly({ createdAt: "2026-08-31T06:30:00.000Z" });
    expect(latestDueScheduledOccurrence(routine, Date.parse("2026-08-31T06:31:00.000Z"))).toBeNull();
  });

  it("resolves one-shot local time and rejects nonexistent or pre-authority wall times", () => {
    const routine = weekly({
      schedule: { type: "once", localDateTime: "2026-08-30T10:00" },
    });
    expect(latestDueScheduledOccurrence(routine, Date.parse("2026-08-30T08:01:00.000Z"))).toEqual({
      intendedAt: "2026-08-30T08:00:00.000Z",
      stale: false,
    });
    expect(() => createScheduledRoutine(setup(), weekly({
      id: "bad-dst",
      schedule: { type: "once", localDateTime: "2026-03-29T02:30" },
    }))).toThrow(/time|timezone|wall/i);
    expect(() => createScheduledRoutine(setup(), weekly({
      id: "before-authority",
      createdAt: "2026-08-30T08:01:00.000Z",
      schedule: { type: "once", localDateTime: "2026-08-30T10:00" },
    }))).toThrow(/predate routine creation/);
  });

  it.each([
    ["no pending manual trigger or scheduled occurrence", "2026-08-31T05:59:00.000Z", false],
    ["already recorded scheduled occurrence", "2026-08-31T06:01:00.000Z", true],
  ] as const)("does not take a writer lock for %s", async (_case, now, alreadyClaimed) => {
    const db = setup();
    createScheduledRoutine(db, weekly());
    if (alreadyClaimed) {
      expect(claimScheduledRoutineOccurrence(db, "routine-1", "2026-08-31T06:00:00.000Z")).toBe(true);
    }
    const writer = openDb(paths[paths.length - 1], { serviceId: "other-writer", runId: "other-process" });
    const dispatch = vi.fn(async () => {});
    db.raw.pragma("busy_timeout = 0");
    writer.raw.exec("BEGIN IMMEDIATE");
    try {
      await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse(now));
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      writer.raw.exec("ROLLBACK");
      writer.close();
      db.close();
    }
  });

  it("claims one intended occurrence only once across repeated scans", () => {
    const db = setup();
    createScheduledRoutine(db, weekly());
    expect(claimScheduledRoutineOccurrence(db, "routine-1", "2026-08-31T06:00:00.000Z")).toBe(true);
    expect(claimScheduledRoutineOccurrence(db, "routine-1", "2026-08-31T06:00:00.000Z")).toBe(false);
    db.close();
  });

  it("dispatches due routines for another Workstream while one routine is still running", async () => {
    const db = setup();
    createScheduledRoutine(db, weekly({ id: "a-held", chatKey: "held-chat" }));
    createScheduledRoutine(db, weekly({ id: "b-free", chatKey: "free-chat" }));
    let release!: () => void;
    let firstStarted!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const dispatch = vi.fn(async (routine: ScheduledRoutine) => {
      if (routine.id === "a-held") {
        firstStarted();
        await held;
      }
      return "queued" as const;
    });

    const scan = scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-31T06:01:00.000Z"));
    await started;
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
    release();
    await scan;
    db.close();
  });

  it("discovers a newly due Workstream on a later runner tick and joins outstanding dispatch on shutdown", async () => {
    const db = setup();
    const now = Date.parse("2026-08-30T08:01:00.000Z");
    vi.useFakeTimers({ now });
    const firstDispatch = (() => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { release, promise };
    })();
    let started!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    const calls: string[] = [];
    const runner = new ScheduledRoutineRunner(db, "telegram:interactive", async (routine) => {
      calls.push(routine.id);
      if (routine.id === "periodic-a") { started(); await firstDispatch.promise; }
      return "queued";
    }, 60_000);
    createScheduledRoutine(db, weekly({ id: "periodic-a", schedule: { type: "once", localDateTime: "2026-08-30T10:00" } }));
    runner.start();
    await began;
    createScheduledRoutine(db, weekly({ id: "periodic-b", chatKey: "new-chat", schedule: { type: "once", localDateTime: "2026-08-30T10:05" } }));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(calls).toEqual(["periodic-a"]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(calls).toEqual(["periodic-a", "periodic-b"]);

    runner.stop();
    let didJoin = false;
    const joining = runner.stopAndWait().then(() => { didJoin = true; });
    await Promise.resolve();
    expect(didJoin).toBe(false);
    firstDispatch.release();
    await joining;
    expect(didJoin).toBe(true);
    expect(calls.filter((id) => id === "periodic-b")).toHaveLength(1);
    db.close();
    vi.useRealTimers();
  });

  it("continues dispatching another Workstream after one routine dispatch fails", async () => {
    const db = setup();
    createScheduledRoutine(db, weekly({ id: "fails", chatKey: "fails-chat" }));
    createScheduledRoutine(db, weekly({ id: "succeeds", chatKey: "succeeds-chat" }));
    const dispatch = vi.fn(async (routine: ScheduledRoutine) => {
      if (routine.id === "fails") throw new Error("transient dispatch failure");
      return "queued" as const;
    });

    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-31T06:01:00.000Z"));
    expect(dispatch).toHaveBeenCalledTimes(2);
    db.close();
  });

  it("persists the claimed occurrence key through the pending queue", () => {
    const db = setup();
    const intendedAt = "2026-08-31T06:00:00.000Z";
    expect(claimScheduledRoutineOccurrence(db, "routine-1", intendedAt)).toBe(true);
    const key = scheduledOccurrenceKey("routine-1", intendedAt);
    const evidence = parseScheduledOccurrenceEvidence(db.getSetting(key));
    expect(evidence).toEqual(expect.objectContaining({ version: 1, runId: null }));

    db.enqueueMsg("telegram:interactive", "-100:42", {
      prompt: "scheduled prompt",
      chatId: -100,
      threadId: 42,
      chatType: "supergroup",
      userId: 123,
      scheduledOccurrenceKey: key,
    });
    const handle = db.acquireLock("telegram:interactive", "-100:42");
    expect(handle).not.toBeNull();
    const claimed = db.claimNextPendingMsg(handle!);
    expect(claimed?.scheduledOccurrenceKey).toBe(key);
    db.close();
  });

  it("fires a one-shot routine once then disables it, and skips stale one-shots", async () => {
    const db = setup();
    const dispatch = vi.fn(async () => undefined);
    createScheduledRoutine(db, weekly({
      schedule: { type: "once", localDateTime: "2026-08-30T10:00" },
    }));

    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-30T08:01:00.000Z"));
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-30T08:02:00.000Z"));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42")[0].enabled).toBe(false);

    createScheduledRoutine(db, weekly({
      id: "stale",
      schedule: { type: "once", localDateTime: "2026-08-30T11:00" },
    }));
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-30T17:01:00.000Z"));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42").find((r) => r.id === "stale")?.enabled).toBe(false);
    db.close();
  });

  it("releases a shutdown-deferred one-shot occurrence for restart dispatch", async () => {
    const db = setup();
    let shuttingDown = false;
    const dispatch = vi.fn(async () => {
      if (dispatch.mock.calls.length === 1) shuttingDown = true;
      return shuttingDown ? "deferred" as const : "queued" as const;
    });
    createScheduledRoutine(db, weekly({ schedule: { type: "once", localDateTime: "2026-08-30T10:00" } }));
    createScheduledRoutine(db, weekly({ id: "routine-2", schedule: { type: "once", localDateTime: "2026-08-30T10:00" } }));
    const now = Date.parse("2026-08-30T08:01:00.000Z");
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, now);
    expect(dispatch).toHaveBeenCalledTimes(2);
    shuttingDown = false;
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, now + 1000);
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42").every((routine) => !routine.enabled)).toBe(true);
    db.close();
  });

  it("stops an in-flight scan before claiming the next due routine during shutdown", async () => {
    const db = setup();
    const firstDispatch = (() => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { release, promise };
    })();
    let runner!: ScheduledRoutineRunner;
    const calls: string[] = [];
    runner = new ScheduledRoutineRunner(db, "telegram:interactive", async (routine) => {
      calls.push(routine.id);
      if (calls.length === 1) {
        runner.stop();
        await firstDispatch.promise;
        return "deferred";
      }
      return "queued";
    }, 60_000);
    const now = Date.parse("2026-08-30T08:01:00.000Z");
    createScheduledRoutine(db, weekly({ id: "first", schedule: { type: "once", localDateTime: "2026-08-30T10:00" } }));
    createScheduledRoutine(db, weekly({ id: "second", schedule: { type: "once", localDateTime: "2026-08-30T10:00" } }));
    vi.spyOn(Date, "now").mockReturnValue(now);
    runner.start();
    await vi.waitFor(() => expect(calls).toEqual(["first"]));
    firstDispatch.release();
    await runner.stopAndWait();
    expect(calls).toEqual(["first"]);
    expect(listScheduledRoutines(db, "telegram:interactive").find((routine) => routine.id === "second")?.enabled).toBe(true);
    db.close();
  });

  it("restores a deferred manual wake when shutdown interrupts its routine scan", async () => {
    const db = setup();
    const runnerStopped = (() => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { release, promise };
    })();
    let runner!: ScheduledRoutineRunner;
    let dispatches = 0;
    createScheduledRoutine(db, weekly({ schedule: { type: "weekly", weekdays: [1], time: "23:59" } }));
    requestScheduledRoutineRun(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", "2026-08-30T08:00:00.000Z");
    runner = new ScheduledRoutineRunner(db, "telegram:interactive", async () => {
      dispatches += 1;
      if (dispatches === 1) {
        runner.stop();
        await runnerStopped.promise;
        return "deferred";
      }
      return "queued";
    }, 60_000);
    runner.start();
    await vi.waitFor(() => expect(dispatches).toBe(1));
    runnerStopped.release();
    await runner.stopAndWait();
    expect(db.getSetting("scheduled-routine-trigger:v1:routine-1")).toBe("2026-08-30T08:00:00.000Z");
    await scanScheduledRoutines(db, "telegram:interactive", async () => { dispatches += 1; return "queued"; }, Date.parse("2026-08-30T08:01:00.000Z"));
    expect(dispatches).toBe(2);
    expect(db.getSetting("scheduled-routine-trigger:v1:routine-1")).toBeNull();
    db.close();
  });

  it("atomically rolls back a one-shot claim when disabling cannot commit", async () => {
    const db = setup();
    createScheduledRoutine(db, weekly({
      schedule: { type: "once", localDateTime: "2026-08-30T10:00" },
    }));
    db.raw.exec(`
      CREATE TRIGGER block_one_shot_disable
      BEFORE UPDATE ON settings
      WHEN OLD.key = 'scheduled-routine:v1:routine-1'
      BEGIN
        SELECT RAISE(ABORT, 'blocked one-shot disable');
      END;
    `);

    await expect(scanScheduledRoutines(
      db,
      "telegram:interactive",
      vi.fn(async () => undefined),
      Date.parse("2026-08-30T08:01:00.000Z"),
    )).rejects.toThrow(/blocked one-shot disable/);
    expect(claimScheduledRoutineOccurrence(db, "routine-1", "2026-08-30T08:00:00.000Z")).toBe(true);
    db.close();
  });

  it("normalizes a scheduled Telegram turn back into the exact canonical companion conversation", async () => {
    const db = setup();
    const routine = weekly();
    const occurrence = "2026-08-31T06:00:00.000Z";
    const turn = buildScheduledInteractiveTurn(routine, occurrence, "123");
    expect(turn.delivery).toEqual({ chatId: -100, chatType: "supergroup" });
    expect(turn.threadId).toBe("42");
    expect(turn.actorId).toBe("123");
    expect(turn.text).toContain(routine.instruction);

    let observedChatKey: string | null = null;
    setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: routine.chatKey }, "codex");
    const fallbackChain = new ProviderFallbackChain(["codex"], db, "telegram:interactive");
    await dispatchInteractiveTurnWithFallback(turn, {
      engines: {
        codex: {
          handleInteractiveTurn: async (input) => { observedChatKey = input.chatKey; },
          executeClaimedMessage: async () => "committed",
        },
      },
      fallbackChain,
      db,
      notify: async () => undefined,
    });
    expect(observedChatKey).toBe("-100:42");
    db.close();
  });

  it("updates mutable fields in place while preserving id, createdAt, and scoping keys", () => {
    const db = setup();
    createScheduledRoutine(db, weekly());
    const updated = updateScheduledRoutine(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", {
      name: "Evening priorities",
      instruction: "Review today's work and flag anything blocking tomorrow.",
      schedule: { type: "weekly", weekdays: [6, 7], time: "18:30" },
    });
    expect(updated).toEqual(expect.objectContaining({
      id: "routine-1",
      name: "Evening priorities",
      instruction: "Review today's work and flag anything blocking tomorrow.",
      schedule: { type: "weekly", weekdays: [6, 7], time: "18:30" },
      createdAt: "2026-08-29T12:00:00.000Z",
      surfaceIdentity: "telegram:interactive",
      chatKey: "-100:42",
      ownerKey: "owner:test",
    }));
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:test")[0]).toEqual(updated);
    db.close();
  });

  it("can re-enable a fired one-shot routine with a new future time", () => {
    const db = setup();
    createScheduledRoutine(db, weekly({ schedule: { type: "once", localDateTime: "2026-08-30T10:00" } }));
    expect(claimScheduledRoutineOccurrence(db, "routine-1", "2026-08-30T08:00:00.000Z")).toBe(true);
    disableScheduledRoutine(db, "routine-1", "telegram:interactive", "-100:42", "owner:test");

    const updated = updateScheduledRoutine(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", {
      schedule: { type: "once", localDateTime: "2026-09-02T09:00" },
      enabled: true,
    });
    expect(updated.enabled).toBe(true);
    expect(updated.schedule).toEqual({ type: "once", localDateTime: "2026-09-02T09:00" });
    db.close();
  });

  it("rejects update of a routine outside the caller's scope or that does not exist", () => {
    const db = setup();
    createScheduledRoutine(db, weekly({ id: "other-owner", ownerKey: "owner:other" }));
    expect(() => updateScheduledRoutine(db, "other-owner", "telegram:interactive", "-100:42", "owner:test", { name: "hijacked" }))
      .toThrow(/not found/);
    expect(() => updateScheduledRoutine(db, "missing", "telegram:interactive", "-100:42", "owner:test", { name: "x" }))
      .toThrow(/not found/);
    db.close();
  });

  it("accepts an instruction up to 25,000 characters and rejects over it", () => {
    const db = setup();
    createScheduledRoutine(db, weekly({ instruction: "x".repeat(25_000) }));
    expect(() => createScheduledRoutine(db, weekly({ id: "too-long", instruction: "x".repeat(25_001) })))
      .toThrow(/exceeds 25000 characters/);
    db.close();
  });

  it("dispatches an explicit manual run for a disabled routine but never its due schedule", async () => {
    const db = setup();
    const dispatch = vi.fn(async () => undefined);
    createScheduledRoutine(db, weekly());
    disableScheduledRoutine(db, "routine-1", "telegram:interactive", "-100:42", "owner:test");

    const triggeredAt = "2026-08-31T06:00:00.000Z";
    requestScheduledRoutineRun(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", triggeredAt);
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse(triggeredAt));
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-31T06:00:01.000Z"));

    expect(dispatch).toHaveBeenCalledTimes(1);
    const [routineArg, occurrence, occurrenceKey] = dispatch.mock.calls[0];
    expect(routineArg.id).toBe("routine-1");
    expect(occurrence).toBe(triggeredAt);
    expect(occurrenceKey).toBe(scheduledOccurrenceKey("routine-1", triggeredAt, "manual"));
    expect(listScheduledRoutines(db, "telegram:interactive", "-100:42", "owner:test")[0].enabled).toBe(false);
    db.close();
  });

  it("collapses repeated run requests before the next scan into a single dispatch", async () => {
    const db = setup();
    const dispatch = vi.fn(async () => undefined);
    createScheduledRoutine(db, weekly());

    requestScheduledRoutineRun(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", "2026-08-31T06:00:00.000Z");
    requestScheduledRoutineRun(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", "2026-08-31T06:00:01.000Z");
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2099-01-01T00:00:00.000Z"));

    expect(dispatch).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("dispatches a manual trigger and due occurrence in the same scan with independent identities", async () => {
    const db = setup();
    const dispatch = vi.fn(async () => undefined);
    createScheduledRoutine(db, weekly());

    const intendedAt = "2026-08-31T06:00:00.000Z";
    requestScheduledRoutineRun(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", intendedAt);
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse(intendedAt));
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-31T06:00:01.000Z"));

    expect(dispatch).toHaveBeenCalledTimes(2);
    const occurrenceKeys = dispatch.mock.calls.map(([, , key]) => key);
    expect(new Set(occurrenceKeys).size).toBe(2);
    expect(dispatch.mock.calls.map(([, occurrence]) => occurrence)).toEqual([intendedAt, intendedAt]);
    expect(occurrenceKeys).toContain(scheduledOccurrenceKey("routine-1", intendedAt));
    expect(occurrenceKeys).toContain(scheduledOccurrenceKey("routine-1", intendedAt, "manual"));
    expect(buildScheduledInteractiveTurn(weekly(), intendedAt, "123", occurrenceKeys[0]).messageId)
      .not.toBe(buildScheduledInteractiveTurn(weekly(), intendedAt, "123", occurrenceKeys[1]).messageId);
    db.close();
  });

  it("does not let a manual trigger defer a due occurrence past the catch-up boundary", async () => {
    const db = setup();
    const dispatch = vi.fn(async () => undefined);
    createScheduledRoutine(db, weekly());

    const boundary = "2026-08-31T12:00:00.000Z";
    requestScheduledRoutineRun(db, "routine-1", "telegram:interactive", "-100:42", "owner:test", boundary);
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse(boundary));
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-31T12:00:00.001Z"));

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls.map(([, occurrence]) => occurrence)).toContain("2026-08-31T06:00:00.000Z");
    db.close();
  });

  it("rejects a run request for a routine outside the caller's scope or that does not exist", () => {
    const db = setup();
    createScheduledRoutine(db, weekly({ id: "other-owner", ownerKey: "owner:other" }));
    expect(() => requestScheduledRoutineRun(db, "other-owner", "telegram:interactive", "-100:42", "owner:test")).toThrow(/not found/);
    expect(() => requestScheduledRoutineRun(db, "missing", "telegram:interactive", "-100:42", "owner:test")).toThrow(/not found/);
  });

  it("preserves a Discord snowflake chat key without numeric coercion", () => {
    const routine = weekly({
      id: "discord-routine",
      surfaceIdentity: "discord:interactive",
      chatKey: "123456789012345678",
      delivery: { chatId: "123456789012345678", chatType: "private" },
    });
    const actor = "987654321098765432";
    const turn = buildScheduledInteractiveTurn(routine, "2026-08-31T06:00:00.000Z", actor);
    expect(turn.delivery.chatId).toBe(routine.chatKey);
    expect(turn.actorId).toBe(actor);
    expect(typeof turn.delivery.chatId).toBe("string");
  });

  it("persists legacy delivery normalization once on first read instead of re-decoding chatKey every scan (issue #930)", () => {
    const db = setup();
    // A pre-#929 routine row, stored without `delivery` -- exactly the shape
    // a database upgraded straight through v18 would still contain.
    const legacy = weekly();
    const { delivery: _delivery, ...withoutDelivery } = legacy as ScheduledRoutine & { delivery?: unknown };
    db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
      .run("scheduled-routine:v1:routine-1", JSON.stringify(withoutDelivery));

    const rawBefore = db.raw.prepare("SELECT value FROM settings WHERE key = ?").get("scheduled-routine:v1:routine-1") as { value: string };
    expect(JSON.parse(rawBefore.value).delivery).toBeUndefined();

    const [firstRead] = listScheduledRoutines(db, "telegram:interactive", "-100:42");
    expect(firstRead.delivery).toEqual({ chatId: -100, chatType: "supergroup", threadId: 42 });

    // The normalized record -- including `delivery` -- is now the stored
    // value itself, not something re-derived on every read.
    const rawAfter = db.raw.prepare("SELECT value FROM settings WHERE key = ?").get("scheduled-routine:v1:routine-1") as { value: string };
    expect(JSON.parse(rawAfter.value).delivery).toEqual({ chatId: -100, chatType: "supergroup", threadId: 42 });

    // A second read is a no-op rewrite: the stored row is unchanged, proving
    // the decoder path is not exercised again.
    const writeSpy = vi.spyOn(db.raw, "prepare");
    const [secondRead] = listScheduledRoutines(db, "telegram:interactive", "-100:42");
    expect(secondRead.delivery).toEqual({ chatId: -100, chatType: "supergroup", threadId: 42 });
    expect(writeSpy.mock.calls.some(([sql]) => String(sql).startsWith("UPDATE settings"))).toBe(false);
    writeSpy.mockRestore();
    db.close();
  });

  it("dispatches a normalized legacy routine without reconstructing delivery from chatKey", async () => {
    const db = setup();
    const legacy = weekly();
    const { delivery: _delivery, ...withoutDelivery } = legacy as ScheduledRoutine & { delivery?: unknown };
    db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
      .run("scheduled-routine:v1:routine-1", JSON.stringify(withoutDelivery));

    const dispatch = vi.fn(async (routine: ScheduledRoutine) => {
      // Runtime dispatch must see the already-normalized record, not a
      // delivery-less one it would need to decode itself.
      expect(routine.delivery).toEqual({ chatId: -100, chatType: "supergroup", threadId: 42 });
    });
    await scanScheduledRoutines(db, "telegram:interactive", dispatch, Date.parse("2026-08-31T06:01:00.000Z"));
    expect(dispatch).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("fails closed instead of reconstructing delivery from chatKey when the dispatch builder is given a delivery-less routine", () => {
    const { delivery: _delivery, ...telegramWithoutDelivery } = weekly() as ScheduledRoutine & { delivery?: unknown };
    expect(() => buildScheduledInteractiveTurn(telegramWithoutDelivery as ScheduledRoutine, "2026-08-31T06:00:00.000Z", "123"))
      .toThrow(/no delivery coordinates/);

    const { delivery: __delivery, ...discordWithoutDelivery } = weekly({
      surfaceIdentity: "discord:interactive",
      chatKey: "123456789012345678",
    }) as ScheduledRoutine & { delivery?: unknown };
    expect(() => buildScheduledInteractiveTurn(discordWithoutDelivery as ScheduledRoutine, "2026-08-31T06:00:00.000Z", "987654321098765432"))
      .toThrow(/no delivery coordinates/);
  });
});
