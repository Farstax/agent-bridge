import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { CURRENT_SCHEMA_VERSION } from "../src/db/schema.js";

it("carries pre-upgrade admission and steering evidence onto the queue row (schema v28)", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-correlation-migrate-"));
  const path = join(dir, "interactive.sqlite");
  try {
    const before = openDb(path, { databaseRole: "interactive" });
    const enqueue = (surface: string, key: string | null) => before.enqueueMsg(surface, "c", { prompt: String(key), chatId: "s", chatType: "acp", scheduledOccurrenceKey: key ?? undefined });
    const ids = {
      linked: enqueue("acp:outward", "acp-request:s:linked"), steering: enqueue("acp:outward", "acp-request:s:steering"),
      fresh: enqueue("acp:outward", "acp-request:s:fresh"), wake: enqueue("telegram:interactive", "run-continuation:v1:w"),
      plain: enqueue("telegram:interactive", null),
    };
    before.setSetting("outward-queue-run:acp-request:s:linked", "run-1");
    before.setSetting("outward-queue-receipt:acp-request:s:steering", JSON.stringify({ status: "steering" }));
    before.setSetting("run-continuation:v1:w", JSON.stringify({ successorRunId: "run-2" }));
    before.close();
    const old = new Database(path);
    old.exec("ALTER TABLE pending_messages DROP COLUMN admitted_run_id; ALTER TABLE pending_messages DROP COLUMN steered_run_id; PRAGMA user_version = 27");
    old.close();

    const migrated = openDb(path, { databaseRole: "interactive" });
    expect(migrated.raw.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated.raw.prepare("SELECT id, admitted_run_id AS run, steered_run_id IS NOT NULL AS steered FROM pending_messages ORDER BY id").all()).toEqual([
      { id: ids.linked, run: "run-1", steered: 0 }, { id: ids.steering, run: null, steered: 1 },
      { id: ids.fresh, run: null, steered: 0 }, { id: ids.wake, run: "run-2", steered: 0 }, { id: ids.plain, run: null, steered: 0 },
    ]);
    migrated.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
