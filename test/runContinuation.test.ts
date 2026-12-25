import { admitSuccessor } from "./support/admitSuccessor.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { openDb } from "../src/db.js";
import { persistProviderSession } from "../src/providers/sessionRuntime.js";
import {
  acceptedContinuationObjective,
  outwardSelectionRevision, outwardSelectionRevisionKey,
  buildDiscordRunContinuationTurn,
  buildTelegramRunContinuationTurn,
  cancelPendingRunContinuation,
  claimDueRunContinuation,
  listRunContinuations,
  requestRunContinuation,
  scanRunContinuations,
  RunContinuationRunner,
  settleRunContinuation,
  requeueClaimedCapacityWait,
  requeueContinuationAfterCapacity,
  deferCapacityBeforeAdmission,
  claimCapacityWaitNotice,
  hasPendingCapacityWait,
  reconcileRunContinuations,
  linkRunContinuationRun,
  linkCapacityContinuationRun,
  type RunContinuation,
} from "../src/runContinuation.js";
import { BridgeEngine } from "../src/engine.js";
import { EVENT_RECEIPT_CORRELATION_PREFIX } from "../src/interactiveIngress.js";
import { admitInteractivePolledUpdate } from "../src/telegramPollAdmission.js";

const paths: string[] = [];

function setup() {
  const path = join(tmpdir(), `run-continuation-${Date.now()}-${Math.random()}.sqlite`);
  paths.push(path);
  return { db: openDb(path, { serviceId: "run-continuation-test", runId: "test-process" }), path };
}

function requestForActiveRun(
  db: ReturnType<typeof openDb>,
  input: Parameters<typeof requestRunContinuation>[1],
  nowMs: number,
) {
  db.insertRun(input.originRunId, { surfaceIdentity: input.surfaceIdentity, chatKey: input.chatKey }, input.provider);
  return requestRunContinuation(db, input, nowMs);
}

function enqueueReceiptAlbum(db: ReturnType<typeof openDb>, chatKey = "123") {
  const receiptIds = [1, 2].map(updateId => {
    const { receipt } = admitInteractivePolledUpdate(db, "codex", {
      update_id: updateId,
      message: { message_id: updateId, chat: { id: Number(chatKey), type: "private" }, from: { id: 42 },
        media_group_id: "album", caption: "original task" } as any,
    });
    expect(db.claimEventReceiptDispatch(receipt.id)).toBe(true);
    return receipt.id;
  });
  const id = db.enqueueMsg("telegram:interactive", chatKey, {
    prompt: "original task", chatId: Number(chatKey), chatType: "private",
    scheduledOccurrenceKey: EVENT_RECEIPT_CORRELATION_PREFIX + receiptIds.join(","),
  });
  return { id, receiptIds };
}

function completeOriginRun(db: ReturnType<typeof openDb>, runId: string): void {
  const run = db.getRun(runId);
  const sessionId = `session-${runId}`;
  persistProviderSession(db, { surfaceIdentity: run.surface_identity ?? "$legacy", chatKey: run.chat_id }, run.bot, sessionId, runId);
  expect(db.updateRunCompleted(runId, "done", sessionId)).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of paths.splice(0)) try { rmSync(path); } catch { /* already removed */ }
});

describe("shared pre-admission capacity deferral", () => {
  it.each(["telegram:interactive", "acp:outward"])("retains the exact wait on local lane contention (%s)", (surfaceIdentity) => {
    const { db } = setup();
    try {
      const identity = { surfaceIdentity, chatKey: "local-contention" };
      db.insertRun("contended-origin", identity, "codex");
      db.updateRunFailed("contended-origin", "MODEL_CAPACITY_EXHAUSTED");
      const wait = requestRunContinuation(db, {
        ...identity, originRunId: "contended-origin", provider: "codex", reason: "capacity",
        afterSeconds: 5, capacityWait: true,
        ...(surfaceIdentity === "acp:outward" ? {
          outward: { sessionId: "workstream", prompt: "original", attachmentCount: 0 },
        } : { delivery: { chatId: 1, chatType: "private" } }),
      }, 1000);
      const claimed = claimDueRunContinuation(db, wait.id, 6000)!;
      expect(claimed).not.toBeNull();
      const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
      expect(deferCapacityBeforeAdmission(db, identity, wait.id, claimed.claimToken!, 6000)).toBe(true);
      expect(deferCapacityBeforeAdmission(db, identity, wait.id, claimed.claimToken!, 6000)).toBe(false);
      const retained = listRunContinuations(db, surfaceIdentity)[0];
      expect(retained).toMatchObject({ state: "pending", expiresAt: wait.expiresAt });
      expect(Date.parse(retained.dueAt)).toBe(11000);
      db.unlock(lane);
      expect(claimDueRunContinuation(db, wait.id, 11000)?.state).toBe("claimed");
    } finally { db.close(); }
  });
});

describe("outward ACP durable capacity continuations (#1114)", () => {
  it("retains bounded admitted input without a messaging queue and settles only after a successor Run completes", async () => {
    const { db } = setup();
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:conversation-1" };
    db.insertRun("outward-origin", identity, "codex");
    db.updateRunFailed("outward-origin", "MODEL_CAPACITY_EXHAUSTED");
    const wait = requestRunContinuation(db, {
      originRunId: "outward-origin", surfaceIdentity: identity.surfaceIdentity,
      chatKey: identity.chatKey, provider: "codex", reason: "capacity",
      afterSeconds: 5, capacityWait: true,
      outward: { sessionId: "workstream-1", prompt: "retain exact input", attachmentCount: 0 },
    }, 1_000);
    expect(listRunContinuations(db, identity.surfaceIdentity)[0].outward?.prompt).toBe("retain exact input");
    const dispatch = vi.fn(async (claimed) => {
      db.insertRun("outward-successor", identity, "codex");
      expect(linkCapacityContinuationRun(db, claimed.id, claimed.claimToken!, "outward-successor")).toBe(true);
      completeOriginRun(db, "outward-successor");
      return true;
    });
    await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 6_000);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({
      id: wait.id, state: "completed", successorRunId: "outward-successor",
    });
    db.close();
  });

  it("retains an outward capacity wait when host admission refuses before a successor exists", async () => {
    const { db } = setup();
    try {
      const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:host-wait" };
      db.insertRun("host-wait-origin", identity, "codex");
      db.updateRunFailed("host-wait-origin", "MODEL_CAPACITY_EXHAUSTED");
      const wait = requestRunContinuation(db, {
        originRunId: "host-wait-origin", surfaceIdentity: identity.surfaceIdentity,
        chatKey: identity.chatKey, provider: "codex", reason: "capacity",
        afterSeconds: 5, capacityWait: true,
        outward: { sessionId: "host-workstream", prompt: "retained objective", attachmentCount: 0 },
      }, 1_000);
      await scanRunContinuations(db, identity.surfaceIdentity, async () => false, 6_000);
      const pending = listRunContinuations(db, identity.surfaceIdentity)[0];
      expect(pending).toMatchObject({ id: wait.id, state: "pending", outward: { prompt: "retained objective" } });
      expect(pending.successorRunId).toBeUndefined();
      const dispatch = vi.fn(async (claimed) => {
        db.insertRun("host-wait-successor", identity, "codex");
        expect(linkCapacityContinuationRun(db, claimed.id, claimed.claimToken!, "host-wait-successor")).toBe(true);
        completeOriginRun(db, "host-wait-successor");
        return true;
      });
      const due = Date.parse(pending.dueAt);
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, due - 1);
      expect(dispatch).not.toHaveBeenCalled();
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, due + 1);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({
        id: wait.id, state: "completed", successorRunId: "host-wait-successor",
      });
    } finally { db.close(); }
  });

  it("does not accept a false callback as authority to replay a submitted outward successor", async () => {
    const { db } = setup();
    try {
      const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:ambiguous-retry" };
      db.insertRun("retry-origin", identity, "codex");
      db.updateRunFailed("retry-origin", "MODEL_CAPACITY_EXHAUSTED");
      const wait = requestRunContinuation(db, { originRunId: "retry-origin", ...identity, provider: "codex",
        reason: "capacity", afterSeconds: 5, capacityWait: true,
        outward: { sessionId: "workstream", prompt: "original task", attachmentCount: 0 } }, 1_000);
      const dispatch = vi.fn(async (claimed) => {
        db.insertRun("retry-ambiguous", identity, "codex");
        expect(linkCapacityContinuationRun(db, claimed.id, claimed.claimToken!, "retry-ambiguous")).toBe(true);
        db.updateRunFailed("retry-ambiguous", "MODEL_CAPACITY_EXHAUSTED");
        return false;
      });
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 6_000);
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 400_000);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({
        id: wait.id, state: "failed", successorRunId: "retry-ambiguous",
      });
    } finally { db.close(); }
  });

  it("holds ambiguous outward ACP successors for inspection instead of replaying them", async () => {
    const { db } = setup();
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:conversation-2" };
    db.insertRun("outward-failed-origin", identity, "codex");
    db.updateRunFailed("outward-failed-origin", "MODEL_CAPACITY_EXHAUSTED");
    const wait = requestRunContinuation(db, {
      originRunId: "outward-failed-origin", surfaceIdentity: identity.surfaceIdentity,
      chatKey: identity.chatKey, provider: "codex", reason: "capacity",
      afterSeconds: 5, capacityWait: true,
      outward: { sessionId: "workstream-2", prompt: "never duplicate", attachmentCount: 1 },
    }, 1_000);
    const claimed = claimDueRunContinuation(db, wait.id, 6_000)!;
    db.insertRun("outward-ambiguous-successor", identity, "codex");
    expect(linkCapacityContinuationRun(db, wait.id, claimed.claimToken!, "outward-ambiguous-successor")).toBe(true);
    db.updateRunFailed("outward-ambiguous-successor", "ambiguous after submission");
    const dispatch = vi.fn();
    await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 100_000, { isProcessAlive: () => false });
    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({ state: "failed", successorRunId: "outward-ambiguous-successor" });
    db.close();
  });
});

