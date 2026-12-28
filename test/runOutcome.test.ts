import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { missingOutcomeRetries, readRunOutcome, requestAgentBridgeOutcome, requestAgentBridgeWait, clearRunOutcomeForProviderRetry } from "../src/runOutcome.js";
import { bindOrdinaryContinuationQueue, claimDueRunContinuation, linkRunContinuationRun, listRunContinuations, ordinaryContinuationAdmission, requestRunContinuation, RUN_CONTINUATION_PREFIX } from "../src/runContinuation.js";
import { persistProviderSession } from "../src/providers/sessionRuntime.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { observeNativeCollaboration, bindNativeCollaborationRun } from "../src/workstreamCollaboration.js";

const dirs: string[] = [];
const scope = { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "run-outcome-test-")); dirs.push(dir);
  const path = join(dir, "bridge.sqlite");
  const db = openDb(path, { serviceId: "outcome-test", runId: "process" });
  db.insertRun("run-1", scope, "codex");
  const lock = db.acquireLock(scope.surfaceIdentity, scope.chatKey);
  if (!lock) throw new Error("missing fixture lane lock");
  const env = {
    AGENT_BRIDGE_LOCK_SERVICE_ID: lock.serviceId,
    AGENT_BRIDGE_LOCK_RUN_ID: lock.runId,
    AGENT_BRIDGE_LOCK_ACQUISITION_ID: lock.acquisitionId,
    AGENT_BRIDGE_CONTEXT_DB: path,
    AGENT_BRIDGE_RUN_ID: "run-1",
    AGENT_BRIDGE_SURFACE_IDENTITY: scope.surfaceIdentity,
    AGENT_BRIDGE_CHAT_KEY: scope.chatKey,
    AGENT_BRIDGE_PROVIDER: "codex",
    AGENT_BRIDGE_DELIVERY_CHAT_ID: "chat-1",
    AGENT_BRIDGE_DELIVERY_CHAT_TYPE: "private",
  };
  return { db, env, path };
}

afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("Run-scoped provider outcomes", () => {
  it("defaults to one missing-outcome retry, optionally disabled", () => {
    expect(missingOutcomeRetries({})).toBe(1);
    expect(missingOutcomeRetries({ AGENT_BRIDGE_MISSING_OUTCOME_RETRIES: "0" })).toBe(0);
    expect(() => missingOutcomeRetries({ AGENT_BRIDGE_MISSING_OUTCOME_RETRIES: "2" })).toThrow();
  });

  it("records completion durably in the owning Run rather than interpreting final text", () => {
    const { db, env, path } = setup();
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(requestAgentBridgeOutcome(["complete", "--evidence", "verified tests"], env)).toMatch(/complete/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "complete", detail: "verified tests" });
    db.close();
    const reopened = openDb(path, { serviceId: "outcome-test-restart", runId: "process-restart" });
    expect(readRunOutcome(reopened, "run-1")).toEqual({ status: "complete", detail: "verified tests" });
    reopened.close();
  });

  it("waits for a short competing writer and records a single outcome and matching wake", async () => {
    const { db, env, path } = setup();
    // Use another process to release the WAL write lock while the real helper
    // is synchronously waiting in better-sqlite3.
    const writer = spawn(process.execPath, ["-e", `
      const Database = require("better-sqlite3");
      const db = new Database(process.argv[1], { fileMustExist: true });
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("locked");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 2000);
    `, path], { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"] });
    const finished = once(writer, "exit");
    try {
      const [locked] = await once(writer.stdout!, "data");
      expect(String(locked)).toBe("locked");
      const args = ["continue", "--after-seconds", "60", "--reason", "waiting for result"];
      expect(requestAgentBridgeOutcome(args, env)).toMatch(/Continuation scheduled/);
      expect(await finished).toEqual([0, null]);
      expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "waiting for result" });
      const wakes = listRunContinuations(db);
      expect(wakes).toHaveLength(1);
      expect(requestAgentBridgeOutcome(args, env)).toMatch(/already scheduled/);
      expect(listRunContinuations(db)).toEqual(wakes);
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill();
      await finished;
      db.close();
    }
  }, 15_000);

  it("fails a persistently busy outcome helper with retry guidance and no partial disposition", () => {
    const { db, env } = setup();
    const args = ["continue", "--after-seconds", "60", "--reason", "waiting for result"];
    db.raw.exec("BEGIN IMMEDIATE");
    try {
      const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/agent-bridge-outcome.ts", ...args], {
        cwd: process.cwd(), env: { ...process.env, ...env }, encoding: "utf8", timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/SQLITE_BUSY.*retry the helper/i);
      expect(readRunOutcome(db, "run-1")).toBeNull();
      expect(listRunContinuations(db)).toEqual([]);
    } finally {
      db.raw.exec("ROLLBACK");
      db.close();
    }
  }, 20_000);

  it("persists an unfinished disposition and schedules an existing bounded wake atomically", () => {
    const { db, env } = setup();
    expect(requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "CI pending; re-check"], env))
      .toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "CI pending; re-check" });
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({
      originRunId: "run-1", provider: "codex", reason: "CI pending; re-check", state: "pending",
    })]);
    db.close();
  });

  it("schedules an explicit offset-aware future wake beyond thirty minutes", () => {
    const { db, env } = setup();
    const at = new Date(Date.now() + 26 * 60 * 60 * 1000);
    const iso = at.toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(requestAgentBridgeOutcome(["continue", "--at", iso, "--reason", "recheck qualification"], env))
      .toMatch(/Continuation scheduled for /);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "recheck qualification" });
    const [wake] = listRunContinuations(db);
    expect(wake.dueAt).toBe(at.toISOString().replace(/\.\d{3}Z$/, ".000Z"));
    expect(Date.parse(wake.expiresAt)).toBeGreaterThan(Date.parse(wake.dueAt));
    db.close();
  });

  it("accepts a numeric UTC offset and normalises it to the same instant", () => {
    const { db, env } = setup();
    const at = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const local = new Date(at.getTime() + 2 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "+02:00");
    requestAgentBridgeOutcome(["continue", "--at", local, "--reason", "offset wake"], env);
    expect(Date.parse(listRunContinuations(db)[0].dueAt)).toBe(Math.floor(at.getTime() / 1000) * 1000);
    db.close();
  });

  it.each([
    ["no offset", () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)],
    ["date only", () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)],
    ["impossible calendar day", () => "2099-02-30T00:00:00Z"],
    ["past instant", () => new Date(Date.now() - 3_600_000).toISOString()],
    ["beyond seven days", () => new Date(Date.now() + 8 * 86_400_000).toISOString()],
    ["free text", () => "tomorrow morning"],
  ])("rejects %s before recording any outcome so the Run can still report a valid disposition", (_label, value) => {
    const { db, env } = setup();
    expect(() => requestAgentBridgeOutcome(["continue", "--at", value(), "--reason", "bad"], env)).toThrow();
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(listRunContinuations(db)).toEqual([]);
    expect(requestAgentBridgeOutcome(["complete", "--evidence", "finished anyway"], env)).toMatch(/complete/);
    db.close();
  });

  it("rejects conflicting or misplaced wake flags", () => {
    const { db, env } = setup();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    expect(() => requestAgentBridgeOutcome(["continue", "--at", future, "--after-seconds", "60", "--reason", "x"], env)).toThrow(/either/);
    expect(() => requestAgentBridgeOutcome(["continue", "--reason", "x"], env)).toThrow(/either/);
    expect(() => requestAgentBridgeOutcome(["blocked", "--at", future, "--reason", "x"], env)).toThrow(/only valid for continue/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });

  it("does not push the wake later when the identical future call is repeated", () => {
    const { db, env } = setup();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    requestAgentBridgeOutcome(["continue", "--at", future, "--reason", "same"], env);
    const first = listRunContinuations(db)[0];
    expect(requestAgentBridgeOutcome(["continue", "--at", future, "--reason", "same"], env)).toMatch(/already scheduled/);
    expect(listRunContinuations(db)).toEqual([first]);
    db.close();
  });

  it("keeps the legacy wait helper usable without lane credentials", () => {
    const { db, env } = setup();
    const {
      AGENT_BRIDGE_LOCK_SERVICE_ID: _service,
      AGENT_BRIDGE_LOCK_RUN_ID: _lockRun,
      AGENT_BRIDGE_LOCK_ACQUISITION_ID: _acquisition,
      ...legacyEnv
    } = env;
    expect(requestAgentBridgeWait(["--after-seconds", "60", "--reason", "legacy wake"], legacyEnv))
      .toMatch(/Continuation scheduled/);
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({ reason: "legacy wake" })]);
    // The legacy helper did not require the newer explicit disposition.
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });

  it("keeps a legacy wait caller on its original path when it inherits only a partial lane environment", () => {
    const { db, env } = setup();
    const { AGENT_BRIDGE_LOCK_RUN_ID: _lockRun, AGENT_BRIDGE_LOCK_ACQUISITION_ID: _acquisition, ...legacyEnv } = env;
    expect(requestAgentBridgeWait(["--after-seconds", "60", "--reason", "legacy partial environment"], legacyEnv))
      .toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({ reason: "legacy partial environment" })]);
    db.close();
  });

  it("uses the same outcome path for a wait call made by a new ordinary Run", () => {
    const { db, env } = setup();
    requestAgentBridgeWait(["--after-seconds", "60", "--reason", "CI pending"], env);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "CI pending" });
    expect(listRunContinuations(db)).toHaveLength(1);
    db.close();
  });

  it("does not postpone an existing wake when a matching continue command is retried", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "CI pending"], env);
    const first = listRunContinuations(db)[0];
    expect(first).toBeDefined();
    expect(requestAgentBridgeOutcome([
      "continue", "--after-seconds", "300", "--reason", "CI pending",
    ], env)).toMatch(/already scheduled/);
    const after = listRunContinuations(db)[0];
    expect(after).toEqual(first);
    db.close();
  });

  it("reports an explicit blocker without scheduling another Run", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["blocked", "--reason", "Owner approval is required"], env);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "blocked", detail: "Owner approval is required" });
    expect(listRunContinuations(db)).toHaveLength(0);
    db.close();
  });

  it("rejects conflicting outcomes and foreign Run identities without altering the first", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["complete", "--evidence", "verified"], env);
    expect(() => requestAgentBridgeOutcome(["blocked", "--reason", "approval"], env)).toThrow(/already recorded/);
    expect(() => requestAgentBridgeOutcome(["complete", "--evidence", "verified"], {
      ...env, AGENT_BRIDGE_CHAT_KEY: "other-chat",
    })).toThrow(/identity/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "complete", detail: "verified" });
    db.close();
  });

  it("refuses terminal or cancelled Runs and never schedules a wake for them", () => {
    const { db, env } = setup();
    expect(db.updateRunCancelled("run-1", "operator")).toBe(true);
    expect(() => requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "retry"], env))
      .toThrow(/not active/);
    expect(listRunContinuations(db)).toHaveLength(0);
    db.close();
  });

  it("clears a failed provider attempt outcome under the owning lane fence before retry", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["complete", "--evidence", "first attempt claim"], env);
    expect(readRunOutcome(db, "run-1")?.status).toBe("complete");
    const handle = {
      serviceId: env.AGENT_BRIDGE_LOCK_SERVICE_ID,
      runId: env.AGENT_BRIDGE_LOCK_RUN_ID,
      acquisitionId: env.AGENT_BRIDGE_LOCK_ACQUISITION_ID,
      surface: scope.surfaceIdentity,
      chatKey: scope.chatKey,
    };
    // Caller holds the real lane lock; this helper is not advertised as a shell command.
    db.runWithLockFence(handle as Parameters<typeof db.runWithLockFence>[0], () =>
      clearRunOutcomeForProviderRetry(db, "run-1"));
    expect(readRunOutcome(db, "run-1")).toBeNull();
    requestAgentBridgeOutcome(["blocked", "--reason", "Owner approval"], env);
    expect(readRunOutcome(db, "run-1")?.status).toBe("blocked");
    db.close();
  });

  it("rejects a stale execution acquisition even if the Run row remains running", () => {
    const { db, env } = setup();
    expect(() => requestAgentBridgeOutcome(["complete", "--evidence", "verified"], {
      ...env, AGENT_BRIDGE_LOCK_ACQUISITION_ID: "stale",
    })).toThrow(/ownership/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });

  it("preserves the unscoped legacy wait command outside an outcome-enabled lane", () => {
    const { db, env } = setup();
    const legacyEnv = { ...process.env, ...env };
    delete legacyEnv.AGENT_BRIDGE_LOCK_SERVICE_ID;
    delete legacyEnv.AGENT_BRIDGE_LOCK_RUN_ID;
    delete legacyEnv.AGENT_BRIDGE_LOCK_ACQUISITION_ID;
    const output = execFileSync(join(process.cwd(), "bin", "agent-bridge-wait"), [
      "--after-seconds", "60", "--reason", "previously supported legacy caller",
    ], { env: legacyEnv, encoding: "utf8" });
    expect(output).toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(listRunContinuations(db)).toHaveLength(1);
    db.close();
  });

  it("makes a legacy wait call count as continue on an outcome-enabled Run", () => {
    const { db, env } = setup();
    const output = execFileSync(join(process.cwd(), "bin", "agent-bridge-wait"), [
      "--after-seconds", "60", "--reason", "CI pending",
    ], { env: { ...process.env, ...env }, encoding: "utf8" });
    expect(output).toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "CI pending" });
    db.close();
  });

  it("fails atomically if continuation delay is invalid", () => {
    const { db, env } = setup();
    expect(() => requestAgentBridgeOutcome(["continue", "--after-seconds", "0", "--reason", "retry"], env)).toThrow();
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });
});


