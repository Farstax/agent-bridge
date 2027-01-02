import Database from "better-sqlite3";
import { lstatSync, realpathSync } from "node:fs";
import { assertDatabaseInstallationProvenance } from "../db.js";

const INTERACTIVE_DB = "/var/lib/agent-bridge/interactive/bridge.sqlite";

function readIdentity(path: string): string {
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error("Desk installation database is not canonical");
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try { return db.transaction(() => {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get("agent_bridge_installation_id") as { value?: unknown } | undefined;
    if (typeof row?.value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.value)) throw new Error("Desk installation identity is unavailable");
    assertDatabaseInstallationProvenance(db, path, row.value, "interactive");
    return row.value;
  })(); } finally { db.close(); }
}

export function readDeskInstallationIdentity(): string {
  if (!process.getuid || process.getuid() === 0) throw new Error("Desk installation identity requires the runtime account");
  return readIdentity(INTERACTIVE_DB);
}

/** @internal Disposable database fixture; the installed command has no path input. */
export { readIdentity as readDeskInstallationIdentityForTest };
