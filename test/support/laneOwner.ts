// A real process that owns one lane mid-Run: one admitted (Run-linked) queue row
// and one accepted row that no Run has admitted yet. "direct" owns a Run without queue rows.
// argv: <db> <surface> <chat> <leaseMs> [direct]
import { openDb } from "../../src/db.js";

const [dbPath, surface, chatKey, leaseMs, shape] = process.argv.slice(2);
const db = openDb(dbPath, { serviceId: surface, runId: "owner-process", lockLeaseMs: Number(leaseMs), databaseRole: "interactive" });
const lane = db.acquireLock(surface, chatKey)!;
const message = (prompt: string) => ({ prompt, chatId: surface === "acp:outward" ? "s1" : 100, chatType: "private", userId: 42,
  scheduledOccurrenceKey: surface === "acp:outward" ? `acp-request:s1:${prompt.replace(/ /g, "-")}` : undefined });
if (shape === "direct") {
  db.insertRun("interrupted-run", { surfaceIdentity: surface, chatKey }, "codex");
} else {
  const admitted = db.enqueueMsg(surface, chatKey, message("admitted before crash"));
  db.claimNextPendingMsg(lane);
  db.runInImmediateTransaction(() => {
    db.insertRun("interrupted-run", { surfaceIdentity: surface, chatKey }, "codex");
    db.linkPendingMsgsToRun(lane, [admitted], "interrupted-run");
  });
  db.enqueueMsg(surface, chatKey, message("accepted not admitted"));
}
console.log("ready");
setInterval(() => {}, 1_000);