describe("agent cancellation of a prior ordinary continuation", () => {
  function fixture(outward = false, nativeChatKey = "42") {
    const dir = mkdtempSync(join(tmpdir(), "continuation-control-")); dirs.push(dir);
    const path = join(dir, "bridge.sqlite");
    const db = openDb(path, { serviceId: "control-test", runId: "process", ...(outward ? { databaseRole: "interactive" as const } : {}) });
    const scope = outward ? { surfaceIdentity: "acp:outward", chatKey: "acp:owner" } : { surfaceIdentity: "telegram:interactive", chatKey: nativeChatKey };
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "42,7");
    vi.stubEnv("BRIDGE_TELEGRAM_ACTOR_FILES", undefined);
    vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", undefined);
    vi.stubEnv("AGENT_BRIDGE_INSTALLATION_ID", undefined);
    const chatType = nativeChatKey.startsWith("-") ? "supergroup" : "private";
    function bindActor(runId: string, actorId: string) {
      observeNativeCollaboration(db, { ...scope, actorId, messageId: runId, text: "test", delivery: { chatId: nativeChatKey, chatType }, attachments: [] }, dir);
      bindNativeCollaborationRun(db, scope.surfaceIdentity, scope.chatKey, runId, dir, actorId, nativeChatKey, chatType);
    }
    if (outward) new OutwardAcpSessionRepository(db.raw).create({ sessionId: "owner-ws", conversationId: scope.chatKey, cwd: dir });
    function wake(id: string, options: { due?: boolean; expired?: boolean; chatKey?: string; capacity?: boolean; actorId?: string } = {}) {
      const identity = { ...scope, ...(options.chatKey ? { chatKey: options.chatKey } : {}) };
      db.insertRun(id, identity, "codex");
      if (options.actorId) bindActor(id, options.actorId);
      if (options.capacity) db.updateRunFailed(id, "MODEL_CAPACITY_EXHAUSTED");
      const result = requestRunContinuation(db, { ...identity, originRunId: id, provider: "codex", reason: id,
        afterSeconds: 5, ...(options.capacity ? { capacityWait: true as const } : {}),
        ...(outward ? { outwardSessionId: "owner-ws" } : { delivery: { chatId: identity.chatKey, chatType } }),
      }, options.expired ? Date.now() - 3 * 60 * 60 * 1000 : options.due ? Date.now() - 10_000 : Date.now());
      if (!options.capacity) {
        persistProviderSession(db, identity, "codex", "native-same", id);
        db.updateRunCompleted(id, "done", "native-same");
      }
      return result;
    }
    function manager(actorId?: string) {
      const lock = db.acquireLock(scope.surfaceIdentity, scope.chatKey)!;
      db.insertRun("manager", scope, "codex", lock);
      if (actorId) bindActor("manager", actorId);
      return { lock, env: { AGENT_BRIDGE_CONTEXT_DB: path, AGENT_BRIDGE_RUN_ID: "manager", AGENT_BRIDGE_PROVIDER: "codex",
        AGENT_BRIDGE_SURFACE_IDENTITY: scope.surfaceIdentity, AGENT_BRIDGE_CHAT_KEY: scope.chatKey,
        AGENT_BRIDGE_LOCK_SERVICE_ID: lock.serviceId, AGENT_BRIDGE_LOCK_RUN_ID: lock.runId, AGENT_BRIDGE_LOCK_ACQUISITION_ID: lock.acquisitionId,
        ...(outward ? { AGENT_BRIDGE_OUTWARD_SESSION_ID: "owner-ws" } : { AGENT_BRIDGE_DELIVERY_CHAT_ID: nativeChatKey, AGENT_BRIDGE_DELIVERY_CHAT_TYPE: chatType }) } };
    }
    return { db, scope, wake, manager };
  }

  it("lists and cancels only the exact prior wake; retains other work and the current Run's outcome", () => {
    const { db, wake, manager } = fixture(true);
    try {
      wake("first"); wake("second"); wake("foreign", { chatKey: "acp:other" });
      const { env } = manager();
      expect(() => requestAgentBridgeOutcome(["list-continuations"], { ...env, AGENT_BRIDGE_OUTWARD_SESSION_ID: "wrong-ws" })).toThrow();
      const list = JSON.parse(requestAgentBridgeOutcome(["list-continuations"], env));
      expect(list.map((item: { id: string }) => item.id)).toEqual(["first", "second"]);
      expect(requestAgentBridgeOutcome(["cancel-continuation", "first", "--reason", "owner cancelled"], env)).toMatch(/cancelled/i);
      const cancelled = listRunContinuations(db).find(item => item.id === "first");
      expect(requestAgentBridgeOutcome(["cancel-continuation", "first", "--reason", "retry"], env)).toMatch(/already cancelled/i);
      expect(listRunContinuations(db).find(item => item.id === "first")).toEqual(cancelled);
      expect(listRunContinuations(db).map(item => [item.id, item.state])).toEqual([["first", "cancelled"], ["foreign", "pending"], ["second", "pending"]]);
      expect(claimDueRunContinuation(db, "first", Date.now() + 10000)).toBeNull();
      expect(readRunOutcome(db, "manager")).toBeNull();
      expect(requestAgentBridgeOutcome(["complete", "--evidence", "cancelled requested wake"], env)).toMatch(/complete/i);
    } finally { db.close(); }
  });

  it("fences the exact queued claim before provider admission without deleting unrelated queued work", () => {
    const { db, scope, wake, manager } = fixture();
    try {
      wake("queued", { due: true });
      const claimed = claimDueRunContinuation(db, "queued")!;
      expect(claimed.state).toBe("claimed");
      const queueId = db.enqueueMsg(scope.surfaceIdentity, scope.chatKey, { prompt: "wake", chatId: 42, chatType: "private", scheduledOccurrenceKey: RUN_CONTINUATION_PREFIX + claimed.id });
      expect(bindOrdinaryContinuationQueue(db, scope, claimed.id, claimed.claimToken, queueId)).toBe(true);
      const otherId = db.enqueueMsg(scope.surfaceIdentity, scope.chatKey, { prompt: "unrelated", chatId: 42, chatType: "private" });
      const { env } = manager();
      expect(ordinaryContinuationAdmission(db, scope, claimed.id, claimed.claimToken, queueId)).not.toBeNull();
      requestAgentBridgeOutcome(["cancel-continuation", claimed.id, "--reason", "owner cancelled"], env);
      expect(ordinaryContinuationAdmission(db, scope, claimed.id, claimed.claimToken, queueId)).toBeNull();
      expect(db.hasAnyPendingMessageId(scope.surfaceIdentity, scope.chatKey, [otherId])).toBe(true);
      expect(db.getRun("manager").status).toBe("running");
    } finally { db.close(); }
  });

  it("preserves native group actor authority and refuses an unknown legacy actor", () => {
    const { db, wake, manager } = fixture(false, "-100");
    try {
      wake("mine", { actorId: "42" }); wake("another-actor", { actorId: "7" }); wake("unknown-actor");
      const { env } = manager("42");
      expect(JSON.parse(requestAgentBridgeOutcome(["list-continuations"], env)).map((item: { id: string }) => item.id)).toEqual(["mine"]);
      for (const id of ["another-actor", "unknown-actor"]) {
        expect(() => requestAgentBridgeOutcome(["cancel-continuation", id, "--reason", "owner cancelled"], env)).toThrow();
      }
      vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "7");
      expect(() => requestAgentBridgeOutcome(["list-continuations"], env)).toThrow(/authority unavailable/);
      expect(() => requestAgentBridgeOutcome(["cancel-continuation", "mine", "--reason", "owner cancelled"], env)).toThrow();
      vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "42,7");
      expect(requestAgentBridgeOutcome(["cancel-continuation", "mine", "--reason", "owner cancelled"], env)).toMatch(/cancelled/i);
      expect(listRunContinuations(db).filter(item => item.id !== "mine").every(item => item.state === "pending")).toBe(true);
    } finally { db.close(); }
  });

  it("refuses a foreign, capacity, already-admitted, current or stale-authority wake", () => {
    const { db, scope, wake, manager } = fixture();
    try {
      wake("foreign", { chatKey: "99" }); wake("capacity", { capacity: true }); wake("admitted", { due: true }); wake("other"); wake("expired", { expired: true });
      const recovery = wake("rollout-recovery");
      db.setSetting(RUN_CONTINUATION_PREFIX + recovery.id, JSON.stringify({ ...recovery, rolloutProvenance: {
        reconciledAt: new Date().toISOString(), reason: "interrupted_by_controlled_rollout", reconciliationAuditId: "fixture-audit",
        originRunId: recovery.originRunId, surfaceIdentity: recovery.surfaceIdentity, chatKey: recovery.chatKey, provider: recovery.provider,
      }}));
      // An already admitted continuation has a durable successor, even if it has since settled.
      const admitted = claimDueRunContinuation(db, "admitted")!;
      db.insertRun("successor", scope, "codex");
      expect(linkRunContinuationRun(db, admitted.id, "successor", admitted.claimToken)).toBe(true);
      db.updateRunCompleted("successor", "done", "native-same");
      const { env } = manager();
      const cancel = (id: string, supplied = env) => requestAgentBridgeOutcome(["cancel-continuation", id, "--reason", "owner cancelled"], supplied);
      for (const id of ["foreign", "capacity", "admitted", "expired", "rollout-recovery"]) expect(() => cancel(id)).toThrow();
      expect(() => cancel("other", { ...env, AGENT_BRIDGE_LOCK_ACQUISITION_ID: "stale" })).toThrow();
      db.setSetting("outward-cancel:manager", "cancelled");
      expect(() => cancel("other")).toThrow();
      db.setSetting("outward-cancel:manager", null);
      requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "current run's wait"], env);
      expect(() => cancel("manager")).toThrow();
      expect(listRunContinuations(db).map(item => item.state)).not.toContain("cancelled");
      expect(readRunOutcome(db, "manager")).toMatchObject({ status: "continue" });
    } finally { db.close(); }
  });
});
