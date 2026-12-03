import type Database from "better-sqlite3";

/** A claim belongs to a process; admission and steering belong to a logical Run.
 * Preserve the latter even when the former is recovered or released. Earlier
 * releases kept the same evidence in transport settings; carry it onto the row
 * so one drainer rule covers work accepted before the upgrade. */
export function applyPendingMessageRunCorrelationMigration(db: Database.Database): void {
  const columns = new Set((db.prepare("PRAGMA table_info(pending_messages)").all() as Array<{ name: string }>).map((column) => column.name));
  for (const name of ["admitted_run_id", "steered_run_id"]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE pending_messages ADD COLUMN ${name} TEXT`);
  }
  if (!columns.has("scheduled_occurrence_key") || !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()) return;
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
  `);
}
