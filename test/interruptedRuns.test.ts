import { afterEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { armInterruptedRuns } from "../src/interruptedRuns.js";
import {
  acceptedRecoveryTurn, claimDueRunContinuation, listRunContinuations, OUTWARD_RUN_ACCEPTED_TURN_PREFIX,
  reconcileRunContinuations, rolloutRecoveryProviderAuthority, RUN_CONTINUATION_PREFIX,
} from "../src/runContinuation.js";

import { nativeConversationId } from "../src/conversationIdentity.js";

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
