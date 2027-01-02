/**
 * Before an upgrade stops running work, or when recovery finds that a Desk Run
 * lost its process, record one resume for each Run.
 * Raw SQL on long-standing tables only: this runs on the previous release's
 * schema, before the backup, so a rollback restores the resume as well.
 */
import type Database from "better-sqlite3";
import { ConversationRepository } from "./repositories/conversationRepository.js";
import { OUTWARD_RUN_ACCEPTED_TURN_PREFIX, OWNER_LOST_RUN_ERROR, parseRunContinuation, readOutwardSelectionRevision, RUN_CONTINUATION_PREFIX, type RunContinuation } from "./repositories/runContinuationRecord.js";
import { nativeConversationId } from "./conversationIdentity.js";
import { SCHEDULED_OCCURRENCE_PREFIX } from "./scheduledRunCorrelation.js";

const NATIVE_SURFACE = /^(?:telegram|discord|slack):/;

interface InterruptedRunRow { runId: string; surface: string; chatKey: string; provider: string; outcome: string | null; detail: string | null }
type Target = Pick<RunContinuation, "outwardSessionId" | "rolloutRecoveryOnly" | "recoveryOriginalTurnId" | "nativeActor" | "delivery" | "selectionRevision">;

/** A Run that keeps losing its process is resumed at most this many times in a row. */
export const MAX_CONSECUTIVE_OWNER_LOST_RESUMES = 3;

/** Returns the ids of the Runs armed here. The caller owns the transaction.
 * `lostRunId` limits this to one Run whose owning process was proven gone. */
export function armInterruptedRuns(db: Database.Database, nowMs = Date.now(), lostRunId?: string): string[] {
  const setting = (key: string): string | undefined => (db.prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string | null } | undefined)?.value ?? undefined;
  const parents = new Map<string, RunContinuation>();
  for (const { value } of db.prepare("SELECT value FROM settings WHERE key LIKE ?")
    .all(`${RUN_CONTINUATION_PREFIX}%`) as Array<{ value: string | null }>) {
    const wake = parseRunContinuation(value ?? "");
    if (wake?.successorRunId) parents.set(wake.successorRunId, wake);
  }
  const runs = db.prepare(`
    SELECT run_id AS runId, surface_identity AS surface, chat_id AS chatKey, bot AS provider,
      outcome_status AS outcome, outcome_detail AS detail
    FROM bridge_runs WHERE status = 'running' AND (outcome_status IS NULL
      OR (surface_identity = 'acp:outward' AND outcome_status IN ('complete', 'blocked')))
  `).all() as InterruptedRunRow[];
  const armed: string[] = [];
  for (const run of runs) {
    if (lostRunId !== undefined && (run.runId !== lostRunId || resumesExhausted(db, run.runId, parents))) continue;
    const key = RUN_CONTINUATION_PREFIX + run.runId;
    const existing = parseRunContinuation(setting(key) ?? "");
    // A follow-up the Run already asked for keeps its own time and reason.
    if (existing?.state === "pending" || existing?.state === "claimed") continue;
    const target = run.surface === "acp:outward" ? deskTarget(db, run, parents, setting)
      : NATIVE_SURFACE.test(run.surface) ? nativeTarget(db, run, parents, setting) : null;
    if (!target) continue;
    const value = JSON.stringify({
      version: 1, id: run.runId, originRunId: run.runId,
      surfaceIdentity: run.surface, chatKey: run.chatKey, provider: run.provider,
      // An answer is saved only when a Run settles, so a recorded outcome means the report was lost.
      reason: run.outcome
        ? `The work was already recorded as ${run.outcome}, but its final answer was lost. Verify the evidence and deliver only that report; do not repeat the work. Recorded outcome: ${run.detail ?? ""}`
        : "Inspect what was completed and finish only the outstanding work",
      requestedAt: new Date(nowMs).toISOString(),
      dueAt: new Date(nowMs + 10_000).toISOString(),
      expiresAt: new Date(nowMs + 2 * 60 * 60_000).toISOString(),
      state: "pending",
      // An upgrade is not the agent asking again: carry the chain depth unchanged.
      depth: Math.max(1, parents.get(run.runId)?.depth ?? 1),
      ...target,
    });
    if (!parseRunContinuation(value)) continue;
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
    armed.push(run.runId);
  }
  return armed;
}