describe("ordinary Run continuation", () => {
  it("scans a future-due ordinary wake without acquiring a writer lock, then claims exactly once", async () => {
    const { db, path } = setup();
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "contended" };
    const wake = requestForActiveRun(db, {
      ...identity, originRunId: "contended-wake", provider: "codex", reason: "later",
      afterSeconds: 5, delivery: { chatId: 42, chatType: "private" },
    }, 1_000);
    completeOriginRun(db, wake.originRunId);
    const writer = openDb(path, { serviceId: "other-writer", runId: "other-process" });
    const dispatch = vi.fn(async (claimed: RunContinuation) => { admitSuccessor(db, claimed); });
    db.raw.pragma("busy_timeout = 0");
    try {
      writer.raw.exec("BEGIN IMMEDIATE");
      try {
        await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 5_999);
        expect(dispatch).not.toHaveBeenCalled();
        expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toEqual(wake);
      } finally {
        writer.raw.exec("ROLLBACK");
        writer.close();
      }
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 6_000);
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 7_000);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({ state: "completed", expiresAt: wake.expiresAt });
    } finally {
      db.close();
    }
  });

  it("rechecks the exact wake under the writer lock when Stop wins after a read-only claim decision", async () => {
    const { db, path } = setup();
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "stop-race" };
    const wake = requestForActiveRun(db, {
      ...identity, originRunId: "stop-race-wake", provider: "codex", reason: "later",
      afterSeconds: 5, delivery: { chatId: 42, chatType: "private" },
    }, 1_000);
    completeOriginRun(db, wake.originRunId);
    const writer = openDb(path, { serviceId: "other-writer", runId: "other-process" });
    const immediate = db.runInTransaction.bind(db);
    const dispatch = vi.fn();
    try {
      vi.spyOn(db, "runInTransaction").mockImplementationOnce((operation) => {
        expect(cancelPendingRunContinuation(writer, wake.id, "stopped", 6_000)).toBe(true);
        return immediate(operation);
      });
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 6_000);
      expect(dispatch).not.toHaveBeenCalled();
      expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({ state: "cancelled", error: "stopped" });
    } finally {
      writer.close();
      db.close();
    }
  });

  it("scans a capacity wait while its Workstream is busy without acquiring a writer lock", async () => {
    const { db, path } = setup();
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "capacity-contended" };
    const wait = requestForActiveRun(db, {
      ...identity, originRunId: "capacity-contended-wake", provider: "codex", reason: "capacity",
      afterSeconds: 5, capacityWait: true, delivery: { chatId: 42, chatType: "private" },
    }, 1_000);
    db.updateRunFailed(wait.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    const writer = openDb(path, { serviceId: "other-writer", runId: "other-process" });
    const dispatch = vi.fn();
    db.raw.pragma("busy_timeout = 0");
    writer.raw.exec("BEGIN IMMEDIATE");
    try {
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, 6_000);
      expect(dispatch).not.toHaveBeenCalled();
      expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toEqual(wait);
    } finally {
      writer.raw.exec("ROLLBACK");
      writer.close();
      db.unlock(lane);
      db.close();
    }
  });

  it.each(["before", "after"] as const)("does not acquire a writer lock for a running linked capacity successor %s expiry", async (expiry) => {
    const { db, path } = setup();
    const identity = { surfaceIdentity: "acp:outward", chatKey: "linked-capacity" };
    const wait = requestForActiveRun(db, {
      ...identity, originRunId: "linked-origin", provider: "codex", reason: "capacity",
      afterSeconds: 5, capacityWait: true, outward: { sessionId: "workstream", prompt: "original", attachmentCount: 0 },
    }, 1_000);
    db.updateRunFailed(wait.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    const claimed = claimDueRunContinuation(db, wait.id, 6_000)!;
    db.insertRun("linked-successor", identity, "codex");
    expect(linkCapacityContinuationRun(db, wait.id, claimed.claimToken!, "linked-successor")).toBe(true);
    const writer = openDb(path, { serviceId: "other-writer", runId: "other-process" });
    const dispatch = vi.fn();
    db.raw.pragma("busy_timeout = 0");
    const scanAt = expiry === "before" ? 7_000 : Date.parse(wait.expiresAt) + 1;
    try {
      writer.raw.exec("BEGIN IMMEDIATE");
      try {
        await scanRunContinuations(db, identity.surfaceIdentity, dispatch, scanAt);
        expect(dispatch).not.toHaveBeenCalled();
        expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({ state: "claimed", successorRunId: "linked-successor" });
      } finally {
        writer.raw.exec("ROLLBACK");
        writer.close();
      }
      db.updateRunFailed("linked-successor", "ambiguous after submission");
      await scanRunContinuations(db, identity.surfaceIdentity, dispatch, scanAt + 1_000);
      expect(dispatch).not.toHaveBeenCalled();
      expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({ state: "failed", successorRunId: "linked-successor" });
    } finally {
      db.close();
    }
  });

  it("discovers a newly due Workstream on a later runner tick while the prior dispatch is active and joins on shutdown", async () => {
    const { db } = setup();
    const first = { originRunId: "periodic-held", surfaceIdentity: "acp:outward", chatKey: "periodic-held-chat", provider: "codex", reason: "capacity", afterSeconds: 5, capacityWait: true as const, outward: { sessionId: "held", prompt: "held", attachmentCount: 0 } };
    db.insertRun(first.originRunId, { surfaceIdentity: first.surfaceIdentity, chatKey: first.chatKey }, first.provider);
    db.updateRunFailed(first.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    requestRunContinuation(db, first, 1_000);
    vi.useFakeTimers({ now: 6_000 });
    try {
      let release!: () => void;
      let started!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const began = new Promise<void>((resolve) => { started = resolve; });
      const calls: string[] = [];
      let runner!: RunContinuationRunner;
      runner = new RunContinuationRunner(db, "acp:outward", async (wake) => {
        calls.push(wake.chatKey);
        if (wake.chatKey === first.chatKey) { started(); await held; }
      }, 1_000);
      runner.start();
      await began;

      const second = { ...first, originRunId: "periodic-new", chatKey: "periodic-new-chat", outward: { sessionId: "new", prompt: "new", attachmentCount: 0 } };
      db.insertRun(second.originRunId, { surfaceIdentity: second.surfaceIdentity, chatKey: second.chatKey }, second.provider);
      db.updateRunFailed(second.originRunId, "MODEL_CAPACITY_EXHAUSTED");
      requestRunContinuation(db, second, Date.now());
      await vi.advanceTimersByTimeAsync(6_000);
      expect(calls).toEqual([first.chatKey, second.chatKey]);

      runner.stop();
      let didJoin = false;
      const joining = runner.stopAndWait().then(() => { didJoin = true; });
      await Promise.resolve();
      expect(didJoin).toBe(false);
      release();
      await joining;
      expect(didJoin).toBe(true);
      expect(calls.filter((chatKey) => chatKey === second.chatKey)).toHaveLength(1);
    } finally { db.close(); vi.useRealTimers(); }
  });

  it("discovers another Workstream during a stalled capacity-expiry callback and joins it on shutdown", async () => {
    const { db } = setup();
    vi.useFakeTimers({ now: 100_000 });
    try {
      const first = { originRunId: "expiry-held", surfaceIdentity: "acp:outward", chatKey: "expiry-held-chat", provider: "codex", reason: "capacity", afterSeconds: 5, capacityWait: true as const, outward: { sessionId: "held", prompt: "held", attachmentCount: 0 } };
      db.insertRun(first.originRunId, { surfaceIdentity: first.surfaceIdentity, chatKey: first.chatKey }, first.provider);
      db.updateRunFailed(first.originRunId, "MODEL_CAPACITY_EXHAUSTED");
      const expired = requestRunContinuation(db, first, 1_000);
      vi.setSystemTime(Date.parse(expired.expiresAt) + 1);
      let release!: () => void;
      let started!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const began = new Promise<void>((resolve) => { started = resolve; });
      const calls: string[] = [];
      const runner = new RunContinuationRunner(db, first.surfaceIdentity, async (wake) => { calls.push(wake.chatKey); }, 1_000, {
        onCapacityExpired: async (wake) => { expect(wake.id).toBe(expired.id); started(); await held; },
      });
      runner.start();
      await began;
      const second = { originRunId: "expiry-new", surfaceIdentity: "acp:outward", chatKey: "expiry-new-chat", provider: "codex", reason: "capacity", afterSeconds: 5, capacityWait: true as const, outward: { sessionId: "new", prompt: "new", attachmentCount: 0 } };
      db.insertRun(second.originRunId, { surfaceIdentity: second.surfaceIdentity, chatKey: second.chatKey }, second.provider);
      db.updateRunFailed(second.originRunId, "MODEL_CAPACITY_EXHAUSTED");
      requestRunContinuation(db, second, Date.now());
      await vi.advanceTimersByTimeAsync(6_000);
      expect(calls).toEqual([second.chatKey]);
      runner.stop();
      const joining = runner.stopAndWait();
      release();
      await joining;
      expect(calls).toEqual([second.chatKey]);
    } finally { db.close(); vi.useRealTimers(); }
  });

  it("dispatches a due continuation in another Workstream while one dispatch is still running", async () => {
    const { db } = setup();
    const identities = ["held-chat", "free-chat"].map((chatKey, index) => ({
      originRunId: `independent-origin-${index}`,
      surfaceIdentity: "telegram:interactive",
      chatKey,
      provider: "codex",
      reason: "ordinary continuation",
      afterSeconds: 5,
      delivery: { chatId: 42, chatType: "private" },
    }));
    identities.forEach((input) => {
      requestForActiveRun(db, input, 1_000);
      completeOriginRun(db, input.originRunId);
    });
    let release!: () => void;
    let firstStarted!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const dispatch = vi.fn(async () => {
      if (dispatch.mock.calls.length === 1) {
        firstStarted();
        await held;
      }
    });

    const scan = scanRunContinuations(db, "telegram:interactive", dispatch, 6_000);
    await started;
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
    release();
    await scan;
    db.close();
  });

  it("persists a real Workstream binding for ordinary outward ACP wakes without a replay payload", () => {
    const { db } = setup();
    const originRunId = "outward-ordinary-origin";
    db.insertRun(originRunId, { surfaceIdentity: "acp:outward", chatKey: "conversation" }, "claude");
    const wait = requestRunContinuation(db, {
      originRunId, surfaceIdentity: "acp:outward", chatKey: "conversation",
      provider: "claude", reason: "finish after CI", afterSeconds: 5,
      outwardSessionId: "workstream-1",
    });
    expect(wait.outwardSessionId).toBe("workstream-1");
    expect(wait.capacityWait).toBeUndefined();
    expect(wait.outward).toBeUndefined();
    expect(listRunContinuations(db, "acp:outward")).toEqual([
      expect.objectContaining({ id: wait.id, outwardSessionId: "workstream-1", state: "pending" }),
    ]);
    db.close();
  });

  it.each(["", " ", "01", "-1", "1.5", "NaN"])("rejects malformed selection revision %j", (value) => {
    const { db } = setup();
    db.setSetting(outwardSelectionRevisionKey("identity"), value);
    expect(() => outwardSelectionRevision(db, "identity")).toThrow();
    db.close();
  });

  it("traces a continuation objective through its exact predecessor despite later ordinary input", () => {
    const { db } = setup();
    const identity = { surfaceIdentity: "acp:outward", chatKey: "objective-chain" };
    const turn = db.addConvTurn(identity.chatKey, "user", "Inspect the result", "claude", identity);
    db.insertRun("chain-origin", identity, "claude");
    db.setSetting("outward-run-accepted-turn:v1:chain-origin", String(turn));
    persistProviderSession(db, identity, "claude", "chain-session", "chain-origin");
    const now = Date.now();
    const first = requestRunContinuation(db, { originRunId: "chain-origin", ...identity,
      provider: "claude", reason: "inspect", afterSeconds: 5, outwardSessionId: "ws-chain" }, now);
    db.updateRunCompleted("chain-origin", "partial", "chain-session");
    const claim = claimDueRunContinuation(db, first.id, now + 5001, { runId: "worker", claimToken: "token" })!;
    db.insertRun("chain-successor", identity, "claude");
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    expect(linkRunContinuationRun(db, first.id, "chain-successor", claim.claimToken, "claude", lane)).toBe(true);
    db.unlock(lane);
    const second = requestRunContinuation(db, { originRunId: "chain-successor", ...identity,
      provider: "claude", reason: "inspect again", afterSeconds: 5, outwardSessionId: "ws-chain" }, now);
    expect(acceptedContinuationObjective(db, second)).toEqual({ id: turn, text: "Inspect the result" });
    expect(acceptedContinuationObjective(db, { ...second, outwardSessionId: "other-ws" })).toBeNull();
    db.addConvTurn(identity.chatKey, "user", "A different objective", "claude", identity);
    expect(acceptedContinuationObjective(db, second)).toEqual({ id: turn, text: "Inspect the result" });
    db.close();
  });

  it("fences ordinary outward successor linkage to its exact claimed wake", () => {
    const { db } = setup();
    const identity = { surfaceIdentity: "acp:outward", chatKey: "conversation" };
    db.insertRun("origin", identity, "claude");
    persistProviderSession(db, identity, "claude", "native-session", "origin");
    const now = Date.now();
    const wait = requestRunContinuation(db, {
      originRunId: "origin", ...identity, provider: "claude",
      reason: "re-check", afterSeconds: 5, outwardSessionId: "workstream-1",
    }, now);
    db.updateRunCompleted("origin", "waiting", "native-session");
    const claimed = claimDueRunContinuation(db, wait.id, now + 5_001, {
      runId: "worker", claimToken: "fenced-claim",
    });
    expect(claimed?.claimToken).toBe("fenced-claim");
    settleRunContinuation(db, wait.id, "failed", "not owner");
    settleRunContinuation(db, wait.id, "failed", "stale owner", Date.now(), "stale-claim");
    expect(listRunContinuations(db, identity.surfaceIdentity)[0].state).toBe("claimed");
    db.insertRun("unselected-successor", identity, "codex");
    expect(linkRunContinuationRun(db, wait.id, "unselected-successor", "fenced-claim", "codex")).toBe(false);
    const turn = db.addConvTurn(identity.chatKey, "user", "original objective", "claude", identity);
    db.setSetting("outward-run-accepted-turn:v1:origin", String(turn));
    db.raw.prepare("UPDATE bridge_state SET interactive_cli_preference = ? WHERE surface_identity = ? AND chat_id = ?")
      .run("codex", identity.surfaceIdentity, identity.chatKey);
    db.setSetting(outwardSelectionRevisionKey(identity.chatKey), "1");
    expect(linkRunContinuationRun(db, wait.id, "unselected-successor", "fenced-claim", "codex")).toBe(false);
    db.insertRun("successor", identity, "claude");
    expect(linkRunContinuationRun(db, wait.id, "successor", "stale-claim")).toBe(false);
    expect(linkRunContinuationRun(db, wait.id, "successor")).toBe(false);
    expect(linkRunContinuationRun(db, wait.id, "successor", "fenced-claim")).toBe(false);
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    expect(linkRunContinuationRun(db, wait.id, "successor", "fenced-claim", "claude", lane)).toBe(true);
    db.unlock(lane);
    expect(listRunContinuations(db, "acp:outward")[0].successorRunId).toBe("successor");
    db.close();
  });


  it("reclaims a lost ordinary Workstream claim before successor admission, fencing the stale worker", () => {
    const { db } = setup();
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:resume-after-crash" };
    db.insertRun("origin-restart", identity, "claude");
    const now = Date.now();
    const wake = requestRunContinuation(db, {
      originRunId: "origin-restart", ...identity, provider: "claude",
      reason: "resume after worker crash", afterSeconds: 5, outwardSessionId: "ws-restart",
    }, now);
    persistProviderSession(db, identity, "claude", "original-provider-session", "origin-restart");
    db.updateRunCompleted("origin-restart", "pending", "original-provider-session");
    const first = claimDueRunContinuation(db, wake.id, now + 5_001, {
      runId: "worker-one", claimToken: "claim-one", leaseMs: 50,
    });
    expect(first?.state).toBe("claimed");
    // No successor row was admitted before worker death; this is the only
    // provably replay-safe recovery case. The existing token must be retired.
    reconcileRunContinuations(db, identity.surfaceIdentity, now + 5_100);
    expect(listRunContinuations(db, identity.surfaceIdentity)).toEqual([
      expect.objectContaining({ id: wake.id, state: "pending" }),
    ]);
    const second = claimDueRunContinuation(db, wake.id, now + 5_101, {
      runId: "worker-two", claimToken: "claim-two", leaseMs: 500,
    });
    expect(second?.claimToken).toBe("claim-two");
    db.insertRun("successor-after-restart", identity, "claude");
    expect(linkRunContinuationRun(db, wake.id, "successor-after-restart", "claim-one")).toBe(false);
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    expect(linkRunContinuationRun(db, wake.id, "successor-after-restart", "claim-two", "claude", lane)).toBe(true);
    db.unlock(lane);
    db.close();
  });

  it("does not replay an outward wake after successor admission survives restart", async () => {
    const { db, path } = setup();
    const identity = { surfaceIdentity: "acp:outward", chatKey: "crash-after-link" };
    const now = Date.now();
    db.insertRun("crash-origin", identity, "claude");
    persistProviderSession(db, identity, "claude", "native", "crash-origin");
    const wake = requestRunContinuation(db, { originRunId: "crash-origin", ...identity, provider: "claude",
      reason: "inspect", afterSeconds: 5, outwardSessionId: "crash-ws" }, now);
    db.updateRunCompleted("crash-origin", "pending", "native");
    const claim = claimDueRunContinuation(db, wake.id, now + 5001, { runId: "worker", claimToken: "claim", leaseMs: 20 })!;
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    db.insertRun("ambiguous-successor", identity, "claude");
    expect(linkRunContinuationRun(db, wake.id, "ambiguous-successor", claim.claimToken, "claude", lane)).toBe(true);
    db.unlock(lane); db.close();
    const reopened = openDb(path, { serviceId: "new-worker", runId: "new-process" });
    try {
      const dispatch = vi.fn();
      reconcileRunContinuations(reopened, identity.surfaceIdentity, now + 6000);
      expect(listRunContinuations(reopened, identity.surfaceIdentity)[0]).toMatchObject({ state: "claimed", successorRunId: "ambiguous-successor" });
      await scanRunContinuations(reopened, identity.surfaceIdentity, dispatch, now + 6001);
      expect(dispatch).not.toHaveBeenCalled();
      reopened.updateRunFailed("ambiguous-successor", "interrupted with uncertain effects");
      reconcileRunContinuations(reopened, identity.surfaceIdentity, now + 6002);
      expect(listRunContinuations(reopened, identity.surfaceIdentity)[0]).toMatchObject({ state: "failed", successorRunId: "ambiguous-successor" });
      await scanRunContinuations(reopened, identity.surfaceIdentity, dispatch, now + 6003);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { reopened.close(); }
  });

  it("persists one bounded continuation for the originating Run", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-1",
      surfaceIdentity: "telegram:interactive",
      chatKey: "-100:42",
      provider: "codex",
      reason: "CI is still running",
      afterSeconds: 60,
    }, Date.parse("2026-10-04T12:00:00.000Z"));

    expect(continuation).toEqual(expect.objectContaining({
      id: "run-1",
      state: "pending",
      provider: "codex",
      dueAt: "2026-10-04T12:01:00.000Z",
    }));
    expect(listRunContinuations(db)).toHaveLength(1);
    db.close();
  });

  it("claims only once when due and never replays a claimed continuation", () => {
    const { db, path } = setup();
    requestForActiveRun(db, {
      originRunId: "run-2",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "claude",
      reason: "deployment convergence pending",
      afterSeconds: 5,
    }, 1_000);

    expect(claimDueRunContinuation(db, "run-2", 5_999)).toBeNull();
    completeOriginRun(db, "run-2");
    expect(claimDueRunContinuation(db, "run-2", 6_000)?.state).toBe("claimed");
    expect(claimDueRunContinuation(db, "run-2", 7_000)).toBeNull();
    db.close();

    const reopened = openDb(path, { serviceId: "run-continuation-test-reopen", runId: "test-process-2" });
    expect(claimDueRunContinuation(reopened, "run-2", 8_000)).toBeNull();
    expect(listRunContinuations(reopened)[0].state).toBe("claimed");
    reopened.close();
  });

  it.each(["origin still running", "idle maintenance fence refuses a rollout-interrupted origin"])(
    "answers a no-op claim without taking the SQLite writer lock: %s",
    (scenario) => {
      const { db, path } = setup();
      const writer = new Database(path);
      try {
        db.insertRun("noop-origin", { surfaceIdentity: "telegram:interactive", chatKey: "123" }, "claude");
        requestRunContinuation(db, {
          originRunId: "noop-origin", surfaceIdentity: "telegram:interactive", chatKey: "123",
          provider: "claude", reason: "wait", afterSeconds: 5,
        }, 1_000);
        if (scenario !== "origin still running") {
          db.updateRunFailed("noop-origin", "interrupted_by_controlled_rollout");
          db.setSetting("agent-bridge:idle-maintenance:v1", "{}");
        }
        db.raw.pragma("busy_timeout = 0");
        writer.exec("BEGIN IMMEDIATE");
        expect(claimDueRunContinuation(db, "noop-origin", 6_000)).toBeNull();
        writer.exec("ROLLBACK");
        expect(listRunContinuations(db)[0].state).toBe("pending");
      } finally {
        writer.close();
        db.close();
      }
    },
  );

  it.each(["telegram:interactive", "discord:interactive", "slack:interactive"])("rotates an unadmitted ordinary wake without transferring authority to its stale dispatcher (%s)", (surfaceIdentity) => {
    const { db } = setup();
    try {
      const now = Date.now() - 6000;
      const identity = { surfaceIdentity, chatKey: "123" };
      const wake = requestForActiveRun(db, {
        ...identity, originRunId: "ordinary-origin", provider: "codex",
        reason: "continue existing objective", afterSeconds: 5,
        delivery: { chatId: "123", chatType: "private" },
      }, now);
      completeOriginRun(db, wake.originRunId);
      const first = claimDueRunContinuation(db, wake.id, now + 5000, {
        runId: "first-worker", claimToken: "first-token", leaseMs: 50,
      })!;
      expect(first).toMatchObject({ state: "claimed", claimToken: "first-token" });
      const turn = surfaceIdentity.startsWith("discord")
        ? buildDiscordRunContinuationTurn(first, "42")
        : buildTelegramRunContinuationTurn(first, "42");
      expect(turn).toMatchObject({ continuationClaimToken: "first-token" });
      reconcileRunContinuations(db, surfaceIdentity, now + 5100);
      const second = claimDueRunContinuation(db, wake.id, now + 5101, {
        runId: "second-worker", claimToken: "second-token", leaseMs: 10000,
      })!;
      expect(second).toMatchObject({ state: "claimed", claimToken: "second-token", expiresAt: wake.expiresAt });
      const lane = db.acquireLock(surfaceIdentity, identity.chatKey)!;
      db.insertRun("ordinary-successor", identity, "codex");
      expect(linkRunContinuationRun(db, wake.id, "ordinary-successor", first.claimToken, "codex", lane)).toBe(false);
      settleRunContinuation(db, wake.id, "failed", "stale dispatcher", Date.now(), first.claimToken);
      expect(listRunContinuations(db, surfaceIdentity)[0]).toMatchObject({ state: "claimed", claimToken: "second-token" });
      expect(linkRunContinuationRun(db, wake.id, "ordinary-successor", second.claimToken, "codex", lane)).toBe(true);
      db.unlock(lane);
    } finally { db.close(); }
  });

  it("allows a capacity wait to resume after its failed provider attempt settles", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 60,
      capacityWait: true,
    }, 1_000);

    expect(db.updateRunFailed("run-capacity", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    expect(claimDueRunContinuation(db, continuation.id, 61_000)?.state).toBe("claimed");
    db.close();
  });

  it("preserves a consumed inspection allowance across durable capacity retries", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity-inspected", surfaceIdentity: "telegram:interactive", chatKey: "123",
      provider: "codex", reason: "uncertain provider execution", afterSeconds: 5, capacityWait: true,
      reconciliationUsed: true,
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const claimed = claimDueRunContinuation(db, continuation.id, 6_000)!;
    requeueClaimedCapacityWait(db, continuation.id, 7_000, claimed.claimToken);
    expect(listRunContinuations(db)[0]).toMatchObject({ state: "pending", reconciliationUsed: true });
    db.close();
  });

  it.each([undefined, true, false])("preserves inspection evidence and the consumed allowance across provider requeue (%s)", (requiresInspection) => {
    const { db } = setup();
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "124" };
    const wait = requestForActiveRun(db, {
      originRunId: "run-capacity-provider-retry", ...identity,
      provider: "codex", reason: "uncertain provider execution", afterSeconds: 5, capacityWait: true, requiresInspection,
      ...(requiresInspection === false ? { reconciliationUsed: true as const } : {}),
    }, 1_000);
    expect(db.updateRunFailed(wait.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const claimed = claimDueRunContinuation(db, wait.id, 6_000)!;
    db.insertRun("capacity-successor", identity, "codex");
    expect(linkCapacityContinuationRun(db, wait.id, claimed.claimToken!, "capacity-successor")).toBe(true);
    expect(db.updateRunFailed("capacity-successor", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    expect(requeueContinuationAfterCapacity(db, wait.id, claimed.claimToken!, lane, {
      kind: "provider", runId: "capacity-successor", opportunity: {}, reconciliationUsed: true, requiresInspection: false,
    })).toBe(true);
    expect(listRunContinuations(db)[0]).toMatchObject({ state: "pending", reconciliationUsed: true, requiresInspection: true });
    db.close();
  });

  it("does not complete a capacity wait merely because its queue receipt disappeared", async () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity-ambiguous", surfaceIdentity: "telegram:interactive", chatKey: "123",
      provider: "codex", reason: "capacity wait", afterSeconds: 5, capacityWait: true,
      retainedPendingMessageIds: [999],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    await scanRunContinuations(db, "telegram:interactive", async () => true, 6_000);
    expect(listRunContinuations(db)[0].state).not.toBe("completed");
    db.close();
  });

  it("settles a completed capacity successor while its detached tool survives", async () => {
    const { db } = setup();
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "detached-capacity" };
    const rowId = db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, { prompt: "accepted", chatId: 1, chatType: "private" });
    const wait = requestForActiveRun(db, {
      originRunId: "detached-capacity-origin", ...identity, provider: "codex", reason: "capacity",
      afterSeconds: 5, capacityWait: true, retainedPendingMessageIds: [rowId],
      delivery: { chatId: 1, chatType: "private" },
    }, 1_000);
    db.updateRunFailed(wait.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    const claimed = claimDueRunContinuation(db, wait.id, 6_000)!;
    db.insertRun("detached-capacity-successor", identity, "codex");
    expect(linkCapacityContinuationRun(db, wait.id, claimed.claimToken!, "detached-capacity-successor")).toBe(true);
    completeOriginRun(db, "detached-capacity-successor");
    const tool = spawn(process.execPath, ["-e", "console.log('ready');setTimeout(()=>{},20000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: "detached-capacity-successor" }, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await once(tool.stdout!, "data");
      await scanRunContinuations(db, identity.surfaceIdentity, async () => undefined, 7_000);
      expect(listRunContinuations(db, identity.surfaceIdentity)[0]).toMatchObject({ state: "completed", successorRunId: "detached-capacity-successor" });
      expect(db.hasAnyPendingMessageId(identity.surfaceIdentity, identity.chatKey, [rowId])).toBe(false);
      expect(tool.exitCode).toBeNull();
    } finally {
      if (tool.exitCode === null && tool.signalCode === null) { tool.kill("SIGKILL"); await once(tool, "exit"); }
      db.close();
    }
  });

  it.each(["done", "failed", "running"] as const)("requires a matching completed successor to settle a capacity wait (%s)", async (status) => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: `origin-${status}`, surfaceIdentity: "telegram:interactive", chatKey: "123",
      provider: "codex", reason: "capacity wait", afterSeconds: 5, capacityWait: true,
      retainedPendingMessageIds: [999],
    }, 1_000);
    db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    await scanRunContinuations(db, "telegram:interactive", async (claim) => {
      db.insertRun(`successor-${status}`, { surfaceIdentity: claim.surfaceIdentity, chatKey: claim.chatKey }, "codex");
      expect(linkCapacityContinuationRun(db, claim.id, claim.claimToken!, `successor-${status}`)).toBe(true);
      if (status === "done") completeOriginRun(db, `successor-${status}`);
      if (status === "failed") db.updateRunFailed(`successor-${status}`, "failure");
      return true;
    }, 6_000);
    expect(listRunContinuations(db)[0].state === "completed").toBe(status === "done");
    db.close();
  });

  it("survives restart and dispatches a settled capacity wait only once", async () => {
    const { db, path } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity-restart",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [999],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    db.close();

    const reopened = openDb(path, { serviceId: "run-continuation-test-reopen", runId: "test-process-2" });
    const dispatch = vi.fn(async (claim) => {
      reopened.insertRun(`successor-${claim.id}`, { surfaceIdentity: claim.surfaceIdentity, chatKey: claim.chatKey }, "codex");
      expect(linkCapacityContinuationRun(reopened, claim.id, claim.claimToken!, `successor-${claim.id}`)).toBe(true);
      completeOriginRun(reopened, `successor-${claim.id}`);
    });
    await scanRunContinuations(reopened, "telegram:interactive", dispatch, 6_000);
    await scanRunContinuations(reopened, "telegram:interactive", dispatch, 7_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(reopened)[0]).toEqual(expect.objectContaining({ state: "completed", capacityWait: true }));
    reopened.close();
  });

  it("recovers a capacity continuation claimed before a crash and dispatches it exactly once on restart", async () => {
    const { db, path } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "task", chatId: 123, chatType: "private", userId: 42 });
    const receipt = db.dequeueMsgs("telegram:interactive", "123")[0];
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity-crash-claimed",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [receipt.id],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    const claimed = claimDueRunContinuation(db, continuation.id, 6_000, { leaseMs: 400 });
    expect(claimed?.state).toBe("claimed");

    expect(hasPendingCapacityWait(db, "telegram:interactive", "123")).toBe(true);
    expect(hasPendingCapacityWait(db, "telegram:interactive", "123", continuation.id)).toBe(false);

    db.close();

    const reopened = openDb(path, { serviceId: "run-continuation-test-reopen-crash", runId: "test-process-3" });
    expect(hasPendingCapacityWait(reopened, "telegram:interactive", "123")).toBe(true);

    const dispatch = vi.fn(async (claim) => {
      reopened.insertRun(`successor-${claim.id}`, { surfaceIdentity: claim.surfaceIdentity, chatKey: claim.chatKey }, "codex");
      expect(linkCapacityContinuationRun(reopened, claim.id, claim.claimToken!, `successor-${claim.id}`)).toBe(true);
      completeOriginRun(reopened, `successor-${claim.id}`);
      expect(reopened.retireQueuedPendingMsgs(claim.surfaceIdentity, claim.chatKey, [receipt.id])).toBe(true);
    });
    await scanRunContinuations(reopened, "telegram:interactive", dispatch, 6_500);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(reopened)[0]).toEqual(expect.objectContaining({ state: "completed", capacityWait: true }));

    await scanRunContinuations(reopened, "telegram:interactive", dispatch, 7_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    reopened.close();
  });

  it("cleans retained attachment files and parent directory on capacity retirement", () => {
    const { db } = setup();
    const uploadDir = join(tmpdir(), `bridge-uploads-test-${randomUUID()}`);
    mkdirSync(uploadDir, { recursive: true });
    const attachmentPath = join(uploadDir, "photo.jpg");
    writeFileSync(attachmentPath, "dummy image data");
    expect(existsSync(attachmentPath)).toBe(true);

    db.enqueueMsg("telegram:interactive", "123", {
      prompt: "analyze photo",
      chatId: 123,
      threadId: null,
      chatType: "private",
      userId: 42,
      attachments: [attachmentPath],
      scheduledOccurrenceKey: null,
    });
    const pending = db.dequeueMsgs("telegram:interactive", "123");
    expect(pending).toHaveLength(1);

    expect(db.retireQueuedPendingMsgs("telegram:interactive", "123", [pending[0].id])).toBe(true);
    expect(existsSync(attachmentPath)).toBe(false);
    expect(existsSync(uploadDir)).toBe(false);
    db.close();
  });


  it("keeps a capacity wait pending when its wake did not claim progress", async () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity-unclaimed",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 5,
      capacityWait: true,
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const dispatch = vi.fn(async () => false);
    await scanRunContinuations(db, "telegram:interactive", dispatch, 6_000);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "pending", expiresAt: continuation.expiresAt }));
    db.close();
  });

  it("expires the original capacity lifetime without dispatching and reports it once", async () => {
    const { db } = setup();
    const { id, receiptIds } = enqueueReceiptAlbum(db);
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity-expiry",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [id],
    }, 1_000);
    for (const receiptId of receiptIds) db.linkEventReceiptRun(receiptId, continuation.originRunId);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const expired = vi.fn();
    await scanRunContinuations(db, "telegram:interactive", vi.fn(), Date.parse(continuation.expiresAt), { onCapacityExpired: expired });
    expect(expired).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "expired" }));
    expect(db.hasAnyPendingMessageId("telegram:interactive", "123", [id])).toBe(false);
    expect(receiptIds.map(id => db.getEventReceipt(id)?.status)).toEqual(["failed", "failed"]);
    db.close();
  });

  it("cancels a claimed capacity wake before it can requeue the retained task", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-capacity-cancelled-wake",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 5,
      capacityWait: true,
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    expect(claimDueRunContinuation(db, continuation.id, 6_000)?.state).toBe("claimed");
    expect(cancelPendingRunContinuation(db, continuation.id, "session reset by user", 6_001)).toBe(true);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "cancelled" }));
    db.close();
  });

  it("reschedules the same logical capacity wait after another rejected attempt", () => {
    const { db } = setup();
    const first = requestForActiveRun(db, {
      continuationId: "capacity-wait:42",
      originRunId: "run-capacity-first",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 5,
      capacityWait: true,
    }, 1_000);
    expect(db.updateRunFailed(first.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    expect(claimDueRunContinuation(db, first.id, 6_000)?.state).toBe("claimed");

    db.insertRun("run-capacity-second", { surfaceIdentity: "telegram:interactive", chatKey: "123" }, "codex");
    expect(db.updateRunFailed("run-capacity-second", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const rescheduled = requestRunContinuation(db, {
      continuationId: first.id,
      originRunId: "run-capacity-second",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 60,
      capacityWait: true,
    }, 7_000);
    expect(rescheduled).toEqual(expect.objectContaining({ id: first.id, originRunId: "run-capacity-second", state: "pending" }));
    expect(rescheduled.expiresAt).toBe(first.expiresAt);
    expect(listRunContinuations(db)).toHaveLength(1);
    db.close();
  });

  it("persists the single capacity notice decision across a restart", () => {
    const { db, path } = setup();
    const continuation = requestForActiveRun(db, {
      continuationId: "capacity-wait:notice",
      originRunId: "run-capacity-notice",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "all permitted providers are temporarily at capacity",
      afterSeconds: 5,
      capacityWait: true,
    }, 1_000);
    expect(claimCapacityWaitNotice(db, continuation.id)).toBe(true);
    expect(claimCapacityWaitNotice(db, continuation.id)).toBe(false);
    db.close();

    const reopened = openDb(path, { serviceId: "run-continuation-test-reopen", runId: "test-process-2" });
    expect(claimCapacityWaitNotice(reopened, continuation.id)).toBe(false);
    expect(listRunContinuations(reopened)[0]).toEqual(expect.objectContaining({ capacityNoticeSent: true }));
    reopened.close();
  });

  it("does not resume while the originating Run is still active", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-active",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 5,
    }, 1_000);

    const dispatch = vi.fn(async (wake: RunContinuation) => { admitSuccessor(db, wake); });
    await scanRunContinuations(db, "telegram:interactive", dispatch, 6_000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0].state).toBe("pending");

    completeOriginRun(db, "run-active");
    await scanRunContinuations(db, "telegram:interactive", dispatch, 6_001);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(db)[0].state).toBe("completed");
    db.close();
  });

  it("real continuation callback does not complete continuation when child interactive turn fails", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-failed-real-dispatch",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-failed-real-dispatch");

    const { ProviderFallbackChain } = await import("../src/providerFallback.js");
    const { dispatchInteractiveTurnWithFallback } = await import("../src/interactiveBot.js");
    const fallbackChain = new ProviderFallbackChain(["codex"], db, "telegram:interactive", () => true);
    const mockEngine = {
      handleInteractiveTurn: vi.fn().mockResolvedValue("failed"),
      executeClaimedMessage: vi.fn(),
    };
    const deps = {
      engines: { codex: mockEngine as any },
      fallbackChain,
      db,
      notify: vi.fn(),
    };

    const continuationCallback = async (continuation: RunContinuation) => {
      const turn = buildTelegramRunContinuationTurn(continuation, 42);
      return dispatchInteractiveTurnWithFallback(turn, deps);
    };

    await scanRunContinuations(db, "telegram:interactive", continuationCallback, 6_000);
    expect(listRunContinuations(db)[0].state).toBe("failed");
    db.close();
  });

  it("does not complete continuation when dispatch reports queued and preserves claimed state", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-queued-dispatch",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-queued-dispatch");

    await scanRunContinuations(db, "telegram:interactive", async (wake) => {
      db.enqueueMsg(wake.surfaceIdentity, wake.chatKey, { prompt: "wake", chatId: 123, chatType: "private", scheduledOccurrenceKey: `run-continuation:v1:${wake.id}` });
    }, 6_000);
    const continuations = listRunContinuations(db);
    expect(continuations[0].state).toBe("claimed");
    db.close();
  });

  it("does not mark a continuation complete when dispatch reports a failed Run", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-failed-dispatch",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-failed-dispatch");

    // A successful callback cannot outrank the successor's durable failure.
    await scanRunContinuations(db, "telegram:interactive", async (wake) => { admitSuccessor(db, wake, "failed"); return "committed"; }, 6_000);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "failed" }));
    db.close();
  });

  it.each(["telegram:interactive", "acp:outward"])("derives ordinary completion from the exact successor, never the dispatcher, on %s", async (surfaceIdentity) => {
    const { db } = setup();
    const identity = { surfaceIdentity, chatKey: "evidence" };
    const request = (originRunId: string) => {
      db.insertRun(originRunId, identity, "codex");
      persistProviderSession(db, identity, "codex", "session", originRunId);
      requestRunContinuation(db, { originRunId, ...identity, provider: "codex", reason: "check", afterSeconds: 5,
        ...(surfaceIdentity === "acp:outward" ? { outwardSessionId: "ws" } : { delivery: { chatId: 1, chatType: "private" } }) }, 1_000);
      db.updateRunCompleted(originRunId, "pending", "session");
    };
    const state = (id: string) => listRunContinuations(db).find((wake) => wake.id === id);
    const outcome = (runId: string) => db.raw.prepare("UPDATE bridge_runs SET outcome_status = 'complete' WHERE run_id = ?").run(runId);
    // Success reported without any durable successor is not completion.
    request("claimed-success");
    await scanRunContinuations(db, surfaceIdentity, async () => true, 6_000);
    expect(state("claimed-success")).toMatchObject({ state: "failed" });
    // A callback that throws after its successor finished did complete.
    request("late-throw");
    await scanRunContinuations(db, surfaceIdentity, async (wake) => {
      outcome(admitSuccessor(db, wake));
      throw new Error("delivery failed after commit");
    }, 6_000);
    expect(state("late-throw")).toMatchObject({ state: "completed", successorRunId: "late-throw-successor" });
    // A still-running successor stays claimed and settles later from its own Run.
    request("running");
    await scanRunContinuations(db, surfaceIdentity, async (wake) => { admitSuccessor(db, wake, "running"); throw new Error("lost"); }, 6_000);
    expect(state("running")).toMatchObject({ state: "claimed" });
    outcome("running-successor");
    db.updateRunCompleted("running-successor", "done", "session");
    await scanRunContinuations(db, surfaceIdentity, async () => { throw new Error("must not dispatch again"); }, 7_000);
    expect(state("running")).toMatchObject({ state: "completed" });
    db.close();
  });

  it("does not resume if the provider session binding changed after the origin Run", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-session-cleared",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-session-cleared");
    persistProviderSession(db, { surfaceIdentity: "telegram:interactive", chatKey: "123" }, "codex", null);

    const dispatch = vi.fn(async () => undefined);
    await scanRunContinuations(db, "telegram:interactive", dispatch, 6_000);

    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({
      state: "cancelled",
      error: "originating provider session binding changed",
    }));
    db.close();
  });

  it("preserves pending continuation across restart and dispatches it exactly once", async () => {
    const { db, path } = setup();
    requestForActiveRun(db, {
      originRunId: "run-3",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "qualification pending",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-3");
    db.close();

    const reopened = openDb(path, { serviceId: "run-continuation-test-reopen", runId: "test-process-2" });
    const dispatch = vi.fn(async (wake: RunContinuation) => { admitSuccessor(reopened, wake); });
    await scanRunContinuations(reopened, "telegram:interactive", dispatch, 6_000);
    await scanRunContinuations(reopened, "telegram:interactive", dispatch, 7_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(reopened)[0].state).toBe("completed");
    reopened.close();
  });

  it("expires bounded continuation instead of dispatching indefinitely", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-4",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "wait",
      afterSeconds: 5,
    }, 1_000);
    const dispatch = vi.fn(async () => undefined);
    await scanRunContinuations(db, "telegram:interactive", dispatch, 1_000 + 2 * 60 * 60 * 1_000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0].state).toBe("expired");
    db.close();
  });

  it("records failed dispatch and does not retry it", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-5",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-5");
    const dispatch = vi.fn(async () => { throw new Error("dispatch failed"); });
    await scanRunContinuations(db, "telegram:interactive", dispatch, 6_000);
    await scanRunContinuations(db, "telegram:interactive", dispatch, 7_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "failed", error: "dispatch failed" }));
    db.close();
  });

  it("builds a continuation turn back into the exact Telegram conversation", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-6",
      surfaceIdentity: "telegram:interactive",
      chatKey: "-100:42",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 60,
    }, 1_000);
    const turn = buildTelegramRunContinuationTurn(continuation, "123");
    expect(turn.chatKey).toBe("-100:42");
    expect(turn.threadId).toBe("42");
    expect(turn.delivery).toEqual({ chatId: -100, chatType: "supergroup", threadId: 42 });
    expect(turn.text).toContain("CI pending");
    db.close();
  });

  it("builds a continuation turn back into the exact Discord channel", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-discord",
      surfaceIdentity: "discord:interactive",
      chatKey: "123456789012345678",
      provider: "claude",
      reason: "CI pending",
      afterSeconds: 60,
    }, 1_000);
    const turn = buildDiscordRunContinuationTurn(continuation, "987654321");
    expect(turn.chatKey).toBe("123456789012345678");
    expect(turn.delivery).toEqual({ chatId: "123456789012345678", chatType: "private" });
    expect(turn.surroundingContext).toEqual([]);
    expect(turn.text).toContain("CI pending");
    db.close();
  });

  it("rejects unbounded or too-short delays", () => {
    const { db } = setup();
    const base = {
      originRunId: "run-7",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex" as const,
      reason: "wait",
    };
    expect(() => requestRunContinuation(db, { ...base, afterSeconds: 4 })).toThrow(/between 5 and 1800/);
    expect(() => requestRunContinuation(db, { ...base, afterSeconds: 1801 })).toThrow(/between 5 and 1800/);
    db.close();
  });

  it("cancels a pending continuation when its originating Run fails or is cancelled", async () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-cancelled",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 5,
    }, 1_000);

    expect(cancelPendingRunContinuation(db, "run-cancelled", "originating Run failed", 2_000)).toBe(true);
    const dispatch = vi.fn(async () => undefined);
    await scanRunContinuations(db, "telegram:interactive", dispatch, 6_000);

    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({
      state: "cancelled",
      error: "originating Run failed",
    }));
    db.close();
  });

  it("settles only a claimed continuation", () => {
    const { db } = setup();
    requestForActiveRun(db, {
      originRunId: "run-8",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "wait",
      afterSeconds: 5,
    }, 1_000);
    settleRunContinuation(db, "run-8", "completed", undefined, 2_000);
    completeOriginRun(db, "run-8");
    expect(listRunContinuations(db)[0].state).toBe("pending");
    const claimed = claimDueRunContinuation(db, "run-8", 6_000)!;
    settleRunContinuation(db, "run-8", "completed", undefined, 7_000, claimed.claimToken);
    expect(listRunContinuations(db)[0].state).toBe("completed");
    db.close();
  });

  it("does not overwrite a failed capacity wait when expiry notification settles late", async () => {
    const { db } = setup();
    const wait = requestForActiveRun(db, {
      originRunId: "expiry-failure-race", surfaceIdentity: "telegram:interactive",
      chatKey: "123", provider: "codex", reason: "capacity wait",
      afterSeconds: 5, capacityWait: true,
    }, 1_000);
    const expiry = Date.parse(wait.expiresAt);
    const onCapacityExpired = vi.fn(async (claimed: typeof wait) => {
      // The notification is in flight when another completion owner wins.
      settleRunContinuation(db, claimed.id, "failed", "other owner settled", expiry, claimed.claimToken);
      expect(listRunContinuations(db)[0]).toMatchObject({ state: "failed", error: "other owner settled" });
    });
    await scanRunContinuations(db, "telegram:interactive", vi.fn(), expiry, { onCapacityExpired });

    expect(onCapacityExpired).toHaveBeenCalledOnce();
    expect(listRunContinuations(db)[0]).toMatchObject({ state: "failed", error: "other owner settled" });
    db.close();
  });

  it("does not revive a failed capacity wait from a stale expiry-scan candidate", async () => {
    const { db } = setup();
    const wait = requestForActiveRun(db, {
      originRunId: "expiry-stale-candidate", surfaceIdentity: "telegram:interactive",
      chatKey: "123", provider: "codex", reason: "capacity wait",
      afterSeconds: 5, capacityWait: true,
    }, 1_000);
    expect(db.updateRunFailed("expiry-stale-candidate", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const claim = claimDueRunContinuation(db, wait.id, 6_000);
    expect(claim?.claimToken).toBeTruthy();
    const expiry = Date.parse(wait.expiresAt);
    const onCapacityExpired = vi.fn();

    // Settle after the scan has selected its stale claimed candidate but
    // before its next transactional read. The failed record must not be claimed.
    vi.spyOn(db, "hasChatLock").mockImplementationOnce(() => {
      settleRunContinuation(db, wait.id, "failed", "other owner settled", expiry, claim!.claimToken);
      return false;
    });
    await scanRunContinuations(db, "telegram:interactive", vi.fn(), expiry, { onCapacityExpired });

    expect(onCapacityExpired).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0]).toMatchObject({ state: "failed", error: "other owner settled" });
    db.close();
  });

  it("does not allow competing runner to reclaim active claimed capacity wait (P1)", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-origin",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [999],
    }, 1_000);
    expect(db.updateRunFailed("run-origin", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    // Runner 1 claims it at due time:
    const claimed = claimDueRunContinuation(db, continuation.id, 6_000, { runId: "runner-1" });
    expect(claimed).not.toBeNull();
    expect(claimed?.state).toBe("claimed");

    // Runner 2 attempts to claim it while Runner 1 is still alive and lease active:
    const competing = claimDueRunContinuation(db, continuation.id, 7_000, {
      runId: "runner-2",
      isProcessAlive: (runId) => runId === "runner-1",
    });
    expect(competing).toBeNull();
    db.close();
  });

  it("reclaims stale claimed capacity wait after claimant crashes before lock (P1)", () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const queuedId = db.dequeueMsgs("telegram:interactive", "123")[0].id;
    // Re-enqueue so it exists in pending_messages:
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];

    const continuation = requestForActiveRun(db, {
      originRunId: "run-origin-crash",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed("run-origin-crash", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    // Runner 1 claimed it:
    claimDueRunContinuation(db, continuation.id, 6_000, { runId: "dead-runner" });

    // Dead-runner crashed (isProcessAlive returns false):
    const reclaimed = claimDueRunContinuation(db, continuation.id, 8_000, {
      runId: "recovering-runner",
      isProcessAlive: (runId) => runId !== "dead-runner",
    });
    expect(reclaimed).not.toBeNull();
    expect(reclaimed?.state).toBe("claimed");
    db.close();
  });

  it("settles as completed without re-executing if task completed before crash (P1)", async () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-origin-done",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [888], // Note: 888 does NOT exist in pending_messages because it completed!
    }, 1_000);
    expect(db.updateRunFailed("run-origin-done", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    // Claimed before crash:
    const claim = claimDueRunContinuation(db, continuation.id, 6_000, { runId: "dead-runner" })!;
    db.insertRun("successor-before-crash", { surfaceIdentity: continuation.surfaceIdentity, chatKey: continuation.chatKey }, "codex");
    expect(linkCapacityContinuationRun(db, continuation.id, claim.claimToken!, "successor-before-crash")).toBe(true);
    completeOriginRun(db, "successor-before-crash");

    const dispatch = vi.fn();
    // Scan after crash:
    await scanRunContinuations(db, "telegram:interactive", dispatch, 10_000, {
      isProcessAlive: () => false,
    });

    // Should NOT have dispatched again:
    expect(dispatch).not.toHaveBeenCalled();
    // Should be settled as completed:
    expect(listRunContinuations(db)[0].state).toBe("completed");
    db.close();
  });

  it("releases the lane when a claimed wait has lost its retained receipt", async () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "origin-missing-receipt", surfaceIdentity: "telegram:interactive", chatKey: "123",
      provider: "codex", reason: "capacity wait", afterSeconds: 5, capacityWait: true,
      retainedPendingMessageIds: [999],
    }, 1_000);
    db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    const claim = claimDueRunContinuation(db, continuation.id, 6_000)!;
    db.enqueueMsg(continuation.surfaceIdentity, continuation.chatKey, { prompt: "other task", chatId: 123, chatType: "private", userId: 42 });
    const engine = new BridgeEngine({ surfaceIdentity: continuation.surfaceIdentity, kind: "codex",
      botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]),
      executionMode: "safe", busyMessageMode: "augment", pollIntervalMs: 1000 }, db, {} as any);
    await engine.recoverPendingQueue(continuation.chatKey, continuation.id, claim.claimToken);
    expect(db.hasChatLock(continuation.chatKey)).toBe(false);
    expect(db.pendingMsgCount(continuation.surfaceIdentity, continuation.chatKey)).toBe(1);
    db.close();
  });

  it("reconciles a failed successor after restart without replaying its consumed receipt", async () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "origin-failed-restart", surfaceIdentity: "telegram:interactive", chatKey: "123",
      provider: "codex", reason: "capacity wait", afterSeconds: 5, capacityWait: true,
      retainedPendingMessageIds: [888],
    }, 1_000);
    db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    const claim = claimDueRunContinuation(db, continuation.id, 6_000)!;
    db.insertRun("successor-failed-restart", { surfaceIdentity: continuation.surfaceIdentity, chatKey: continuation.chatKey }, "codex");
    expect(linkCapacityContinuationRun(db, continuation.id, claim.claimToken!, "successor-failed-restart")).toBe(true);
    db.updateRunFailed("successor-failed-restart", "auth required");
    const dispatch = vi.fn();
    await scanRunContinuations(db, continuation.surfaceIdentity, dispatch, 100_000, { isProcessAlive: () => false });
    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0].state).toBe("failed");
    db.close();
  });

  it.each(["done", "failed", "cancelled"] as const)("retires a retained receipt after its linked successor is terminal (%s)", async (status) => {
    const { db, path } = setup();
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "123" };
    const { id, receiptIds } = enqueueReceiptAlbum(db);
    const otherId = db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, { prompt: "unrelated task", chatId: 123, chatType: "private" });
    const wait = requestForActiveRun(db, {
      ...identity, originRunId: "retained-origin", provider: "codex", reason: "capacity wait",
      afterSeconds: 5, capacityWait: true, retainedPendingMessageIds: [id],
    }, 1_000);
    for (const receiptId of receiptIds) db.linkEventReceiptRun(receiptId, wait.originRunId);
    db.updateRunFailed(wait.originRunId, "MODEL_CAPACITY_EXHAUSTED");
    const claim = claimDueRunContinuation(db, wait.id, 6_000, { leaseMs: 500 })!;
    db.insertRun("retained-successor", identity, "codex");
    expect(linkCapacityContinuationRun(db, wait.id, claim.claimToken!, "retained-successor")).toBe(true);
    if (status === "done") completeOriginRun(db, "retained-successor");
    if (status === "failed") db.updateRunFailed("retained-successor", "terminal failure");
    if (status === "cancelled") db.updateRunCancelled("retained-successor", "user");
    db.close();

    const reopened = openDb(path, { serviceId: "reconcile-retained", runId: "new-owner" });
    try {
      const dispatch = vi.fn();
      await scanRunContinuations(reopened, identity.surfaceIdentity, dispatch, 100_000, { isProcessAlive: () => false });
      expect(dispatch).not.toHaveBeenCalled();
      expect(listRunContinuations(reopened)[0].state).toBe(status === "done" ? "completed" : status);
      expect(reopened.hasAnyPendingMessageId(identity.surfaceIdentity, identity.chatKey, [id])).toBe(false);
      expect(reopened.hasAnyPendingMessageId(identity.surfaceIdentity, identity.chatKey, [otherId])).toBe(true);
      expect(receiptIds.map(id => reopened.getEventReceipt(id)?.status)).toEqual([status === "done" ? "completed" : status, status === "done" ? "completed" : status]);
      expect(receiptIds.map(id => reopened.getEventReceipt(id)?.result_reference)).toEqual(["retained-successor", "retained-successor"]);
    } finally { reopened.close(); }
  });

  it("does not mark capacity wait expired while chat execution lock is held (P1)", async () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const msg = db.dequeueMsgs("telegram:interactive", "123")[0];
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];

    const continuation = requestForActiveRun(db, {
      originRunId: "run-origin-exp",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed("run-origin-exp", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    // Hold chat execution lock (active execution in flight):
    const handle = db.acquireLock("telegram:interactive", "123");
    expect(handle).not.toBeNull();

    const onExpired = vi.fn();
    // Scan at expiry time:
    await scanRunContinuations(db, "telegram:interactive", vi.fn(), Date.parse(continuation.expiresAt) + 1_000, {
      onCapacityExpired: onExpired,
    });

    // Must NOT be marked expired while lock is held:
    expect(onExpired).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0].state).not.toBe("expired");

    // Release chat lock:
    db.unlock(handle!);

    // Next scan now successfully retires and marks expired:
    await scanRunContinuations(db, "telegram:interactive", vi.fn(), Date.parse(continuation.expiresAt) + 2_000, {
      onCapacityExpired: onExpired,
    });
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(db)[0].state).toBe("expired");
    db.close();
  });

  it("competing runner cannot reclaim active claimed capacity wait before lease expiry under default options", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-compete-default",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
    }, 1_000);
    expect(db.updateRunFailed("run-compete-default", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    // Runner 1 claims with default lease (90s) at t=6000
    const claim1 = claimDueRunContinuation(db, continuation.id, 6_000, { runId: "runner-1" });
    expect(claim1).not.toBeNull();
    expect(claim1?.claimRunId).toBe("runner-1");

    // Runner 2 attempts to claim at t=10000 (before 90s lease expires, default options - no custom isProcessAlive)
    const competing = claimDueRunContinuation(db, continuation.id, 10_000, { runId: "runner-2" });
    expect(competing).toBeNull();

    // Runner 2 attempts to claim at t=100000 (after 90s lease expired)
    const reclaimed = claimDueRunContinuation(db, continuation.id, 100_000, { runId: "runner-2" });
    expect(reclaimed).not.toBeNull();
    expect(reclaimed?.claimRunId).toBe("runner-2");
    db.close();
  });

  it("stale claimant callback cannot settle or requeue continuation after newer claimant took ownership", () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "task", chatId: 123, chatType: "private", userId: 42 });
    const receipt = db.dequeueMsgs("telegram:interactive", "123")[0];
    const continuation = requestForActiveRun(db, {
      originRunId: "run-stale-callback",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [receipt.id],
    }, 1_000);
    expect(db.updateRunFailed("run-stale-callback", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    // Runner 1 claims with short lease (1000ms) at t=6000
    const runner1Claim = claimDueRunContinuation(db, continuation.id, 6_000, { runId: "runner-1", leaseMs: 1_000 })!;

    // Lease expires at t=8000; Runner 2 claims continuation
    const runner2Claim = claimDueRunContinuation(db, continuation.id, 8_000, { runId: "runner-2", leaseMs: 10_000 });
    expect(runner2Claim?.claimRunId).toBe("runner-2");

    db.insertRun("successor-fenced", { surfaceIdentity: continuation.surfaceIdentity, chatKey: continuation.chatKey }, "codex");
    expect(linkCapacityContinuationRun(db, continuation.id, runner1Claim.claimToken!, "successor-fenced")).toBe(false);
    expect(linkRunContinuationRun(db, continuation.id, "successor-fenced")).toBe(false);
    expect(linkCapacityContinuationRun(db, continuation.id, runner2Claim!.claimToken!, "successor-fenced")).toBe(true);
    completeOriginRun(db, "successor-fenced");
    expect(db.retireQueuedPendingMsgs(continuation.surfaceIdentity, continuation.chatKey, [receipt.id])).toBe(true);

    // Stale runner 1 returns late at t=8500 and attempts to requeue:
    requeueClaimedCapacityWait(db, continuation.id, 8_500, runner1Claim.claimToken);
    // Ownership MUST still belong to runner 2, state still claimed:
    let current = listRunContinuations(db)[0];
    expect(current.state).toBe("claimed");
    expect(current.claimRunId).toBe("runner-2");

    // Stale runner 1 attempts to settle as completed:
    settleRunContinuation(db, continuation.id, "completed", undefined, 8_600, runner1Claim.claimToken);
    current = listRunContinuations(db)[0];
    expect(current.state).toBe("claimed");
    expect(current.claimRunId).toBe("runner-2");

    // Authoritative runner 2 settles as completed:
    settleRunContinuation(db, continuation.id, "completed", undefined, 9_000, runner2Claim.claimToken);
    current = listRunContinuations(db)[0];
    expect(current.state).toBe("completed");
    db.close();
  });

  it("settleRunContinuation cannot overwrite cancelled or completed continuation", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-protect-state",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
    }, 1_000);

    // User cancels wait:
    expect(cancelPendingRunContinuation(db, continuation.id, "user stopped")).toBe(true);
    expect(listRunContinuations(db)[0].state).toBe("cancelled");

    // Stale expiry or completion callback:
    settleRunContinuation(db, continuation.id, "expired", undefined, 10_000);
    expect(listRunContinuations(db)[0].state).toBe("cancelled");

    settleRunContinuation(db, continuation.id, "completed", undefined, 10_000);
    expect(listRunContinuations(db)[0].state).toBe("cancelled");
    db.close();
  });

  it("retries expiry cleanup failures without blocking another Workstream", async () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];

    const continuation = requestForActiveRun(db, {
      originRunId: "run-exp-retry",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed("run-exp-retry", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const other = requestForActiveRun(db, {
      originRunId: "run-exp-independent", surfaceIdentity: "telegram:interactive", chatKey: "456",
      provider: "codex", reason: "capacity wait", afterSeconds: 5, capacityWait: true,
    }, 1_000);
    expect(db.updateRunFailed("run-exp-independent", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    const onExpired = vi.fn(async (current: { id: string }) => {
      if (current.id === continuation.id && onExpired.mock.calls.filter(([row]) => row.id === current.id).length === 1) {
        throw new Error("Telegram transient delivery failure");
      }
    });

    const expiryTime = Date.parse(continuation.expiresAt) + 1_000;

    // A failed notice/cleanup keeps its own claim retryable, but does not stop
    // expiry cleanup for another Workstream in the same scan.
    await scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime, {
      onCapacityExpired: onExpired,
      leaseMs: 500,
    });

    // Original pending message was safely retired from queue (cannot be replayed):
    expect(db.hasAnyPendingMessageId("telegram:interactive", "123", [pendingMsg.id])).toBe(false);

    // The failed callback stays claimed for bounded retry; the sibling settles.
    const afterFail = listRunContinuations(db).find((row) => row.id === continuation.id)!;
    expect(afterFail.state).toBe("claimed");
    expect(afterFail.expiryDeliveryPending).toBe(true);
    expect(listRunContinuations(db).find((row) => row.id === other.id)?.state).toBe("expired");
    expect(onExpired).toHaveBeenCalledTimes(2);

    await scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime + 1_000, {
      onCapacityExpired: onExpired,
    });
    expect(onExpired).toHaveBeenCalledTimes(3);
    expect(listRunContinuations(db).find((row) => row.id === continuation.id)?.state).toBe("expired");
    db.close();
  });

  it("concurrent scans do not duplicate final expiry notification", async () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];

    const continuation = requestForActiveRun(db, {
      originRunId: "run-exp-concurrent",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed("run-exp-concurrent", "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    const onExpired = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const expiryTime = Date.parse(continuation.expiresAt) + 1_000;

    // Run two concurrent scans:
    await Promise.all([
      scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime, { onCapacityExpired: onExpired, runId: "runner-a" }),
      scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime, { onCapacityExpired: onExpired, runId: "runner-b" }),
    ]);

    // Exactly one scan delivered the notification:
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(db)[0].state).toBe("expired");
    db.close();
  });

  it("fences concurrent expiry delivery attempts from the same service run", async () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];
    const continuation = requestForActiveRun(db, {
      originRunId: "run-exp-same-runner",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    let releaseDelivery!: () => void;
    const deliveryPending = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const onExpired = vi.fn(() => deliveryPending);
    const expiryTime = Date.parse(continuation.expiresAt) + 1_000;

    const first = scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime, {
      onCapacityExpired: onExpired,
      runId: "same-service-run",
    });
    await vi.waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1));
    const second = scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime, {
      onCapacityExpired: onExpired,
      runId: "same-service-run",
    });
    await second;
    expect(onExpired).toHaveBeenCalledTimes(1);

    releaseDelivery();
    await first;
    expect(listRunContinuations(db)[0].state).toBe("expired");
    db.close();
  });

  it("does not supersede a known-live expiry delivery after its lease", async () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];
    const continuation = requestForActiveRun(db, {
      originRunId: "run-exp-live-claimant",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    let releaseDelivery!: () => void;
    const deliveryPending = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const onExpired = vi.fn(() => deliveryPending);
    const expiryTime = Date.parse(continuation.expiresAt) + 1_000;
    const options = { onCapacityExpired: onExpired, runId: "live-runner", leaseMs: 1_000, isProcessAlive: () => true };

    const first = scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime, options);
    await vi.waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1));
    await scanRunContinuations(db, "telegram:interactive", vi.fn(), expiryTime + 1_001, options);
    expect(onExpired).toHaveBeenCalledTimes(1);

    releaseDelivery();
    await first;
    expect(listRunContinuations(db)[0].state).toBe("expired");
    db.close();
  });

  it("fences a stale callback after same-service lease reclamation", () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "task", chatId: 123, chatType: "private", userId: 42 });
    const receipt = db.dequeueMsgs("telegram:interactive", "123")[0];
    const continuation = requestForActiveRun(db, {
      originRunId: "run-same-service-stale",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [receipt.id],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    const first = claimDueRunContinuation(db, continuation.id, 6_000, { runId: "same-service", leaseMs: 1_000 })!;
    const second = claimDueRunContinuation(db, continuation.id, 8_000, { runId: "same-service", leaseMs: 10_000 })!;
    const firstToken = (first as any).claimToken ?? first.claimRunId;
    const secondToken = (second as any).claimToken ?? second.claimRunId;

    db.insertRun("successor-fenced", { surfaceIdentity: continuation.surfaceIdentity, chatKey: continuation.chatKey }, "codex");
    expect(linkCapacityContinuationRun(db, continuation.id, second.claimToken!, "successor-fenced")).toBe(true);
    completeOriginRun(db, "successor-fenced");
    expect(db.retireQueuedPendingMsgs(continuation.surfaceIdentity, continuation.chatKey, [receipt.id])).toBe(true);

    expect(firstToken).not.toBe(secondToken);
    settleRunContinuation(db, continuation.id, "completed", undefined, 8_100, firstToken);
    requeueClaimedCapacityWait(db, continuation.id, 8_200, firstToken);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "claimed", claimRunId: "same-service" }));

    settleRunContinuation(db, continuation.id, "completed", undefined, 8_300, secondToken);
    expect(listRunContinuations(db)[0].state).toBe("completed");
    db.close();
  });

  it("keeps a thrown capacity wake under its continuation for a bounded retry", async () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];
    const continuation = requestForActiveRun(db, {
      originRunId: "run-wake-throw",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);

    await scanRunContinuations(db, "telegram:interactive", async () => {
      throw new Error("transient queue recovery failure");
    }, 6_000);

    expect(db.hasAnyPendingMessageId("telegram:interactive", "123", [pendingMsg.id])).toBe(true);
    expect(hasPendingCapacityWait(db, "telegram:interactive", "123")).toBe(true);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "pending", capacityWait: true }));
    db.close();
  });

  it("settles a completed retained task during expiry without stranding its claimed wait", async () => {
    const { db } = setup();
    db.enqueueMsg("telegram:interactive", "123", { prompt: "test prompt", chatId: 123, chatType: "private", userId: 42 });
    const pendingMsg = db.dequeueMsgs("telegram:interactive", "123")[0];
    const continuation = requestForActiveRun(db, {
      originRunId: "run-expiry-completed-task",
      surfaceIdentity: "telegram:interactive",
      chatKey: "123",
      provider: "codex",
      reason: "capacity wait",
      afterSeconds: 5,
      capacityWait: true,
      retainedPendingMessageIds: [pendingMsg.id],
    }, 1_000);
    expect(db.updateRunFailed(continuation.originRunId, "MODEL_CAPACITY_EXHAUSTED")).toBe(true);
    const claimed = claimDueRunContinuation(db, continuation.id, 6_000, { leaseMs: 500 })!;
    db.insertRun("successor-expiry", { surfaceIdentity: continuation.surfaceIdentity, chatKey: continuation.chatKey }, "codex");
    expect(linkCapacityContinuationRun(db, continuation.id, claimed.claimToken!, "successor-expiry")).toBe(true);
    completeOriginRun(db, "successor-expiry");
    expect(db.retireQueuedPendingMsgs("telegram:interactive", "123", [pendingMsg.id])).toBe(true);

    await scanRunContinuations(db, "telegram:interactive", vi.fn(), Date.parse(continuation.expiresAt) + 1_000);

    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "completed", claimToken: claimed.claimToken }));
    db.close();
  });

  it("carries scheduledOccurrenceKey correlation on continuation turns", () => {
    const { db } = setup();
    const continuation = requestForActiveRun(db, {
      originRunId: "run-turn-key",
      surfaceIdentity: "telegram:interactive",
      chatKey: "-100:42",
      provider: "codex",
      reason: "CI pending",
      afterSeconds: 60,
    }, 1_000);
    const tgTurn = buildTelegramRunContinuationTurn(continuation, "123");
    expect(tgTurn.scheduledOccurrenceKey).toBe("run-continuation:v1:run-turn-key");

    const discordContinuation = requestForActiveRun(db, {
      originRunId: "run-discord-key",
      surfaceIdentity: "discord:interactive",
      chatKey: "123456789",
      provider: "claude",
      reason: "CI pending",
      afterSeconds: 60,
    }, 1_000);
    const dcTurn = buildDiscordRunContinuationTurn(discordContinuation, "456");
    expect(dcTurn.scheduledOccurrenceKey).toBe("run-continuation:v1:run-discord-key");
    db.close();
  });
  it("settles a queued continuation to completed when the queued turn later executes and succeeds", async () => {
    const { db } = setup();
    const now = Date.now() - 6000;
    const chatKey = "123";
    requestForActiveRun(db, {
      originRunId: "run-queued-e2e-ok",
      surfaceIdentity: "telegram:interactive",
      chatKey,
      provider: "claude",
      reason: "CI pending",
      afterSeconds: 5,
    }, now);
    completeOriginRun(db, "run-queued-e2e-ok");

    const cliMock = vi.fn().mockImplementation(async (_cmd, _args, _cwd, opts) => {
      opts?.onEvent?.({
        type: "run.started",
        version: 1,
        id: "evt-start",
        runId: opts.eventContext.runId,
        timestamp: new Date().toISOString(),
        bot: "claude",
        chatId: chatKey,
        chatKey,
        command: "cursor",
        cwd: "/tmp",
        model: null,
      });
      opts?.onEvent?.({
        type: "run.completed",
        version: 1,
        id: "evt-done",
        runId: opts.eventContext.runId,
        timestamp: new Date().toISOString(),
        bot: "claude",
        chatId: chatKey,
        chatKey,
        text: "Continuation work completed",
        sessionId: "session-succ",
      });
      return { stdout: "Continuation work completed", stderr: "", exitCode: 0 };
    });

    const engine = new BridgeEngine({
      surfaceIdentity: "telegram:interactive",
      kind: "claude",
      botConfig: { command: "cursor", modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      pollIntervalMs: 1000,
      workingDir: process.cwd(),
    }, db, {
      getSurfaceCapabilities: () => ({ maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true, threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true, richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" }),
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
      getUpdates: vi.fn().mockResolvedValue({ result: [], ok: true }),
      sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
      setMyCommands: vi.fn().mockResolvedValue({ ok: true }),
      answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }),
      editMessageText: vi.fn().mockResolvedValue({ ok: true }),
      deleteMessage: vi.fn().mockResolvedValue({ ok: true }),
      sendPhoto: vi.fn().mockResolvedValue({ ok: true }),
      sendDocument: vi.fn().mockResolvedValue({ ok: true }),
    } as any, {
      runCli: cliMock,
      runCliAsync: cliMock,
      runProviderInvocation: async (_bot, _p, _c, _i, _o, opts) => {
        await cliMock("cursor", [], "/tmp", opts);
        return { text: "Continuation work completed", sessionId: "session-succ", stopReason: "end_turn" };
      },
    } as any);

    // Acquire lock on lane to force incoming turn to queue
    const handle = db.acquireLock("telegram:interactive", chatKey, "busy-owner");
    expect(handle).not.toBeNull();

    // Scan continuations: dispatch should return "queued"
    await scanRunContinuations(db, "telegram:interactive", async (c) => {
      const turn = buildTelegramRunContinuationTurn(c, "42");
      return engine.handleInteractiveTurn(turn);
    }, now + 5000);

    // Verify continuation is claimed and pending message has correlation key
    const continuations = listRunContinuations(db);
    expect(continuations[0].state).toBe("claimed");
    expect(db.hasPendingMessageForCorrelationKey("telegram:interactive", "run-continuation:v1:run-queued-e2e-ok")).toBe(true);

    // The active owner drains the queue using its owned handle
    const nextMsg = db.claimNextPendingMsg(handle!);
    expect(nextMsg).not.toBeNull();
    await (engine as any)._drainQueueAndUnlock(handle!, nextMsg);

    const settled = listRunContinuations(db);
    expect(settled[0].state).toBe("completed");
    expect(settled[0].successorRunId).toBeTruthy();
    db.close();
  });

  it("settles a queued continuation to failed when the queued turn later executes and fails", async () => {
    const { db } = setup();
    const now = Date.now() - 6000;
    const chatKey = "124";
    requestForActiveRun(db, {
      originRunId: "run-queued-e2e-fail",
      surfaceIdentity: "telegram:interactive",
      chatKey,
      provider: "claude",
      reason: "CI pending",
      afterSeconds: 5,
    }, now);
    completeOriginRun(db, "run-queued-e2e-fail");

    const cliMock = vi.fn().mockImplementation(async (_cmd, _args, _cwd, opts) => {
      opts?.onEvent?.({
        type: "run.started",
        version: 1,
        id: "evt-start",
        runId: opts.eventContext.runId,
        timestamp: new Date().toISOString(),
        bot: "claude",
        chatId: chatKey,
        chatKey,
        command: "cursor",
        cwd: "/tmp",
        model: null,
      });
      opts?.onEvent?.({
        type: "run.failed",
        version: 1,
        id: "evt-fail",
        runId: opts.eventContext.runId,
        timestamp: new Date().toISOString(),
        bot: "claude",
        chatId: chatKey,
        chatKey,
        error: "fatal provider crash",
      });
      throw new Error("fatal provider crash");
    });

    const engine = new BridgeEngine({
      surfaceIdentity: "telegram:interactive",
      kind: "claude",
      botConfig: { command: "cursor", modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      pollIntervalMs: 1000,
      workingDir: process.cwd(),
    }, db, {
      getSurfaceCapabilities: () => ({ maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true, threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true, richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" }),
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
      getUpdates: vi.fn().mockResolvedValue({ result: [], ok: true }),
      sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
      setMyCommands: vi.fn().mockResolvedValue({ ok: true }),
      answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }),
      editMessageText: vi.fn().mockResolvedValue({ ok: true }),
      deleteMessage: vi.fn().mockResolvedValue({ ok: true }),
      sendPhoto: vi.fn().mockResolvedValue({ ok: true }),
      sendDocument: vi.fn().mockResolvedValue({ ok: true }),
    } as any, {
      runCli: cliMock,
      runCliAsync: cliMock,
      runProviderInvocation: async (_bot, _p, _c, _i, _o, opts) => cliMock("cursor", [], "/tmp", opts),
    } as any);

    const handle = db.acquireLock("telegram:interactive", chatKey, "busy-owner");
    await scanRunContinuations(db, "telegram:interactive", async (c) => {
      const turn = buildTelegramRunContinuationTurn(c, "42");
      return engine.handleInteractiveTurn(turn);
    }, now + 5000);

    const nextMsg = db.claimNextPendingMsg(handle!);
    expect(nextMsg).not.toBeNull();
    await (engine as any)._drainQueueAndUnlock(handle!, nextMsg);

    const settled = listRunContinuations(db);
    expect(settled[0].state).toBe("failed");
    db.close();
  });

  it("settles a queued continuation to cancelled when /stop arrives while queued", async () => {
    const { db } = setup();
    const now = Date.now() - 6000;
    const chatKey = "125";
    requestForActiveRun(db, {
      originRunId: "run-queued-e2e-stop",
      surfaceIdentity: "telegram:interactive",
      chatKey,
      provider: "claude",
      reason: "CI pending",
      afterSeconds: 5,
    }, now);
    completeOriginRun(db, "run-queued-e2e-stop");

    const engine = new BridgeEngine({
      surfaceIdentity: "telegram:interactive",
      kind: "claude",
      botConfig: { command: "cursor", modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      pollIntervalMs: 1000,
      workingDir: process.cwd(),
    }, db, {
      getSurfaceCapabilities: () => ({ maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true, threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true, richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" }),
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
      getUpdates: vi.fn().mockResolvedValue({ result: [], ok: true }),
      sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
      setMyCommands: vi.fn().mockResolvedValue({ ok: true }),
      answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }),
      editMessageText: vi.fn().mockResolvedValue({ ok: true }),
      deleteMessage: vi.fn().mockResolvedValue({ ok: true }),
      sendPhoto: vi.fn().mockResolvedValue({ ok: true }),
      sendDocument: vi.fn().mockResolvedValue({ ok: true }),
    } as any, {
      runCli: vi.fn(),
      runCliAsync: vi.fn(),
      runProviderInvocation: vi.fn(),
    } as any);

    const handle = db.acquireLock("telegram:interactive", chatKey, "busy-owner");
    await scanRunContinuations(db, "telegram:interactive", async (c) => {
      const turn = buildTelegramRunContinuationTurn(c, "42");
      return engine.handleInteractiveTurn(turn);
    }, now + 5000);

    expect(db.hasPendingMessageForCorrelationKey("telegram:interactive", "run-continuation:v1:run-queued-e2e-stop")).toBe(true);
    expect(listRunContinuations(db)[0].state).toBe("claimed");

    // Send /stop
    const stopOutcome = await engine.handleInteractiveTurn({
      surfaceIdentity: "telegram:interactive",
      chatKey,
      actorId: "42",
      messageId: "stop-msg",
      text: "/stop",
      delivery: { chatId: 125, chatType: "private" },
    });
    expect(stopOutcome).toBe("fenced");

    // Continuation should be cancelled and pending messages discarded
    expect(listRunContinuations(db)[0].state).toBe("cancelled");
    expect(db.hasPendingMessageForCorrelationKey("telegram:interactive", "run-continuation:v1:run-queued-e2e-stop")).toBe(false);
    db.unlock(handle!);
    db.close();
  });

  it("reconcileRunContinuations reconciles restart state without leaving permanent orphans or replaying completed work", () => {
    const { db } = setup();

    // 1. Claimed continuation with pending message in queue remains claimed
    const c1 = requestForActiveRun(db, {
      originRunId: "run-rec-1",
      surfaceIdentity: "telegram:interactive",
      chatKey: "126",
      provider: "claude",
      reason: "wait",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-rec-1");
    claimDueRunContinuation(db, "run-rec-1", 6_000);
    db.enqueueMsg("telegram:interactive", "126", {
      prompt: "continuation turn",
      chatId: "rec-1",
      chatType: "private",
      scheduledOccurrenceKey: "run-continuation:v1:run-rec-1",
    });

    // 2. Claimed continuation with completed successor run settles completed
    const c2 = requestForActiveRun(db, {
      originRunId: "run-rec-2",
      surfaceIdentity: "telegram:interactive",
      chatKey: "127",
      provider: "claude",
      reason: "wait",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-rec-2");
    const claimed2 = claimDueRunContinuation(db, "run-rec-2", 6_000)!;
    db.insertRun("successor-run-2", { surfaceIdentity: "telegram:interactive", chatKey: "127" }, "claude");
    db.updateRunCompleted("successor-run-2", "success", "session-2");
    expect(linkRunContinuationRun(db, "run-rec-2", "successor-run-2", claimed2.claimToken)).toBe(true);

    // 3. A live claim without a successor remains owned until lease expiry
    const c3 = requestForActiveRun(db, {
      originRunId: "run-rec-3",
      surfaceIdentity: "telegram:interactive",
      chatKey: "128",
      provider: "claude",
      reason: "wait",
      afterSeconds: 5,
    }, 1_000);
    completeOriginRun(db, "run-rec-3");
    claimDueRunContinuation(db, "run-rec-3", 6_000);

    // Run reconciliation
    reconcileRunContinuations(db, "telegram:interactive", 7_000);

    const conts = Object.fromEntries(listRunContinuations(db).map((c) => [c.id, c.state]));
    expect(conts["run-rec-1"]).toBe("claimed");
    expect(conts["run-rec-2"]).toBe("completed");
    expect(conts["run-rec-3"]).toBe("claimed");
    reconcileRunContinuations(db, "telegram:interactive", 100_000);
    expect(listRunContinuations(db).find(c => c.id === "run-rec-3")?.state).toBe("pending");
    db.close();
  });
});

describe("explicit one-shot future wake", () => {
  const DAY = 24 * 60 * 60 * 1_000;
  const base = {
    originRunId: "run-at",
    surfaceIdentity: "telegram:interactive",
    chatKey: "123",
    provider: "codex" as const,
    reason: "recheck release qualification",
  };

  it("keeps a wake beyond two hours pending until due, then dispatches exactly once", async () => {
    const { db } = setup();
    const dueAtMs = 1_000 + DAY;
    const wake = requestForActiveRun(db, { ...base, dueAtMs }, 1_000);
    expect(wake.dueAt).toBe(new Date(dueAtMs).toISOString());
    expect(Date.parse(wake.expiresAt)).toBeGreaterThan(dueAtMs);
    completeOriginRun(db, "run-at");
    const dispatch = vi.fn(async (wake: RunContinuation) => { admitSuccessor(db, wake); });
    await scanRunContinuations(db, "telegram:interactive", dispatch, 1_000 + 3 * 60 * 60 * 1_000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0].state).toBe("pending");
    await scanRunContinuations(db, "telegram:interactive", dispatch, dueAtMs);
    await scanRunContinuations(db, "telegram:interactive", dispatch, dueAtMs + 1_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(db)[0].state).toBe("completed");
    db.close();
  });

  it("survives a restart before the due instant and still fires once afterwards", async () => {
    const { db, path } = setup();
    const dueAtMs = 1_000 + 2 * DAY;
    requestForActiveRun(db, { ...base, dueAtMs }, 1_000);
    completeOriginRun(db, "run-at");
    db.close();
    const reopened = openDb(path, { serviceId: "run-continuation-test-reopen", runId: "test-process-2" });
    const dispatch = vi.fn(async () => undefined);
    await scanRunContinuations(reopened, "telegram:interactive", dispatch, dueAtMs - 1);
    expect(dispatch).not.toHaveBeenCalled();
    await scanRunContinuations(reopened, "telegram:interactive", dispatch, dueAtMs + 60_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    reopened.close();
  });

  it("expires a wake that stays undelivered for the admission grace after it was due", async () => {
    const { db } = setup();
    const dueAtMs = 1_000 + DAY;
    requestForActiveRun(db, { ...base, dueAtMs }, 1_000);
    const dispatch = vi.fn(async () => undefined);
    await scanRunContinuations(db, "telegram:interactive", dispatch, dueAtMs + 2 * 60 * 60 * 1_000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(listRunContinuations(db)[0].state).toBe("expired");
    db.close();
  });

  it("bounds the wake to between five seconds and seven days from the request", () => {
    const { db } = setup();
    const now = 1_000_000;
    expect(() => requestRunContinuation(db, { ...base, dueAtMs: now + 4_000 }, now)).toThrow(/between/);
    expect(() => requestRunContinuation(db, { ...base, dueAtMs: now - 60_000 }, now)).toThrow(/between/);
    expect(() => requestRunContinuation(db, { ...base, dueAtMs: now + 7 * DAY + 1_000 }, now)).toThrow(/between/);
    expect(() => requestRunContinuation(db, { ...base, dueAtMs: now + 5_000.5 }, now)).toThrow(/between/);
    expect(() => requestRunContinuation(db, { ...base, dueAtMs: now + 60_000, afterSeconds: 60 }, now)).toThrow(/either/);
    expect(() => requestRunContinuation(db, { ...base }, now)).toThrow(/either/);
    db.close();
  });

  it("leaves ordinary short continuations and their two-hour expiry unchanged", () => {
    const { db } = setup();
    const wake = requestForActiveRun(db, { ...base, afterSeconds: 60 }, 1_000);
    expect(wake.dueAt).toBe(new Date(61_000).toISOString());
    expect(wake.expiresAt).toBe(new Date(1_000 + 2 * 60 * 60 * 1_000).toISOString());
    db.close();
  });
});
