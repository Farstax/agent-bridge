import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { armInterruptedRuns, MAX_CONSECUTIVE_OWNER_LOST_RESUMES } from "../src/interruptedRuns.js";
import {
  outwardSelectionRevisionKey, acceptedRecoveryTurn, claimDueRunContinuation, listRunContinuations, OUTWARD_RUN_ACCEPTED_TURN_PREFIX,
  reconcileRunContinuations, rolloutRecoveryProviderAuthority, RUN_CONTINUATION_PREFIX,
} from "../src/runContinuation.js";

import { nativeConversationId } from "../src/conversationIdentity.js";
import { encodeScheduledOccurrenceEvidence, SCHEDULED_OCCURRENCE_PREFIX } from "../src/scheduledRunCorrelation.js";
import { releaseIdleUpgrade, tryAdmitIdleUpgrade } from "../src/idleUpgradeAdmission.js";
import { BridgeEngine } from "../src/engine.js";
import { shutdownCliProcessesAndWait } from "../src/cliSupervisor.js";
import { BridgeOutwardAcpPromptExecutor } from "../src/acpServer/execution.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { SAFE_SURFACE_CAPABILITIES } from "../src/platform.js";
import { buildRunContinuationInstruction, buildTelegramRunContinuationTurn, requestRunContinuation, scanRunContinuations } from "../src/runContinuation.js";
import { getBundledRolloutDb } from "./support/rolloutDbBundled.js";

const paths: string[] = [];
function setup() {
  const path = join(tmpdir(), `interrupted-runs-${process.pid}-${Math.random()}.sqlite`);
  paths.push(path);
  return openDb(path, { serviceId: "interrupted-runs-test", runId: "test-process", databaseRole: "interactive" });
}
type Db = ReturnType<typeof setup>;
afterEach(() => { for (const path of paths.splice(0)) for (const end of ["", "-wal", "-shm"]) rmSync(path + end, { force: true }); });

const chat = "conversation-1";
const desk = { surfaceIdentity: "acp:outward", chatKey: chat };
function deskRun(db: Db, runId: string): number {
  db.raw.prepare("INSERT INTO outward_acp_sessions (session_id, conversation_id, cwd) VALUES ('session-1', ?, ?)").run(chat, process.cwd());
  db.insertRun(runId, desk, "codex");
  const turn = db.addConvTurn(chat, "user", "Finish the change", "codex", { surfaceIdentity: "acp:outward" });
  db.setSetting(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + runId, String(turn));
  return turn;
}
/** `child` is running, started by a continuation of the finished `parent`. */
function continued(db: Db, parent: string, child: string, depth: number): void {
  db.updateRunCompleted(parent, "Waiting", null);
  db.insertRun(child, desk, "codex");
  db.setSetting(RUN_CONTINUATION_PREFIX + parent, JSON.stringify({
    version: 1, id: parent, originRunId: parent, ...desk, provider: "codex", reason: "Check again",
    requestedAt: new Date().toISOString(), dueAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    state: "claimed", claimToken: "t", outwardSessionId: "session-1", successorRunId: child, depth,
  }));
}
const settle = (db: Db) => db.reconcileControlledRollout({ reason: "interrupted_by_controlled_rollout", isProcessAlive: () => false });
const claim = (db: Db, id: string) => claimDueRunContinuation(db, id, Date.now() + 15_000, { isProcessAlive: () => false });

