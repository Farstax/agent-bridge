import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type BridgeDb } from "../src/db.js";
import {
  IDLE_UPGRADE_FENCE_KEY, readIdleUpgradeState, recoverIdleUpgrade,
  releaseIdleUpgrade, tryAdmitIdleUpgrade, reconcileContainedLegacyCapacityClaims, reconcileContainedMixedCollaboration,
  readIdleUpgradeRolesState, releaseIdleUpgradeRoles, tryAdmitIdleUpgradeRoles, recoverIdleUpgradeRoles,
} from "../src/idleUpgradeAdmission.js";
import { currentBootId } from "../src/runOwnedProcesses.js";

let dir: string;
let path: string;
let db: BridgeDb;
const identity = { surfaceIdentity: "acp:outward", chatKey: "isolated" };
const event = {
  event_id: "e", source: "health", event_kind: "red", idempotency_key: "health:e",
  received_at: "2026-01-01T00:00:00.000Z", occurred_at: "2026-01-01T00:00:00.000Z",
  payload_json: "{}", authority_scope: "health",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-idle-fence-"));
  path = join(dir, "interactive.sqlite");
  db = openDb(path);
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function admit() {
  const result = tryAdmitIdleUpgrade(path);
  expect(result.state).toBe("admitted");
  if (result.state !== "admitted") throw new Error("test fixture was not idle");
  return result.fence;
}

// A real persisted continuation, accepted by the canonical continuation parser.
function continuation(id: string, state: "pending" | "claimed" | "completed"): string {
  return JSON.stringify({
    version: 1, id, originRunId: `run-${id}`,
    surfaceIdentity: identity.surfaceIdentity, chatKey: identity.chatKey,
    provider: "claude", reason: "Verify deployment",
    requestedAt: "2026-11-13T16:00:00.000Z",
    dueAt: "2026-11-13T16:01:00.000Z",
    expiresAt: "2026-11-13T18:00:00.000Z",
    state, delivery: { chatId: "isolated", chatType: "acp" },
  });
}

describe("atomic generic idle-only upgrade admission (#1161)", () => {
  it("tells the requester's own Run apart from anyone else's by the process that started the request", () => {
    const boot = currentBootId();
    const started = (runId: string, pid: number) => db.raw.prepare(
      "INSERT INTO bridge_events (id, run_id, seq, type, timestamp, payload_json) VALUES (?, ?, 1, 'run.started', ?, ?)",
    ).run(`e-${runId}`, runId, event.received_at, JSON.stringify({ process: { pid, startTicks: "77" } }));
    const mine = [`${boot}/501/9`, `${boot}/500/77`];
    db.insertRun("initiator", identity, "claude");
    started("initiator", 500);
    expect(db.acquireLock(identity.surfaceIdentity, identity.chatKey)).toBeTruthy();
    db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, { prompt: "current turn", chatId: "isolated", chatType: "acp" });
    db.raw.prepare("UPDATE pending_messages SET state = 'claimed'").run();
    expect(readIdleUpgradeState(path)).toBe("deferred_busy");
    expect(readIdleUpgradeRolesState([path], mine)).toBe("initiator_only");
    // A reused PID, another boot, or an unrelated caller is nobody's Run.
    for (const chain of [[`${boot}/500/78`], ["00000000-0000-0000-0000-000000000000/500/77"], [`${boot}/999/77`], []]) {
      expect(readIdleUpgradeRolesState([path], chain)).toBe("deferred_busy");
    }
    expect(tryAdmitIdleUpgrade(path)).toEqual(expect.objectContaining({ state: "deferred_busy" }));

    const other = { surfaceIdentity: "acp:outward", chatKey: "someone-else" };
    db.insertRun("other", other, "claude");
    started("other", 600);
    expect(readIdleUpgradeRolesState([path], mine)).toBe("deferred_busy");
    // Two Runs in one ancestry identify neither.
    expect(readIdleUpgradeRolesState([path], [...mine, `${boot}/600/77`])).toBe("deferred_busy");
    db.raw.prepare("UPDATE bridge_runs SET status = 'done' WHERE run_id = 'other'").run();
    expect(db.acquireLock(other.surfaceIdentity, other.chatKey)).toBeTruthy();
    expect(readIdleUpgradeRolesState([path], mine)).toBe("deferred_busy");
  });

  it("serializes the idle check with older Run, queue, capacity and receipt writers", () => {
    expect(readIdleUpgradeState(path)).toBe("idle");
    const fence = admit();
    expect(readIdleUpgradeState(path)).toBe("deferred_busy");
    expect(tryAdmitIdleUpgrade(path)).toEqual({ state: "deferred_busy" });
    expect(() => db.insertRun("run", identity, "claude")).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(() => db.acquireLock(identity.surfaceIdentity, identity.chatKey)).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(() => db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, {
      prompt: "queued", chatId: "isolated", chatType: "acp",
    })).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(() => db.createEventReceipt(event)).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(() => db.acquireExecutionCapacity(2, "execution", "acq")).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(() => db.setSetting("run-continuation:v1:future", JSON.stringify({ state: "pending" })))
      .toThrow("agent_bridge_idle_maintenance_deferred_busy");
    db.setSetting("safe-configuration", "unchanged");
    expect(db.getSetting("safe-configuration")).toBe("unchanged");
    expect(releaseIdleUpgrade(path, "00000000-0000-0000-0000-000000000000")).toBe(false);
    expect(readIdleUpgradeState(path)).toBe("deferred_busy");
    expect(releaseIdleUpgrade(path, fence.token)).toBe(true);
    expect(readIdleUpgradeState(path)).toBe("idle");
    expect(db.acquireLock(identity.surfaceIdentity, identity.chatKey)).not.toBeNull();
    expect(db.raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'ab_idle_maintenance_%'").all()).toEqual([]);
  });

  it("defers pre-write SQLite contention after releasing earlier roles", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      worker.raw.exec("BEGIN IMMEDIATE");
      // The uncommitted Run must not be mistaken for an idle snapshot.
      worker.insertRun("uncommitted-run", identity, "claude");
      expect(tryAdmitIdleUpgradeRoles([workerPath, path])).toEqual({
        state: "deferred_busy", reason: "sqlite_busy",
        failure: { stage: "begin_immediate", code: "SQLITE_BUSY" },
      });
      expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeNull();
      expect(readIdleUpgradeState(path)).toBe("idle");
      expect(worker.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeNull();
      worker.raw.exec("COMMIT");
      expect(tryAdmitIdleUpgradeRoles([workerPath, path])).toEqual({ state: "deferred_busy" });
      worker.updateRunCompleted("uncommitted-run", "done", null);

      const result = tryAdmitIdleUpgradeRoles([workerPath, path]);
      expect(result.state).toBe("admitted");
      if (result.state === "admitted") expect(releaseIdleUpgradeRoles(result.roles)).toBe(true);
    } finally { worker.close(); }
  });

  it("defers while active Runs or locks are present, without installing triggers", () => {
    db.insertRun("active", identity, "claude");
    expect(tryAdmitIdleUpgrade(path).state).toBe("deferred_busy");
    expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeNull();
    db.updateRunCompleted("active", "done", null);
    const lock = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    expect(tryAdmitIdleUpgrade(path).state).toBe("deferred_busy");
    db.unlock(lock);
    expect(tryAdmitIdleUpgrade(path).state).toBe("admitted");
  });

  it("interruptActive admits over a running Run, lock and claimed wake yet still fences every new writer (#1207)", () => {
    db.insertRun("run", identity, "claude");
    expect(db.acquireLock(identity.surfaceIdentity, identity.chatKey)).not.toBeNull();
    db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("run-continuation:v1:c1", continuation("c1", "claimed"));
    expect(tryAdmitIdleUpgrade(path)).toEqual({ state: "deferred_busy" });
    // Transient dispatch/capacity states are not reconciled by a controlled rollout: they still defer.
    db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("outward-queue-reservation:x", "{}");
    expect(tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true })).toEqual({ state: "deferred_busy", reason: "outward_reservation" });
    db.raw.prepare("DELETE FROM settings WHERE key = ?").run("outward-queue-reservation:x");
    const result = tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true });
    expect(result.state).toBe("admitted");
    expect(() => db.insertRun("run-2", identity, "claude")).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(() => db.createEventReceipt(event)).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    // A second admission and a malformed marker are still refused: the option never bypasses an existing fence.
    expect(tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true })).toEqual({ state: "deferred_busy", reason: "existing_fence" });
    if (result.state === "admitted") expect(releaseIdleUpgrade(path, result.fence.token)).toBe(true);
  });

  it("admits guarded cutover even when legacy mixed-surface delivery is impossible", () => {
    const options = { interruptActive: true };
    const native = { surfaceIdentity: "telegram:interactive", sessionId: 'native:["telegram:interactive","12345"]' };
    const desk = { surfaceIdentity: "acp:outward", sessionId: "desk" };
    const receipt = (kind: string, source: typeof native, destination: typeof native, id: string) => db.createEventReceipt({
      ...event, source: "workstream-collaboration", event_kind: kind,
      event_id: id, idempotency_key: "workstream-collaboration:v1:" + id,
      payload_json: JSON.stringify({ source, destination }), authority_scope: dir,
    });
    const report = receipt("task", native, desk, "mixed-task");
    db.raw.prepare("UPDATE event_receipts SET status = 'completed' WHERE id = ?").run(report.id);
    const revokedReport = receipt("task", native, desk, "mixed-revoked-task");
    db.raw.prepare("UPDATE event_receipts SET status = 'completed' WHERE id = ?").run(revokedReport.id);
    const deskReport = receipt("task", desk, native, "mixed-desk-task");
    db.raw.prepare("UPDATE event_receipts SET status = 'completed' WHERE id = ?").run(deskReport.id);
    const wake = receipt("resume", desk, native, "mixed-wake");
    const question = receipt("question", native, desk, "mixed-question");
    db.raw.prepare("UPDATE event_receipts SET status = 'dispatching' WHERE id = ?").run(question.id);
    const delivery = db.createEventReceipt({
      ...event, source: "workstream-collaboration", event_kind: "delivery",
      event_id: "collaboration-report:" + report.id,
      idempotency_key: "workstream-collaboration:v1:" + JSON.stringify(["delivery", native.sessionId, "collaboration-report:" + report.id]),
      authority_scope: dir,
    });
    db.raw.prepare("UPDATE event_receipts SET status = 'dispatching' WHERE id = ?").run(delivery.id);
    const same = receipt("resume", native, native, "same-surface-wake");
    expect(() => db.runInTransaction(() => reconcileContainedMixedCollaboration(db, "cutover"))).toThrow("live guarded rollout transaction");
    const result = tryAdmitIdleUpgrade(path, process.pid, options);
    expect(result.state).toBe("admitted");
    expect(db.getEventReceipt(report.id)?.status).toBe("completed");
    expect(db.getEventReceipt(same.id)?.status).toBe("received");
    expect(db.getEventReceipt(wake.id)?.status).toBe("received");
    expect(db.getEventReceipt(question.id)?.status).toBe("dispatching");
    db.runInTransaction(() => reconcileContainedMixedCollaboration(db, "cutover"));
    expect(db.getEventReceipt(report.id)?.status).toBe("completed");
    expect(db.getEventReceipt(deskReport.id)?.status).toBe("completed");
    expect(db.getEventReceipt(revokedReport.id)?.status).toBe("completed");
    expect(db.getEventReceipt(wake.id)?.status).toBe("cancelled");
    expect(db.getEventReceipt(question.id)?.status).toBe("cancelled");
    expect(db.getEventReceipt(delivery.id)?.status).toBe("ambiguous");
    expect(db.getEventReceipt(same.id)?.status).toBe("received");
    const audits = () => db.raw.prepare("SELECT subject_id, after_json FROM reconciliation_audit WHERE kind = 'collaboration_cutover' ORDER BY subject_id").all() as Array<{ subject_id: string; after_json: string }>;
    expect(audits()).toHaveLength(5);
    expect(JSON.parse(audits().find(a => a.subject_id === String(report.id))!.after_json)).toMatchObject({ status: "completed", delivery: "ambiguous" });
    expect(JSON.parse(audits().find(a => a.subject_id === String(deskReport.id))!.after_json)).toMatchObject({ status: "completed", delivery: "history_read_unverified" });
    expect(JSON.parse(audits().find(a => a.subject_id === String(revokedReport.id))!.after_json)).toMatchObject({ status: "completed", delivery: "not_attempted" });
    db.runInTransaction(() => reconcileContainedMixedCollaboration(db, "cutover"));
    expect(audits()).toHaveLength(5);
    expect(() => db.createEventReceipt(event)).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    if (result.state === "admitted") expect(releaseIdleUpgrade(path, result.fence.token)).toBe(true);
  });

  it("retires only the continuation owned by a legacy mixed-surface task during contained reconciliation", () => {
    db.insertRun("run-mixed", identity, "claude");
    db.updateRunCompleted("run-mixed", "partial", null);
    const task = db.createEventReceipt({
      ...event, source: "workstream-collaboration", event_kind: "task",
      event_id: "mixed", idempotency_key: "workstream-collaboration:v1:mixed",
      payload_json: JSON.stringify({
        source: { surfaceIdentity: "telegram:interactive", sessionId: "native" },
        destination: { surfaceIdentity: identity.surfaceIdentity, sessionId: "desk" },
      }), authority_scope: dir,
    });
    db.linkEventReceiptRun(task.id, "run-mixed");
    db.setSetting("run-continuation:v1:mixed", continuation("mixed", "pending"));
    db.setSetting("run-continuation:v1:same", continuation("same", "pending"));
    const result = tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true });
    expect(result.state).toBe("admitted");
    if (result.state !== "admitted") throw new Error("cutover fence missing");
    db.runInTransaction(() => reconcileContainedMixedCollaboration(db, "cutover"));
    expect(JSON.parse(db.getSetting("run-continuation:v1:mixed")!)).toMatchObject({ state: "cancelled" });
    expect(JSON.parse(db.getSetting("run-continuation:v1:same")!)).toMatchObject({ state: "pending" });
    expect(db.getEventReceipt(task.id)?.status).toBe("cancelled");
    expect(() => db.setSetting("run-continuation:v1:same", continuation("same", "claimed")))
      .toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(releaseIdleUpgrade(path, result.fence.token)).toBe(true);
  });

  it.each(["question", "queued", "yielded", "delivery"] as const)(
    "admits an interruptible rollout over durable same-surface collaboration (%s)",
    (kind) => {
      const source = { surfaceIdentity: identity.surfaceIdentity, chatKey: "origin", sessionId: "origin-session" };
      const destination = { ...identity, sessionId: "destination-session" };
      const receipt = db.createEventReceipt({
        ...event, source: "workstream-collaboration",
        event_kind: kind === "question" || kind === "delivery" ? kind : "task",
        event_id: kind, idempotency_key: "workstream-collaboration:v1:" + kind,
        authority_scope: dir,
        payload_json: kind === "delivery" ? "{}" : JSON.stringify({ source, destination }),
      });
      expect(db.claimEventReceiptDispatch(receipt.id)).toBe(true);
      if (kind === "queued") {
        db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, {
          prompt: "accepted task", chatId: destination.sessionId, chatType: "acp",
          scheduledOccurrenceKey: "workstream-collaboration:v1:" + receipt.id,
        });
      } else if (kind === "yielded") {
        db.insertRun("run-yielded", identity, "claude");
        db.linkEventReceiptRun(receipt.id, "run-yielded");
        db.updateRunCompleted("run-yielded", "partial", null);
        db.setSetting("run-continuation:v1:yielded", continuation("yielded", "pending"));
      }
      const before = db.getEventReceipt(receipt.id);
      expect(readIdleUpgradeState(path)).toBe("deferred_busy");
      const result = tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true });
      expect(result.state).toBe("admitted");
      if (result.state !== "admitted") throw new Error("guarded rollout admission missing");
      expect(db.getEventReceipt(receipt.id)).toEqual(before);
      expect(() => db.createEventReceipt(event)).toThrow("agent_bridge_idle_maintenance_deferred_busy");
      db.runInTransaction(() => reconcileContainedMixedCollaboration(db, "cutover"));
      if (kind === "delivery") {
        expect(db.getEventReceipt(receipt.id)?.status).toBe("ambiguous");
        expect(db.raw.prepare("SELECT status, subject_id FROM reconciliation_audit WHERE kind = 'collaboration_delivery'").all())
          .toEqual([{ status: "completed", subject_id: String(receipt.id) }]);
      } else {
        expect(db.getEventReceipt(receipt.id)).toEqual(before);
        if (kind === "queued") expect(db.pendingMsgCount(identity.surfaceIdentity, identity.chatKey)).toBe(1);
        if (kind === "yielded") expect(JSON.parse(db.getSetting("run-continuation:v1:yielded")!)).toMatchObject({ state: "pending" });
      }
      expect(releaseIdleUpgrade(path, result.fence.token)).toBe(true);
    },
  );

  it("still defers an uncorrelated same-surface collaboration task claim", () => {
    const receipt = db.createEventReceipt({
      ...event, source: "workstream-collaboration", event_kind: "task",
      event_id: "unproven", idempotency_key: "workstream-collaboration:v1:unproven",
      authority_scope: dir,
      payload_json: JSON.stringify({
        source: { surfaceIdentity: identity.surfaceIdentity, chatKey: "origin", sessionId: "origin-session" },
        destination: { ...identity, sessionId: "destination-session" },
      }),
    });
    expect(db.claimEventReceiptDispatch(receipt.id)).toBe(true);
    expect(tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true }))
      .toEqual({ state: "deferred_busy", reason: "event_dispatch" });
  });

  it("preserves live capacity claims even after expiry, and ambiguous dispatch", () => {
    const options = { interruptActive: true };
    const claim = db.acquireExecutionCapacity(2, "execution", "acquisition");
    expect(claim).not.toBeNull();
    expect(tryAdmitIdleUpgrade(path, process.pid, options))
      .toEqual({ state: "deferred_busy", reason: "capacity_claim" });
    // Expiry does not establish containment of a live owner.
    db.raw.prepare("UPDATE execution_capacity_claims SET lease_expires_at = ? WHERE claim_id = ?")
      .run("invalid-expiry", claim!.claimId);
    expect(tryAdmitIdleUpgrade(path, process.pid, options))
      .toEqual({ state: "deferred_busy", reason: "capacity_claim" });
    db.raw.prepare("UPDATE execution_capacity_claims SET lease_expires_at = ? WHERE claim_id = ?")
      .run("2000-01-01T00:00:00.000Z", claim!.claimId);
    expect(tryAdmitIdleUpgrade(path, process.pid, options))
      .toEqual({ state: "deferred_busy", reason: "capacity_claim" });
    expect(db.releaseExecutionCapacity(claim!)).toBe(true);

    db.setSetting("outward-queue-reservation:test", "{}");
    expect(tryAdmitIdleUpgrade(path, process.pid, options))
      .toEqual({ state: "deferred_busy", reason: "outward_reservation" });
    db.raw.prepare("DELETE FROM settings WHERE key = ?").run("outward-queue-reservation:test");

    db.createEventReceipt(event);
    db.raw.prepare("UPDATE event_receipts SET status = 'dispatching' WHERE idempotency_key = ?")
      .run(event.idempotency_key);
    expect(tryAdmitIdleUpgrade(path, process.pid, options))
      .toEqual({ state: "deferred_busy", reason: "event_dispatch" });
    expect(db.raw.prepare("SELECT status FROM event_receipts WHERE idempotency_key = ?")
      .get(event.idempotency_key)).toMatchObject({ status: "dispatching" });
  });

  it("retains expired legacy capacity until the guarded offline reconciliation", () => {
    const claimId = "12345678-1234-4123-8123-123456789abc";
    db.raw.prepare(`INSERT INTO execution_capacity_claims
      (claim_id, service_id, run_id, acquisition_id, execution_id, acquired_at, lease_expires_at)
      VALUES (?, 'legacy-service', 'legacy-generation', 'legacy-lane', 'legacy-abandoned-run', ?, ?)`)
      .run(claimId, "2000-01-01T00:00:00.000Z", "2000-01-01T00:01:00.000Z");
    expect(db.acquireExecutionCapacity(1, "new", "new-lane")).toBeNull();
    expect(tryAdmitIdleUpgrade(path)).toEqual({ state: "deferred_busy" });
    expect(() => reconcileContainedLegacyCapacityClaims(db.raw, "test")).toThrow("live guarded rollout owner");
    const result = tryAdmitIdleUpgrade(path, process.pid, { interruptActive: true });
    expect(result.state).toBe("admitted");
    if (result.state !== "admitted") throw new Error("containment admission failed");
    expect(db.executionCapacityCount()).toBe(1);
    expect(() => db.acquireExecutionCapacity(2, "new", "new-lane")).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    // This fixture has no old writer or provider descendants. The fence must
    // remain installed throughout the same offline reconciliation used by rollout.
    reconcileContainedLegacyCapacityClaims(db.raw, "interrupted_by_controlled_rollout");
    expect(db.executionCapacityCount()).toBe(0);
    expect(db.raw.prepare("SELECT status FROM reconciliation_audit WHERE kind = 'capacity_claim' AND subject_id = ?").get(claimId))
      .toEqual({ status: "completed" });
    expect(releaseIdleUpgrade(path, result.fence.token)).toBe(true);
    expect(db.acquireExecutionCapacity(1, "new", "new-lane")).not.toBeNull();
  });

  it("preserves durable queued messages across idle admission without allowing them to execute", () => {
    const id = db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, {
      prompt: "pending", chatId: "isolated", chatType: "acp",
    });
    expect(readIdleUpgradeState(path)).toBe("idle");
    const fence = admit();
    expect(() => db.raw.prepare("UPDATE pending_messages SET state = 'claimed' WHERE id = ?").run(id))
      .toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(db.raw.prepare("SELECT state, prompt FROM pending_messages WHERE id = ?").get(id))
      .toMatchObject({ state: "queued", prompt: "pending" });
    expect(releaseIdleUpgrade(path, fence.token)).toBe(true);
    expect(db.raw.prepare("SELECT state, prompt FROM pending_messages WHERE id = ?").get(id))
      .toMatchObject({ state: "queued", prompt: "pending" });
  });

  it("permits persisted undelivered receipts but fences dispatch, and defers actual claims", () => {
    db.createEventReceipt(event);
    expect(readIdleUpgradeState(path)).toBe("idle");
    const fence = admit();
    expect(() => db.raw.prepare("UPDATE event_receipts SET status = 'dispatching' WHERE idempotency_key = ?")
      .run(event.idempotency_key)).toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(releaseIdleUpgrade(path, fence.token)).toBe(true);
    db.raw.prepare("DELETE FROM event_receipts WHERE idempotency_key = ?").run(event.idempotency_key);
    const id = db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, {
      prompt: "claimed", chatId: "isolated", chatType: "acp",
    });
    db.raw.prepare("UPDATE pending_messages SET state = 'claimed' WHERE id = ?").run(id);
    expect(tryAdmitIdleUpgrade(path).state).toBe("deferred_busy");
    db.deletePendingMsg(id);
    const key = "run-continuation:v1:delayed";
    const pending = continuation("delayed", "pending");
    db.setSetting(key, pending);
    expect(readIdleUpgradeState(path)).toBe("idle");
    const wakeFence = admit();
    expect(db.getSetting(key)).toBe(pending);
    expect(() => db.setSetting(key, continuation("delayed", "claimed")))
      .toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(() => db.insertRun("continuation-wake", identity, "claude"))
      .toThrow("agent_bridge_idle_maintenance_deferred_busy");
    expect(db.getSetting(key)).toBe(pending);
    expect(releaseIdleUpgrade(path, wakeFence.token)).toBe(true);
    db.setSetting(key, continuation("delayed", "claimed"));
    expect(tryAdmitIdleUpgrade(path)).toEqual({ state: "deferred_busy" });
    db.setSetting(key, continuation("delayed", "completed"));
    const recovered = admit();
    expect(releaseIdleUpgrade(path, recovered.token)).toBe(true);
  });

  it("admits all database roles with a dormant wake but fences a racing claim", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      const key = "run-continuation:v1:future";
      const pending = continuation("future", "pending");
      db.setSetting(key, pending);
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("idle");
      const admitted = tryAdmitIdleUpgradeRoles([path, workerPath]);
      expect(admitted.state).toBe("admitted");
      if (admitted.state !== "admitted") throw new Error("dormant continuation blocked idle cohort");
      expect(() => db.raw.prepare("UPDATE settings SET value = ? WHERE key = ?")
        .run(continuation("future", "claimed"), key))
        .toThrow("agent_bridge_idle_maintenance_deferred_busy");
      expect(() => worker.insertRun("racing-run", identity, "codex"))
        .toThrow("agent_bridge_idle_maintenance_deferred_busy");
      expect(db.getSetting(key)).toBe(pending);
      expect(releaseIdleUpgradeRoles(admitted.roles)).toBe(true);
      expect(db.getSetting(key)).toBe(pending);
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("idle");
    } finally { worker.close(); }
  });

  it("releases only after exact token; survives reopening other runtime connections", () => {
    const fence = admit();
    const other = openDb(path);
    try {
      expect(() => other.insertRun("other", identity, "codex")).toThrow("agent_bridge_idle_maintenance_deferred_busy");
      expect(releaseIdleUpgrade(path, fence.token)).toBe(true);
      expect(() => other.insertRun("other", identity, "codex")).not.toThrow();
    } finally { other.close(); }
  });

  it("requires proof of containment completion to recover an owner that exited", () => {
    const fence = admit();
    // Simulate a process that has exited: Linux PIDs cannot reach 999999999.
    db.setSetting(IDLE_UPGRADE_FENCE_KEY, JSON.stringify({ ...fence, pid: 999999999, startTicks: "1" }));
    expect(recoverIdleUpgrade(path, () => false)).toBe(false);
    expect(readIdleUpgradeState(path)).toBe("deferred_busy");
    expect(recoverIdleUpgrade(path, () => true)).toBe(true);
    expect(readIdleUpgradeState(path)).toBe("idle");
  });

  it("requires containment proof to recover a prior-boot owner even if the PID was reused", () => {
    const fence = admit();
    const oldBootId = fence.bootId === "00000000-0000-0000-0000-000000000001"
      ? "00000000-0000-0000-0000-000000000002"
      : "00000000-0000-0000-0000-000000000001";
    // Keep the live test process PID and start ticks. On reboot they can be
    // recycled: only boot identity distinguishes the original owner.
    db.setSetting(IDLE_UPGRADE_FENCE_KEY, JSON.stringify({ ...fence, bootId: oldBootId }));
    expect(recoverIdleUpgrade(path, () => false)).toBe(false);
    expect(readIdleUpgradeState(path)).toBe("deferred_busy");
    expect(recoverIdleUpgrade(path, () => true)).toBe(true);
    expect(readIdleUpgradeState(path)).toBe("idle");
  });

  it("never releases an apparently live owner based only on an external assertion", () => {
    admit();
    expect(recoverIdleUpgrade(path, () => true)).toBe(false);
    expect(readIdleUpgradeState(path)).toBe("deferred_busy");
  });

  it("fails closed on missing files, malformed markers and malformed deferred state", () => {
    const missing = join(dir, "not-created.sqlite");
    expect(readIdleUpgradeState(missing)).toBe("unknown");
    expect(tryAdmitIdleUpgrade(missing).state).toBe("unknown");
    db.setSetting(IDLE_UPGRADE_FENCE_KEY, "{}");
    expect(readIdleUpgradeState(path)).toBe("unknown");
    expect(tryAdmitIdleUpgrade(path).state).toBe("unknown");
    db.setSetting(IDLE_UPGRADE_FENCE_KEY, null);
    db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
    db.setSetting("run-continuation:v1:broken", "{not-json");
    expect(tryAdmitIdleUpgrade(path).state).toBe("unknown");
    db.raw.prepare("DELETE FROM settings WHERE key = ?").run("run-continuation:v1:broken");
    db.setSetting("run-continuation:v1:incomplete", JSON.stringify({ version: 1, state: "pending" }));
    expect(tryAdmitIdleUpgrade(path)).toEqual({ state: "unknown" });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'ab_idle_maintenance_%'").get())
      .toMatchObject({ n: 0 });
  });

  it("fails closed if cleanup after a contended role cannot release an earlier fence", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      db.raw.exec(`CREATE TRIGGER block_cleanup BEFORE DELETE ON settings
        WHEN OLD.key = '${IDLE_UPGRADE_FENCE_KEY}'
        BEGIN SELECT RAISE(ABORT, 'private cleanup detail'); END`);
      worker.raw.exec("BEGIN IMMEDIATE");
      expect(tryAdmitIdleUpgradeRoles([workerPath, path])).toEqual({
        state: "unknown", failure: { stage: "release_roles", code: "SQLITE_CONSTRAINT_TRIGGER" },
      });
      expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).not.toBeNull();
      expect(worker.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeNull();
    } finally { worker.close(); }
  });

  it("does not treat SQLite contention during commit as pre-write", () => {
    db.raw.pragma("journal_mode = DELETE");
    db.raw.exec("BEGIN");
    db.raw.prepare("SELECT * FROM settings").all();
    try {
      expect(tryAdmitIdleUpgradeRoles([path])).toEqual({
        state: "unknown", failure: { stage: "transaction", code: "SQLITE_BUSY" },
      });
    } finally { db.raw.exec("ROLLBACK"); }
    expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeNull();
  });

  it("defers a whole database cohort when another role admits work first", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      worker.insertRun("active-worker", identity, "claude");
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("deferred_busy");
      expect(tryAdmitIdleUpgradeRoles([workerPath, path], process.pid)).toEqual({ state: "deferred_busy" });
      // Acquisition of the first sorted role must have been rolled back.
      expect(readIdleUpgradeState(path)).toBe("idle");
      expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeNull();
      worker.updateRunCompleted("active-worker", "completed", null);
      const admitted = tryAdmitIdleUpgradeRoles([workerPath, path], process.pid);
      expect(admitted.state).toBe("admitted");
      if (admitted.state !== "admitted") throw new Error("failed to admit cohort");
      expect(admitted.roles.map((role) => role.dbPath)).toEqual([path, workerPath].sort());
      expect(() => db.insertRun("race-interactive", identity, "codex")).toThrow("agent_bridge_idle_maintenance_deferred_busy");
      expect(() => worker.insertRun("race-worker", identity, "codex")).toThrow("agent_bridge_idle_maintenance_deferred_busy");
      expect(releaseIdleUpgradeRoles(admitted.roles)).toBe(true);
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("idle");
      expect(() => worker.insertRun("now-admitted", identity, "codex")).not.toThrow();
    } finally { worker.close(); }
  });

  it("fails closed if a required database role is missing, duplicated or malformed", () => {
    const missing = join(dir, "missing.sqlite");
    expect(tryAdmitIdleUpgradeRoles([path, missing])).toEqual({ state: "unknown", failure: { stage: "role_inventory", code: "ENOENT" } });
    expect(tryAdmitIdleUpgradeRoles([path, path])).toMatchObject({ state: "unknown", failure: { stage: "role_inventory" } });
    expect(readIdleUpgradeRolesState([path, missing])).toBe("unknown");
    expect(readIdleUpgradeRolesState([])).toBe("unknown");
    expect(readIdleUpgradeState(path)).toBe("idle");
    expect(tryAdmitIdleUpgradeRoles([path], 999999999)).toEqual({ state: "unknown", failure: { stage: "owner", code: "UNVERIFIED" } });
  });

  it("recognises an in-flight outward reservation rather than claiming idle", () => {
    db.setSetting("outward-queue-reservation:race", "pending");
    expect(readIdleUpgradeState(path)).toBe("deferred_busy");
    expect(tryAdmitIdleUpgradeRoles([path])).toEqual({ state: "deferred_busy" });
    db.raw.prepare("DELETE FROM settings WHERE key = ?").run("outward-queue-reservation:race");
    expect(readIdleUpgradeState(path)).toBe("idle");
  });

  it("keeps an orphan fence until a trusted containment proof then resumes admission", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      const admitted = tryAdmitIdleUpgradeRoles([path, workerPath]);
      if (admitted.state !== "admitted") throw new Error("failed to admit cohort");
      for (const role of admitted.roles) {
        const owner = { ...role.fence, pid: 999999999, startTicks: "1" };
        const target = role.dbPath === path ? db : worker;
        target.setSetting(IDLE_UPGRADE_FENCE_KEY, JSON.stringify(owner));
        expect(recoverIdleUpgrade(role.dbPath, () => false)).toBe(false);
      }
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("deferred_busy");
      expect(recoverIdleUpgradeRoles([path, workerPath], () => false)).toBe(false);
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("deferred_busy");
      expect(recoverIdleUpgradeRoles([path, workerPath], () => true)).toBe(true);
      expect(recoverIdleUpgradeRoles([path, workerPath], () => true)).toBe(true);
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("idle");
      expect(() => worker.insertRun("after-recovery", identity, "claude")).not.toThrow();
    } finally { worker.close(); }
  });

  it("does not recover only the first role when another cohort owner is still alive", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      const result = tryAdmitIdleUpgradeRoles([path, workerPath]);
      if (result.state !== "admitted") throw new Error("expected idle cohort");
      const first = result.roles[0];
      const last = result.roles[1];
      const owner = { ...first.fence, pid: 999999999, startTicks: "1" };
      db.setSetting(IDLE_UPGRADE_FENCE_KEY, JSON.stringify(owner));

      // The second marker still belongs to this live process. Recovering the
      // dead first role alone would violate the all-or-none containment gate.
      expect(recoverIdleUpgradeRoles([path, workerPath], () => true)).toBe(false);
      expect(readIdleUpgradeState(path)).toBe("deferred_busy");
      expect(readIdleUpgradeState(workerPath)).toBe("deferred_busy");
      expect(() => db.insertRun("should-not-admit", identity, "claude"))
        .toThrow("agent_bridge_idle_maintenance_deferred_busy");
      expect(releaseIdleUpgrade(workerPath, last.fence.token)).toBe(true);
      expect(recoverIdleUpgradeRoles([path, workerPath], () => true)).toBe(true);
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("idle");
    } finally { worker.close(); }
  });

  it("requires exact tokens for each role and attempts remaining cleanup after a mismatch", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      const admitted = tryAdmitIdleUpgradeRoles([path, workerPath]);
      if (admitted.state !== "admitted") throw new Error("failed to admit cohort");
      const mismatched = admitted.roles.map((role) => ({
        ...role, fence: { ...role.fence, token: role.dbPath === path ? "00000000-0000-0000-0000-000000000000" : role.fence.token },
      }));
      expect(releaseIdleUpgradeRoles(mismatched)).toBe(false);
      expect(readIdleUpgradeState(workerPath)).toBe("idle");
      expect(readIdleUpgradeState(path)).toBe("deferred_busy");
      expect(releaseIdleUpgrade(path, admitted.roles.find((role) => role.dbPath === path)!.fence.token)).toBe(true);
    } finally { worker.close(); }
  });

  it("does not release either role when their valid tokens are swapped", () => {
    const workerPath = join(dir, "worker.sqlite");
    const worker = openDb(workerPath);
    try {
      const admitted = tryAdmitIdleUpgradeRoles([path, workerPath]);
      if (admitted.state !== "admitted") throw new Error("failed to admit cohort");
      const [first, second] = admitted.roles;
      expect(first.fence.token).not.toBe(second.fence.token);
      const swapped = [
        { ...first, fence: { ...first.fence, token: second.fence.token } },
        { ...second, fence: { ...second.fence, token: first.fence.token } },
      ];
      expect(releaseIdleUpgradeRoles(swapped)).toBe(false);
      expect(readIdleUpgradeState(path)).toBe("deferred_busy");
      expect(readIdleUpgradeState(workerPath)).toBe("deferred_busy");
      expect(releaseIdleUpgradeRoles(admitted.roles)).toBe(true);
      expect(readIdleUpgradeRolesState([path, workerPath])).toBe("idle");
    } finally { worker.close(); }
  });
});
