import Database from "better-sqlite3";

/** Report contention at the helper boundary; never replay the provider's work. */
export function helperErrorMessage(error: unknown): string {
  if (error instanceof Database.SqliteError && /^SQLITE_BUSY(?:_|$)/.test(error.code)) {
    return `${error.message} (${error.code}); retry the helper after a short wait if the Run is still authorised. Check for any existing result first; do not repeat the underlying work.`;
  }
  return error instanceof Error ? error.message : String(error);
}