describe("armInterruptedRuns", () => {
  it("does not arm a recovery under a malformed selection generation", () => {
    const db = setup();
    try {
      deskRun(db, "run-1");
      db.setSetting(outwardSelectionRevisionKey(chat), "invalid");
      expect(() => db.runInTransaction(() => armInterruptedRuns(db.raw))).toThrow("invalid outward selection revision");
      expect(listRunContinuations(db)).toEqual([]);
      expect(db.getRun("run-1").status).toBe("running");
    } finally { db.close(); }
  });

  it("resumes a Run that a chain of continuations started, once, against the original message", () => {
    const db = setup();
    const turn = deskRun(db, "run-1");
    continued(db, "run-1", "run-2", 1);
    continued(db, "run-2", "run-3", 2);
    expect(armInterruptedRuns(db.raw)).toEqual(["run-3"]);
    expect(armInterruptedRuns(db.raw)).toEqual([]);
    settle(db);
    reconcileRunContinuations(db, "acp:outward");
    const claimed = claim(db, "run-3");
    expect(claimed).toMatchObject({ state: "claimed", depth: 2, recoveryOriginalTurnId: turn });
    expect(acceptedRecoveryTurn(db, claimed!)).toMatchObject({ id: turn });
    expect(rolloutRecoveryProviderAuthority(db, claimed!)).toEqual({ rolloutRecovery: true });
    expect(claim(db, "run-3")).toBeNull();
    expect(listRunContinuations(db).filter((wake) => wake.state === "pending")).toEqual([]);
    db.close();
  });

  it.each([
    ["telegram:interactive", "-100123:7", { chatId: "-100123", chatType: "supergroup", threadId: "7" }],
    ["discord:interactive", "998877", { chatId: "998877", chatType: "private" }],
    ["slack:interactive", "C1:17.5", { chatId: "C1", chatType: "channel", threadId: "17.5" }],
  ])("resumes a %s Run to the chat and sender it came from", (surfaceIdentity, chatKey, delivery) => {
    const db = setup();
    db.insertRun("run-1", { surfaceIdentity, chatKey }, "claude");
    db.setSetting("collaboration-run:" + nativeConversationId(surfaceIdentity, chatKey),
      JSON.stringify({ runId: "run-1", actorId: "42", workspace: "/apps/x", delivery }));
    expect(armInterruptedRuns(db.raw)).toEqual(["run-1"]);
    settle(db);
    expect(claim(db, "run-1")).toMatchObject({ state: "claimed", delivery, nativeActor: { actorId: "42" } });
    db.close();
  });

  it.each(["done", "cancelled", "failed"] as const)("drops the resume of a messaging Run that ended %s before the upgrade stopped it", (ending) => {
    const db = setup();
    const chatKey = "42";
    db.insertRun("run-1", { surfaceIdentity: "telegram:interactive", chatKey }, "claude");
    db.setSetting("collaboration-run:" + nativeConversationId("telegram:interactive", chatKey),
      JSON.stringify({ runId: "run-1", actorId: "42", workspace: "/apps/x", delivery: { chatId: "42", chatType: "private" } }));
    expect(armInterruptedRuns(db.raw)).toEqual(["run-1"]);
    if (ending === "done") db.updateRunCompleted("run-1", "Finished", null);
    else if (ending === "cancelled") db.updateRunCancelled("run-1", "user");
    else db.updateRunFailed("run-1", "provider error");
    expect(claim(db, "run-1")).toBeNull();
    expect(listRunContinuations(db)).toMatchObject([{ state: "cancelled" }]);
    db.close();
  });

  it("does not resume a messaging Run whose sender it cannot verify", () => {
    for (const surfaceIdentity of ["telegram:interactive", "discord:interactive"]) {
      const binding = "collaboration-run:" + nativeConversationId(surfaceIdentity, "42");
      const valid = { actorId: "42", workspace: "/apps/x", delivery: { chatId: "42", chatType: "private" } };
      for (const bound of [null, "{not json", JSON.stringify({ ...valid, runId: "an-earlier-run" }), JSON.stringify({ ...valid, runId: "run-1", actorId: "" })]) {
        const db = setup();
        db.insertRun("run-1", { surfaceIdentity, chatKey: "42" }, "claude");
        if (bound !== null) db.setSetting(binding, bound);
        expect(armInterruptedRuns(db.raw)).toEqual([]);
        expect(listRunContinuations(db)).toEqual([]);
        db.close();
      }
    }
  });

  it("resumes a scheduled routine, and its follow-up, under the owner authority it already had", () => {
    const db = setup();
    const lane = { surfaceIdentity: "telegram:interactive", chatKey: "42" };
    db.setSetting(SCHEDULED_OCCURRENCE_PREFIX + "legacy", "2026-01-01T00:00:00.000Z");
    db.setSetting(SCHEDULED_OCCURRENCE_PREFIX + "daily", encodeScheduledOccurrenceEvidence(new Date().toISOString(), "routine", "running"));
    db.insertRun("routine", lane, "claude");
    expect(armInterruptedRuns(db.raw)).toEqual(["routine"]);
    expect(listRunContinuations(db)[0].nativeActor).toBeUndefined();
    db.updateRunCompleted("routine", "Waiting", null);
    db.setSetting(RUN_CONTINUATION_PREFIX + "routine", JSON.stringify({
      ...listRunContinuations(db)[0], state: "claimed", claimToken: "t", successorRunId: "follow-up",
    }));
    db.insertRun("follow-up", lane, "claude");
    expect(armInterruptedRuns(db.raw)).toEqual(["follow-up"]);
    db.close();
  });

  it.each([undefined, "event-receipt:1"])("does not resume a routine that an earlier release merged with a sender's message (%s)", (messageKey) => {
    const db = setup();
    const lane = { surfaceIdentity: "telegram:interactive", chatKey: "42" };
    const routine = SCHEDULED_OCCURRENCE_PREFIX + "daily";
    db.setSetting(routine, encodeScheduledOccurrenceEvidence(new Date().toISOString(), "mixed", "running"));
    db.insertRun("mixed", lane, "claude");
    const handle = db.acquireLock(lane.surfaceIdentity, lane.chatKey)!;
    const enqueue = (scheduledOccurrenceKey?: string) =>
      db.enqueueMsg(lane.surfaceIdentity, lane.chatKey, { prompt: "input", chatId: 42, chatType: "private", userId: "42", scheduledOccurrenceKey });
    const ids = [enqueue(routine), enqueue(messageKey)];
    // A message still waiting its turn is not part of the Run.
    expect(db.claimPendingMsgs(handle, [ids[0]])).toHaveLength(1);
    expect(armInterruptedRuns(db.raw)).toEqual(["mixed"]);
    db.raw.prepare("DELETE FROM settings WHERE key LIKE ?").run(`${RUN_CONTINUATION_PREFIX}%`);
    expect(db.claimPendingMsgs(handle, ids)).toHaveLength(2);
    expect(armInterruptedRuns(db.raw)).toEqual([]);
    db.close();
  });

  it("leaves alone work that is stopped, finished, unaddressable or owned elsewhere", () => {
    const db = setup();
    deskRun(db, "stopped");
    db.setSetting(`outward-stop-fence:${chat}`, "1");
    db.insertRun("slack-unbound", { surfaceIdentity: "slack:interactive", chatKey: "C1" }, "claude");
    db.insertRun("goal", { surfaceIdentity: "autonomous", chatKey: "autonomous:1" }, "claude");
    db.insertRun("finished", { surfaceIdentity: "telegram:interactive", chatKey: "5" }, "claude");
    db.raw.prepare("UPDATE bridge_runs SET outcome_status = 'complete' WHERE run_id = 'finished'").run();
    expect(armInterruptedRuns(db.raw)).toEqual([]);
    db.close();
  });
});

