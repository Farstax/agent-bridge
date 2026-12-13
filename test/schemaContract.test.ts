import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { applyMigrations } from "../src/db/schema.js";
import { canonicalSchemaTablesForRole } from "../src/db/schemaContract.js";
import { openDb } from "../src/db.js";
import { fileURLToPath } from "node:url";

const rolloutScript = fileURLToPath(new URL("../scripts/rollout-db.ts", import.meta.url));

describe("canonical production schema contract", () => {
  it("keeps the retired health role on the canonical shared schema without a health-owned table", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-schema-contract-"));
    const db = new Database(join(root, "health.sqlite"));
    try {
      applyMigrations(db, undefined, "health");
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'health_plugin_reports'").get()).toBeUndefined();
      expect(canonicalSchemaTablesForRole("health")).not.toContain("health_plugin_reports");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("derives outward ACP persistence only for the interactive database role", () => {
    expect(canonicalSchemaTablesForRole("interactive")).toContain("outward_acp_sessions");
    expect(canonicalSchemaTablesForRole("shared")).not.toContain("outward_acp_sessions");
    expect(canonicalSchemaTablesForRole("discord")).not.toContain("outward_acp_sessions");
    expect(canonicalSchemaTablesForRole("health")).not.toContain("outward_acp_sessions");
  });

  it("preserves pre-upgrade acquisition evidence and validates the admitted Run column after migration", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-lock-schema-"));
    const path = join(root, "bridge.sqlite");
    try {
      const db = openDb(path);
      const lane = db.acquireLock("telegram:interactive", "100")!;
      db.close();
      const raw = new Database(path);
      raw.exec("ALTER TABLE pending_messages DROP COLUMN admitted_run_id; ALTER TABLE pending_messages DROP COLUMN steered_run_id; ALTER TABLE execution_locks DROP COLUMN admitted_run_id; ALTER TABLE bridge_state DROP COLUMN opencode_consecutive_failures; PRAGMA user_version = 27");
      raw.close();
      const run = (mode: string) => JSON.parse(execFileSync(process.execPath, ["--import", "tsx", rolloutScript, mode, "--db", path, "--evidence", "-"], { encoding: "utf8" })).databases[0];
      const before = run("inspect");
      expect(before.schema).toBe("migratable");
      expect(before.runLockCorrelation.locks).toEqual([expect.objectContaining({ acquisition_id: lane.acquisitionId })]);
      run("migrate");
      const after = run("validate");
      expect(after.schema).toBe("current");
      expect(after.lockColumns).toContain("admitted_run_id");
      expect(after.runLockCorrelation.locks).toEqual(before.runLockCorrelation.locks);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps unmanaged tables outside the canonical contract", () => {
    expect(canonicalSchemaTablesForRole("health")).not.toContain("unmanaged_table");
  });

  it("accepts the historical health database role without any health-owned tables", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-schema-contract-rollout-"));
    const path = join(root, "health.sqlite");
    try {
      openDb(path, { databaseRole: "health" }).close();
      const rawBeforeValidate = new Database(path, { readonly: true });
      const pendingColumns = (rawBeforeValidate.prepare("PRAGMA table_info(pending_messages)").all() as Array<{ name: string }>).map((row) => row.name);
      rawBeforeValidate.close();
      expect(pendingColumns).toContain("scheduled_occurrence_key");
      const output = execFileSync(process.execPath, ["--import", "tsx", rolloutScript, "validate", "--db", path, "--database-role", `${path}=health`, "--evidence", "-"], { encoding: "utf8" });
      expect(JSON.parse(output).databases[0].schema).toBe("current");
      const raw = new Database(path);
      raw.exec("CREATE TABLE unmanaged_table (id INTEGER PRIMARY KEY)");
      raw.close();
      try {
        execFileSync(process.execPath, ["--import", "tsx", rolloutScript, "validate", "--db", path, "--database-role", `${path}=health`, "--evidence", "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        throw new Error("expected unmanaged schema to fail closed");
      } catch (error) {
        expect(String(error)).toMatch(/unmanaged_table|status: 1/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

});