function resumesExhausted(db: Database.Database, runId: string, parents: ReadonlyMap<string, RunContinuation>): boolean {
  const error = db.prepare("SELECT error FROM bridge_runs WHERE run_id = ?").pluck();
  let id = runId;
  for (let resumed = 0; resumed < MAX_CONSECUTIVE_OWNER_LOST_RESUMES; resumed += 1) {
    const parent = parents.get(id);
    if (!parent || error.get(parent.originRunId) !== OWNER_LOST_RUN_ERROR) return false;
    id = parent.originRunId;
  }
  return true;
}

/** Follow successor links back to the Run holding the user's accepted message. */
function deskTarget(db: Database.Database, run: InterruptedRunRow, parents: ReadonlyMap<string, RunContinuation>,
  setting: (key: string) => string | undefined): Target | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outward_acp_sessions'").get()) return null;
  if (db.prepare("SELECT 1 FROM settings WHERE key IN (?, ?) LIMIT 1")
    .get(`outward-stop-fence:${run.chatKey}`, `outward-cancel:${run.runId}`)) return null;
  const session = db.prepare("SELECT session_id AS id FROM outward_acp_sessions WHERE conversation_id = ? AND archived_at IS NULL")
    .get(run.chatKey) as { id: string } | undefined;
  if (!session?.id) return null;
  const seen = new Set<string>();
  let id = run.runId;
  let link = setting(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + id);
  while (link === undefined) {
    seen.add(id);
    const parent = parents.get(id);
    if (!parent || parent.capacityWait || parent.chatKey !== run.chatKey || seen.has(parent.originRunId)) return null;
    id = parent.originRunId;
    link = setting(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + id);
  }
  if (!/^[1-9][0-9]*$/.test(link)) return null;
  const turn = new ConversationRepository(db).getLinkedOutwardUserTurn(run.chatKey, Number(link));
  if (!turn || /^\/(?:stop|cancel|reset)(?:\s|$)/i.test(turn.text)) return null;
  return { outwardSessionId: session.id, rolloutRecoveryOnly: true, recoveryOriginalTurnId: turn.id,
    selectionRevision: readOutwardSelectionRevision(setting, run.chatKey) };
}

/** The Run's own authenticated binding. The sender allow-list lives in the
 * service environment, so it is checked when the resume is dispatched. Without
 * a verified sender there is no resume: dispatch would fall back to the owner's
 * authority, which only a scheduled routine already runs under. */
function nativeTarget(db: Database.Database, run: InterruptedRunRow, parents: ReadonlyMap<string, RunContinuation>,
  setting: (key: string) => string | undefined): Target | null {
  try {
    const bound = JSON.parse(setting(`collaboration-run:${nativeConversationId(run.surface, run.chatKey)}`) ?? "null") as
      { runId?: unknown; actorId?: string; workspace?: string; delivery?: RunContinuation["delivery"] } | null;
    if (bound?.runId === run.runId && bound.delivery && bound.actorId && bound.workspace) {
      return { nativeActor: { actorId: bound.actorId, workspace: bound.workspace }, delivery: bound.delivery };
    }
  } catch { /* An unreadable binding identifies nobody. */ }
  const routine = db.prepare(`SELECT 1 FROM settings WHERE key LIKE ?
    AND CASE WHEN json_valid(value) THEN json_extract(value, '$.runId') END = ? LIMIT 1`);
  // Earlier releases could queue a routine and a sender's message into one Run.
  // The Run still holds its claimed rows; that message has no owner authority.
  if (db.prepare(`SELECT 1 FROM pending_messages WHERE surface = ? AND chat_key = ? AND state = 'claimed'
    AND COALESCE(scheduled_occurrence_key, '') NOT LIKE ? AND COALESCE(scheduled_occurrence_key, '') NOT LIKE ? LIMIT 1`)
    .get(run.surface, run.chatKey, `${SCHEDULED_OCCURRENCE_PREFIX}%`, `${RUN_CONTINUATION_PREFIX}%`)) return null;
  const seen = new Set<string>();
  for (let id = run.runId; !seen.has(id);) {
    seen.add(id);
    if (routine.get(`${SCHEDULED_OCCURRENCE_PREFIX}%`, id)) return {};
    const parent = parents.get(id);
    if (!parent || parent.nativeActor || parent.chatKey !== run.chatKey) break;
    id = parent.originRunId;
  }
  return null;
}