describe("a Desk Run whose process was lost", () => {
  /** No lane lock and no live provider: the state a crashed ACP process leaves once its lease is released. */
  const recover = (db: Db) => db.recoverSurfaceLanes("acp:outward").map((run) => run.run_id);
  const outcome = (db: Db, runId: string, status: string) => db.raw
    .prepare("UPDATE bridge_runs SET outcome_status = ?, outcome_detail = 'Deployed release 7' WHERE run_id = ?").run(status, runId);

  it("is resumed exactly once against the original message", () => {
    // The process table is really scanned here, so the id must not be one another test file runs.
    const db = setup();
    const turn = deskRun(db, "lost-desk-run");
    expect(recover(db)).toEqual(["lost-desk-run"]);
    expect(recover(db)).toEqual([]);
    expect(db.getRun("lost-desk-run")).toMatchObject({ status: "failed", error: "Process interrupted by bridge restart" });
    const claimed = claim(db, "lost-desk-run");
    expect(claimed).toMatchObject({ state: "claimed", recoveryOriginalTurnId: turn, outwardSessionId: "session-1",
      rolloutProvenance: { reason: "interrupted_owner" } });
    expect(rolloutRecoveryProviderAuthority(db, claimed!)).toEqual({ rolloutRecovery: true });
    expect(claim(db, "lost-desk-run")).toBeNull();
    expect(listRunContinuations(db)).toHaveLength(1);
    db.close();
  });

  it.each(["complete", "blocked"])("delivers only the lost report when the work was already recorded as %s", (status) => {
    for (const upgrade of [false, true]) {
      const db = setup();
      deskRun(db, "run-1");
      outcome(db, "run-1", status);
      if (upgrade) { expect(armInterruptedRuns(db.raw)).toEqual(["run-1"]); settle(db); }
      else expect(recover(db)).toEqual(["run-1"]);
      const instruction = buildRunContinuationInstruction(claim(db, "run-1")!);
      expect(instruction).toContain(`already recorded as ${status}`);
      expect(instruction).toContain("do not repeat the work");
      expect(instruction).toContain("Deployed release 7");
      db.close();
    }
  });

  it("keeps the follow-up the Run had already asked for", () => {
    const db = setup();
    const turn = deskRun(db, "run-1");
    requestRunContinuation(db, { ...desk, originRunId: "run-1", provider: "codex", reason: "Check the deploy", afterSeconds: 5, outwardSessionId: "session-1" });
    outcome(db, "run-1", "continue");
    expect(recover(db)).toEqual(["run-1"]);
    expect(claim(db, "run-1")).toMatchObject({ reason: "Check the deploy", recoveryOriginalTurnId: turn });
    db.close();
  });

  it.each([`outward-stop-fence:${chat}`, "outward-cancel:run-1"])("is not resumed after the user stopped it (%s)", (key) => {
    const before = setup();
    deskRun(before, "run-1");
    before.setSetting(key, "1");
    expect(recover(before)).toEqual(["run-1"]);
    expect(listRunContinuations(before)).toEqual([]);
    before.close();
    const after = setup();
    deskRun(after, "run-1");
    recover(after);
    after.setSetting(key, "1");
    expect(claim(after, "run-1")).toBeNull();
    expect(listRunContinuations(after)).toMatchObject([{ state: "cancelled" }]);
    after.close();
  });

  it("stops resuming work that keeps losing its process", () => {
    const db = setup();
    deskRun(db, "run-1");
    for (let attempt = 1; attempt <= MAX_CONSECUTIVE_OWNER_LOST_RESUMES; attempt += 1) {
      expect(recover(db)).toEqual([`run-${attempt}`]);
      const claimed = claim(db, `run-${attempt}`);
      expect(claimed).toMatchObject({ state: "claimed", depth: 1 });
      db.insertRun(`run-${attempt + 1}`, desk, "codex");
      db.setSetting(RUN_CONTINUATION_PREFIX + claimed!.id, JSON.stringify({ ...claimed, successorRunId: `run-${attempt + 1}` }));
    }
    expect(recover(db)).toEqual([`run-${MAX_CONSECUTIVE_OWNER_LOST_RESUMES + 1}`]);
    expect(listRunContinuations(db)).toHaveLength(MAX_CONSECUTIVE_OWNER_LOST_RESUMES);
    db.close();
  });

  it("leaves a messaging Run to its existing restart notice", () => {
    const db = setup();
    db.insertRun("run-1", { surfaceIdentity: "telegram:interactive", chatKey: "42" }, "claude");
    db.setSetting("collaboration-run:" + nativeConversationId("telegram:interactive", "42"),
      JSON.stringify({ runId: "run-1", actorId: "42", workspace: "/apps/x", delivery: { chatId: "42", chatType: "private" } }));
    expect(db.recoverSurfaceLanes("telegram:interactive")).toHaveLength(1);
    expect(listRunContinuations(db)).toEqual([]);
    db.close();
  });
});

