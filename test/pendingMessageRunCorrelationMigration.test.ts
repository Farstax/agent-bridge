import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { CURRENT_SCHEMA_VERSION } from "../src/db/schema.js";
import { BridgeEngine } from "../src/engine.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { encodeScheduledOccurrenceEvidence, scheduledOccurrenceKey } from "../src/scheduledRunCorrelation.js";

/** The fixture starts with current enqueue APIs, then removes the additions
 * that postdate the v27 queue under test. Do not leave an already-created
 * v30 feed (or its identity) in an image presented as an old database. */
function emulateV27Queue(path: string): void {
  const db = new Database(path);
  try {
    db.exec(`
      DROP TABLE workstream_change_events;
      DELETE FROM settings WHERE key = 'workstream-event-epoch';
      ALTER TABLE pending_messages DROP COLUMN admitted_run_id;
      ALTER TABLE pending_messages DROP COLUMN steered_run_id;
      ALTER TABLE execution_locks DROP COLUMN admitted_run_id;
      PRAGMA user_version = 27;
    `);
  } finally { db.close(); }
}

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
    emulateV27Queue(path);

    const migrated = openDb(path, { databaseRole: "interactive" });
    expect(migrated.raw.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated.raw.prepare("PRAGMA table_info(execution_locks)").all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "admitted_run_id" })]));
    expect(migrated.raw.prepare("SELECT id, admitted_run_id AS run, steered_run_id IS NOT NULL AS steered FROM pending_messages ORDER BY id").all()).toEqual([
      { id: ids.linked, run: "run-1", steered: 0 }, { id: ids.steering, run: null, steered: 1 },
      { id: ids.fresh, run: null, steered: 0 }, { id: ids.wake, run: "run-2", steered: 0 }, { id: ids.plain, run: null, steered: 0 },
    ]);
    migrated.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("protects legacy v27 claimed messaging work from replay across controlled rollout while running unadmitted queued input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v27-rollout-replay-"));
  const path = join(dir, "interactive.sqlite");
  try {
    const setup = openDb(path, { serviceId: "telegram:interactive", runId: "v27-old-service", databaseRole: "interactive" });
    // Lane 100:7 — v27 augment-mode active claimed task with a running Run, plus a fresh unadmitted queued message.
    const lock7 = setup.acquireLock("telegram:interactive", "100:7")!;
    const activeId = setup.enqueueMsg("telegram:interactive", "100:7", {
      prompt: "v27-already-executed", chatId: 100, threadId: 7, chatType: "private", userId: 42,
    });
    expect(setup.claimNextPendingMsg(lock7)?.id).toBe(activeId);
    setup.insertRun("v27-active-run", { surfaceIdentity: "telegram:interactive", chatKey: "100:7" }, "codex");
    const fresh7Id = setup.enqueueMsg("telegram:interactive", "100:7", {
      prompt: "fresh-queued-lane-7", chatId: 100, threadId: 7, chatType: "private", userId: 42,
    });

    // Lane 100:8 — v27 claimed task whose Run is absent/ambiguous, plus a fresh unadmitted queued message.
    const lock8 = setup.acquireLock("telegram:interactive", "100:8")!;
    const ambiguousId = setup.enqueueMsg("telegram:interactive", "100:8", {
      prompt: "v27-ambiguous-claimed", chatId: 100, threadId: 8, chatType: "private", userId: 42,
    });
    expect(setup.claimNextPendingMsg(lock8)?.id).toBe(ambiguousId);
    const fresh8Id = setup.enqueueMsg("telegram:interactive", "100:8", {
      prompt: "fresh-queued-lane-8", chatId: 100, threadId: 8, chatType: "private", userId: 42,
    });

    // Lane 100:9 — v27 queued rows with durable scheduled-occurrence and event-receipt Run links.
    const routineKey = scheduledOccurrenceKey("r1", "2026-12-03T10:00:00.000Z");
    setup.setSetting(routineKey, encodeScheduledOccurrenceEvidence("2026-12-03T10:00:00.000Z", "v27-routine-run", "running"));
    const routineRowId = setup.enqueueMsg("telegram:interactive", "100:9", {
      prompt: "v27-routine", chatId: 100, threadId: 9, chatType: "private", scheduledOccurrenceKey: routineKey,
    });
    const receipt = setup.createEventReceipt({
      event_id: "ev-1", source: "telegram", event_kind: "message", idempotency_key: "tg:1",
      received_at: "2026-12-03T10:00:00.000Z", occurred_at: "2026-12-03T10:00:00.000Z",
      payload_json: "{}", authority_scope: "telegram:interactive",
    });
    setup.insertRun("v27-receipt-run", { surfaceIdentity: "telegram:interactive", chatKey: "100:9" }, "codex");
    setup.updateRunFailed("v27-receipt-run", "interrupted");
    setup.linkEventReceiptRun(receipt.id, "v27-receipt-run");
    const receiptRowId = setup.enqueueMsg("telegram:interactive", "100:9", {
      prompt: "v27-receipt", chatId: 100, threadId: 9, chatType: "private", scheduledOccurrenceKey: `event-receipt:${receipt.id}`,
    });
    setup.close();

    emulateV27Queue(path);

    // Simulate v27 having already executed the active task's side effect before rollout containment.
    const sideEffects: Record<string, number> = {
      "v27-already-executed": 1,
      "v27-ambiguous-claimed": 1,
      "fresh-queued-lane-7": 0,
      "fresh-queued-lane-8": 0,
    };

    // Guarded rollout step 1: schema migration to v28.
    const upgraded = openDb(path, { serviceId: "telegram:interactive", runId: "v28-new-service", databaseRole: "interactive" });
    expect(upgraded.raw.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    expect(upgraded.raw.prepare("SELECT id, admitted_run_id AS run FROM pending_messages ORDER BY id").all()).toEqual([
      { id: activeId, run: "v27-active-run" },
      { id: fresh7Id, run: null },
      { id: ambiguousId, run: "legacy-claim:ambiguous" },
      { id: fresh8Id, run: null },
      { id: routineRowId, run: "v27-routine-run" },
      { id: receiptRowId, run: "v27-receipt-run" },
    ]);

    // Guarded rollout step 2: controlled rollout reconciliation (settles old Runs, resets claims, deletes locks).
    const reconciled = upgraded.reconcileControlledRollout({ reason: "interrupted_by_controlled_rollout" });
    expect(reconciled.reconciledRunIds).toEqual(["v27-active-run"]);

    // Guarded rollout step 3: upgraded v28 service starts and drains queues.
    const notices: string[] = [];
    const client = {
      capabilities: TELEGRAM_SURFACE_CAPABILITIES,
      sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
      editMessageText: vi.fn().mockResolvedValue({ ok: true }),
      sendMessage: vi.fn(async (body: any) => { notices.push(String(body.text)); return { ok: true, result: { message_id: notices.length } }; }),
    } as any;
    const engine = new BridgeEngine({
      kind: "codex", surfaceIdentity: "telegram:interactive",
      botConfig: { command: "codex", modelPreference: ["m"] },
      allowedUserIds: new Set(["42"]), executionMode: "safe",
      busyMessageMode: "augment", pollIntervalMs: 1_000, workingDir: dir,
    }, upgraded, client, {
      runProviderInvocation: vi.fn(async (_bot: string, invocation: any) => {
        const prompt = String(invocation.prompt);
        for (const key of Object.keys(sideEffects)) {
          if (prompt.includes(key)) sideEffects[key] += 1;
        }
        return { text: `done:${prompt}`, sessionId: "v28-session" };
      }),
    } as any);

    await engine.recoverPendingQueues();

    // Possibly executed v27 claimed work was NEVER replayed; unrelated unadmitted queued work ran exactly once.
    expect(sideEffects).toEqual({
      "v27-already-executed": 1,
      "v27-ambiguous-claimed": 1,
      "fresh-queued-lane-7": 1,
      "fresh-queued-lane-8": 1,
    });
    expect(upgraded.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    expect(upgraded.pendingMsgCount("telegram:interactive", "100:8")).toBe(0);
    expect(notices.filter((text) => text.includes("previously admitted request was interrupted"))).toHaveLength(4);
    upgraded.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


it("does not classify a current-schema pre-admission claim as legacy when another process opens SQLite", () => {
  const dir = mkdtempSync(join(tmpdir(), "current-claim-reopen-"));
  const path = join(dir, "interactive.sqlite");
  const owner = openDb(path);
  try {
    const lane = owner.acquireLock("telegram:interactive", "100")!;
    const id = owner.enqueueMsg("telegram:interactive", "100", { prompt: "not yet admitted", chatId: 100, chatType: "private" });
    owner.claimNextPendingMsg(lane);
    const observer = openDb(path);
    try { expect(observer.raw.prepare("SELECT admitted_run_id FROM pending_messages WHERE id = ?").get(id)).toEqual({ admitted_run_id: null }); }
    finally { observer.close(); }
  } finally { owner.close(); rmSync(dir, { recursive: true, force: true }); }
});
