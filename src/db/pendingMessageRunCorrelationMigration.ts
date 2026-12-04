import type Database from "better-sqlite3";

/** Sentinel admitted_run_id for a v27 claimed row whose prior provider execution
 * cannot be proven absent. Drain retires it without replay. */
export const LEGACY_AMBIGUOUS_CLAIM_RUN_ID = "legacy-claim:ambiguous";

/** A claim belongs to a process; admission and steering belong to a logical Run.
 * Preserve the latter even when the former is recovered or released. Earlier
 * releases kept the same evidence in transport settings; carry it onto the row
 * so one drainer rule covers work accepted before the upgrade.
 *
 * Messaging rows claimed under v27 may already have crossed the provider
 * boundary without an admission marker. Link them to the lane's running Run
 * when that correlation is unique; otherwise mark them ambiguous so rollout
 * recovery settles them without replay. Unrelated queued input stays unmarked.
 */
export function applyPendingMessageRunCorrelationMigration(db: Database.Database): void {
  // v28 also binds an admitted Run to its existing lane acquisition until
  // containment completes. Old locks are handled by guarded rollout recovery.
  const lockColumns = db.prepare("PRAGMA table_info(execution_locks)").all() as Array<{ name: string }>;
  if (lockColumns.length && !lockColumns.some(column => column.name === "admitted_run_id")) {
    db.exec("ALTER TABLE execution_locks ADD COLUMN admitted_run_id TEXT");
  }
  const columns = new Set((db.prepare("PRAGMA table_info(pending_messages)").all() as Array<{ name: string }>).map((column) => column.name));
  for (const name of ["admitted_run_id", "steered_run_id"]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE pending_messages ADD COLUMN ${name} TEXT`);
  }
  const hasSettings = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get());
  const hasScheduledKey = columns.has("scheduled_occurrence_key");
  if (hasSettings && hasScheduledKey) {
    db.exec(`
      UPDATE pending_messages SET admitted_run_id = (
        SELECT value FROM settings WHERE key = 'outward-queue-run:' || scheduled_occurrence_key)
      WHERE admitted_run_id IS NULL AND surface = 'acp:outward';
      UPDATE pending_messages SET steered_run_id = 'unknown' WHERE surface = 'acp:outward' AND EXISTS (
        SELECT 1 FROM settings WHERE key = 'outward-queue-receipt:' || scheduled_occurrence_key
          AND json_valid(value) AND json_extract(value, '$.status') = 'steering');
      UPDATE pending_messages SET admitted_run_id = (
        SELECT json_extract(value, '$.successorRunId') FROM settings WHERE key = scheduled_occurrence_key AND json_valid(value))
      WHERE admitted_run_id IS NULL AND scheduled_occurrence_key LIKE 'run-continuation:v1:%';
      UPDATE pending_messages SET admitted_run_id = (
        SELECT json_extract(value, '$.runId') FROM settings
        WHERE key = pending_messages.scheduled_occurrence_key AND json_valid(value)
          AND json_extract(value, '$.runId') IS NOT NULL)
      WHERE admitted_run_id IS NULL AND scheduled_occurrence_key LIKE 'scheduled-routine-occurrence:v1:%';
    `);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_receipts'").get()) {
      db.exec(`
        UPDATE pending_messages SET admitted_run_id = (
          SELECT run_id FROM event_receipts
          WHERE id = CAST(substr(pending_messages.scheduled_occurrence_key, length('event-receipt:') + 1) AS INTEGER)
            AND run_id IS NOT NULL)
        WHERE admitted_run_id IS NULL AND scheduled_occurrence_key LIKE 'event-receipt:%';
      `);
    }
  }

  if (columns.has("admitted_run_id")) return;

  // v27 messaging claims: preserve possible prior execution before rollout requeues them.
  const claimed = db.prepare(`
    SELECT id, surface, chat_key AS chatKey FROM pending_messages
    WHERE admitted_run_id IS NULL AND state = 'claimed'
    ORDER BY id
  `).all() as Array<{ id: number; surface: string; chatKey: string }>;
  if (!claimed.length) return;
  const runningOnLane = db.prepare(`
    SELECT run_id AS runId FROM bridge_runs
    WHERE surface_identity = ? AND chat_id = ? AND status = 'running'
    ORDER BY started_at, run_id
  `);
  const mark = db.prepare(`UPDATE pending_messages SET admitted_run_id = ? WHERE id = ? AND admitted_run_id IS NULL`);
  for (const row of claimed) {
    const runs = runningOnLane.all(row.surface, row.chatKey) as Array<{ runId: string }>;
    mark.run(runs.length === 1 ? runs[0].runId : LEGACY_AMBIGUOUS_CLAIM_RUN_ID, row.id);
  }
}