describe("an upgrade that stops a working Run", () => {
  it("resumes it after a message that arrived while it was working, but not after a stop command", () => {
    for (const [later, resumes] of [["And add a test", true], ["/stop", false]] as const) {
      const db = setup();
      const turn = deskRun(db, "run-1");
      db.addConvTurn(chat, "user", later, "codex", { surfaceIdentity: "acp:outward" });
      if (later === "/stop") db.setSetting(`outward-stop-fence:${chat}`, "1");
      expect(armInterruptedRuns(db.raw)).toEqual(resumes ? ["run-1"] : []);
      settle(db);
      // The queued message has run by the time the resume is claimed.
      db.addConvTurn(chat, "user", "A further request", "codex", { surfaceIdentity: "acp:outward" });
      if (resumes) expect(acceptedRecoveryTurn(db, claim(db, "run-1")!)).toMatchObject({ id: turn });
      else expect(claim(db, "run-1")).toBeNull();
      db.close();
    }
  });

  it("keeps the follow-up a continuation-started Run had already asked for", () => {
    const db = setup();
    const turn = deskRun(db, "run-1");
    continued(db, "run-1", "run-2", 1);
    requestRunContinuation(db, { ...desk, originRunId: "run-2", provider: "codex", reason: "Check the deploy", afterSeconds: 5, outwardSessionId: "session-1" });
    expect(armInterruptedRuns(db.raw)).toEqual([]);
    settle(db);
    expect(claim(db, "run-2")).toMatchObject({ reason: "Check the deploy", recoveryOriginalTurnId: turn });
    expect(claim(db, "run-2")).toBeNull();
    db.close();
  });

  it("records the resume from the installer's arm step", () => {
    const db = setup();
    deskRun(db, "run-1");
    const path = paths.at(-1)!;
    db.close();
    const arm = () => JSON.parse(execFileSync(process.execPath, [getBundledRolloutDb(), "arm", "--db", path], { encoding: "utf8" }));
    expect(arm()).toEqual({ armed: 1 });
    expect(arm()).toEqual({ armed: 0 });
  }, 60_000);

  it("leaves a stopped Desk Run running so that it is settled by the upgrade and resumed once", async () => {
    const db = setup();
    const path = paths.at(-1)!;
    const session = new OutwardAcpSessionRepository(db.raw).create({ sessionId: "session-1", conversationId: chat, cwd: process.cwd() });
    let entered!: () => void;
    const working = new Promise<void>((resolve) => { entered = resolve; });
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const executor = new BridgeOutwardAcpPromptExecutor({
      db, providerChain: ["codex"] as const, runId: () => "run-1",
      createEngine: () => ({
        executeSurfaceNeutralTurn: async () => { entered(); await stopped; return { text: "", sessionId: null, stopReason: "cancelled" as const }; },
      }),
    });
    const running = executor.execute({ session, prompt: "Finish the change", signal: new AbortController().signal, onUpdate: () => undefined });
    await working;
    const fence = tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true });
    if (fence.state !== "admitted") throw new Error("expected admission");
    const shutdown = executor.shutdown();
    stop();
    await Promise.all([running, shutdown]);
    expect(db.getRun("run-1").status).toBe("running");
    settle(db);
    expect(releaseIdleUpgrade(path, fence.fence.token)).toBe(true);
    expect(claim(db, "run-1")).toMatchObject({ state: "claimed", rolloutRecoveryOnly: true });
    expect(claim(db, "run-1")).toBeNull();
    db.close();
  });

  it("lets a Desk message stopped before its Run existed run once when the client retries, with no reservation left", async () => {
    const db = setup();
    const path = paths.at(-1)!;
    const session = new OutwardAcpSessionRepository(db.raw).create({ sessionId: "session-1", conversationId: chat, cwd: process.cwd() });
    const key = "acp-request:session-1:mid-hand-off";
    // The service holds the lane and its reservation; no Run exists yet.
    const owner = openDb(path, { ownerProcess: "00000000-0000-4000-8000-000000000000/1/1", databaseRole: "interactive" });
    expect(owner.acquireLaneForIdempotentRequest("acp:outward", chat, key, `outward-queue-reservation:${key}`,
      `outward-queue-receipt:${key}`, `outward-queue-run:${key}`, "stopped-owner")).not.toBeNull();
    owner.close();
    const fence = tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true });
    if (fence.state !== "admitted") throw new Error("a hand-off in progress must not defer the upgrade");
    execFileSync(process.execPath, [getBundledRolloutDb(), "arm", "--db", path], { encoding: "utf8" });
    settle(db);
    expect(releaseIdleUpgrade(path, fence.fence.token)).toBe(true);
    expect(db.getSetting(`outward-queue-reservation:${key}`)).toBeNull();

    const prompts: string[] = [];
    const executor = new BridgeOutwardAcpPromptExecutor({
      db, providerChain: ["codex"] as const,
      createEngine: () => ({
        executeSurfaceNeutralTurn: async (input) => {
          prompts.push(input.prompt);
          return { text: "done", sessionId: "p", stopReason: "end_turn" as const };
        },
      }),
    });
    const retry = () => executor.execute({
      session, prompt: "Finish the change", requestId: "mid-hand-off", busyMessages: true,
      signal: new AbortController().signal, onUpdate: () => undefined,
    });
    await retry();
    await retry();
    expect(prompts).toEqual(["Finish the change"]);
    expect(db.getSetting(`outward-queue-reservation:${key}`)).toBeNull();
    await executor.shutdown();
    db.close();
  }, 60_000);

  it.each([
    ["resumes a chat's first Run once, in a new provider session, without a contradicting notice", true, false],
    ["resumes a Run started from the queue once, without calling it abandoned or replaying it", true, true],
    ["does not resume for a sender who has since been removed", false, false],
  ])("%s", async (_name, allowed, queued) => {
    const db = setup();
    const path = paths.at(-1)!;
    const chatKey = "12345";
    const said: string[] = [];
    const calls: Array<{ prompt: string; sessionId: string | null }> = [];
    let entered!: () => void;
    const working = new Promise<void>((resolve) => { entered = resolve; });
    let kill!: (error: Error) => void;
    const engine = (allowedUserIds: string[]) => new BridgeEngine({
      kind: "codex", surfaceIdentity: "telegram:interactive", botConfig: { command: "codex", modelPreference: ["m"] },
      allowedUserIds: new Set(allowedUserIds), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      hooks: { onCommand: async (command) => command === "/help" ? { text: "help" } : null },
    }, db, {
      capabilities: SAFE_SURFACE_CAPABILITIES,
      async sendMessage(body: { text?: string }) { said.push(body.text ?? ""); return {}; }, async editMessageText() { return {}; },
      async sendChatAction() { return {}; }, async answerCallbackQuery() { return {}; }, async setMyCommands() { return {}; },
      async sendDocument() {}, async sendPhoto() {},
    }, {
      runProviderInvocation: async (_provider, _invocation, _cwd, _options, request) => {
        calls.push({ prompt: request.prompt, sessionId: request.sessionId });
        if (calls.length > 1) return { text: "finished", sessionId: "s2", stopReason: "end_turn" as const };
        entered();
        return new Promise<never>((_resolve, reject) => { kill = reject; });
      },
    });
    const turn = (messageId: string, text: string) => ({
      surfaceIdentity: "telegram:interactive", chatKey, actorId: chatKey, messageId, text,
      delivery: { chatId: chatKey, chatType: "private" as const }, attachments: [],
    });
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", chatKey);
    try {
      const first = engine([chatKey]);
      await first.handleInteractiveTurn(turn("1", "/help"));
      if (queued) db.enqueueMsg("telegram:interactive", chatKey, {
        prompt: "Finish the change", chatId: Number(chatKey), chatType: "private", userId: Number(chatKey), attachments: [],
      });
      const running: Promise<unknown> = queued ? first.recoverPendingQueue(chatKey)
        : first.handleInteractiveTurn(turn("2", "Finish the change"));
      await working;
      const fence = tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true });
      if (fence.state !== "admitted") throw new Error("expected admission");
      said.length = 0;
      const stopping = shutdownCliProcessesAndWait();
      kill(new Error("provider killed by the service stop"));
      await Promise.all([running, stopping]);
      const runId = (db.raw.prepare("SELECT run_id AS id FROM bridge_runs WHERE status = 'running'").get() as { id: string }).id;
      settle(db);
      expect(releaseIdleUpgrade(path, fence.fence.token)).toBe(true);

      const restarted = engine(allowed ? [chatKey] : []);
      const dispatch = async () => {
        await restarted.recoverPendingQueues();
        await scanRunContinuations(db, "telegram:interactive",
          (wake) => restarted.handleInteractiveTurn(buildTelegramRunContinuationTurn(wake, chatKey)), Date.now() + 15_000);
        await restarted.recoverPendingQueues();
      };
      await dispatch();
      await dispatch();
      expect(said.filter((text) => text !== "finished" && text !== "help")).toEqual([]);
      expect(calls).toHaveLength(allowed ? 2 : 1);
      expect(db.pendingMsgCount("telegram:interactive", chatKey)).toBe(0);
      if (allowed) {
        expect(calls[1].sessionId).toBeNull();
        expect(calls[1].prompt).toContain("Before acting, inspect");
      }
      expect(db.getRun(runId)).toMatchObject({ status: "failed", error: "interrupted_by_controlled_rollout" });
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  }, 30_000);
});
