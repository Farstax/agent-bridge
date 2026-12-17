import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type BridgeDb } from "../src/db.js";
import { canReapConversationArtifacts } from "../src/idleUpgradeAdmission.js";
import { conversationDirectorySettingKey } from "../src/conversationDirectory.js";

const DAY_MS = 24 * 60 * 60_000;
let dir: string;
let db: BridgeDb;
const key = conversationDirectorySettingKey({ surfaceIdentity: "acp:outward", chatKey: "merged-work" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-reap-admission-"));
  db = openDb(join(dir, "interactive.sqlite"));
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function unlinkedReceipt(status: "dispatching" | "run_created", ageMs: number): void {
  const at = new Date(Date.now() - ageMs).toISOString();
  db.createEventReceipt({
    event_id: `e-${status}-${ageMs}`, source: "workstream-collaboration", event_kind: "task",
    idempotency_key: `k-${status}-${ageMs}`, received_at: at, occurred_at: at,
    payload_json: "{}", authority_scope: "test",
  });
  db.raw.prepare("UPDATE event_receipts SET status = ?, run_id = NULL WHERE idempotency_key = ?")
    .run(status, `k-${status}-${ageMs}`);
}
const canReap = () => db.runInTransaction(() => canReapConversationArtifacts(db.raw, key));

describe("conversation reap admission with unlinked ingress receipts (#1433)", () => {
  it.each(["dispatching", "run_created"] as const)(
    "still defers all cleanup for a fresh unlinked %s receipt", status => {
      unlinkedReceipt(status, 60_000);
      expect(canReap()).toBe(false);
    });

  it.each(["dispatching", "run_created"] as const)(
    "stops a %s receipt unlinked beyond 24h from blocking every directory", status => {
      unlinkedReceipt(status, DAY_MS + 60_000);
      expect(canReap()).toBe(true);
    });

  it("keeps deferring for a stale receipt when a fresh one is also unlinked", () => {
    unlinkedReceipt("dispatching", DAY_MS + 60_000);
    unlinkedReceipt("run_created", 60_000);
    expect(canReap()).toBe(false);
  });

  it("still defers the owning directory for a linked receipt on its own lane", () => {
    db.insertRun("run-own", { surfaceIdentity: "acp:outward", chatKey: "merged-work" }, "claude");
    unlinkedReceipt("run_created", DAY_MS + 60_000);
    db.raw.prepare("UPDATE event_receipts SET run_id = 'run-own'").run();
    expect(canReap()).toBe(false);
  });
});
