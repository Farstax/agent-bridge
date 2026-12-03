import type Database from "better-sqlite3";

/** A claim belongs to a process; admission belongs to a logical Run.
 * Preserve the latter even when the former is recovered or released. */
export function applyPendingMessageRunCorrelationMigration(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(pending_messages)").all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === "admitted_run_id")) {
    db.exec("ALTER TABLE pending_messages ADD COLUMN admitted_run_id TEXT");
  }
}
