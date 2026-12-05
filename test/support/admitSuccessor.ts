import type { BridgeDb } from "../../src/db.js";
import { linkRunContinuationRun, type RunContinuation } from "../../src/runContinuation.js";

/** What a real dispatcher leaves behind: one durably linked successor Run. */
export function admitSuccessor(db: BridgeDb, wake: RunContinuation, status: "running" | "done" | "failed" = "done"): string {
  const runId = `${wake.id}-successor`;
  const identity = { surfaceIdentity: wake.surfaceIdentity, chatKey: wake.chatKey };
  const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
  db.insertRun(runId, identity, wake.provider);
  if (!linkRunContinuationRun(db, wake.id, runId, wake.claimToken, undefined, lane)) throw new Error("successor link refused");
  if (status === "done") db.updateRunCompleted(runId, "done", "session");
  else if (status === "failed") db.updateRunFailed(runId, "provider failed");
  db.unlock(lane);
  return runId;
}
