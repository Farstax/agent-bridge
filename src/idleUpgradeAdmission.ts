/**
 * Short, generic idle-only maintenance admission for one Bridge SQLite role.
 *
 * A BEGIN IMMEDIATE check and install are one serialization point with existing
 * Run/queue SQL writes. Database triggers also guard older processes that do
 * not yet know about this API. The fence remains until an exact-token release
 * or proof-based orphan recovery; its lifetime is NOT a wall-clock lease.
 *
 * Multi-role acquisition fences every existing role before service containment;
 * if any role is busy or unknown, it releases only its own partial fences.
 * This is a serial acquisition protocol, not an assertion that SQLite can
 * atomically commit transactions spanning independent database connections.
 */
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { currentBootId, readProcessStartTicks } from "./runOwnedProcesses.js";
import { hasUncontainedCapacityClaims, isCapacityClaimContained, isLegacyCapacityContainmentCandidate } from "./repositories/executionCapacityRepository.js";
import { parseRunContinuation, cancelPendingRunContinuation, OUTWARD_RUN_ACCEPTED_TURN_PREFIX } from "./runContinuation.js";
import type { BridgeDb } from "./db.js";
import { ConversationRepository } from "./repositories/conversationRepository.js";
import { conversationDirectorySettingKey } from "./conversationDirectory.js";

import { IDLE_UPGRADE_FENCE_KEY } from "./rolloutAdmissionGate.js";
export { IDLE_UPGRADE_FENCE_KEY } from "./rolloutAdmissionGate.js";
export type IdleUpgradeState = "idle" | "deferred_busy" | "unknown";
/** `initiator_only`: the sole remaining work belongs to the Run that asked for
 * this release. Only a status readback reports it; admission never does. */
export type IdleUpgradeReadState = IdleUpgradeState | "initiator_only";
export type IdleUpgradeDeferralReason =
  | "existing_fence" | "capacity_claim" | "outward_reservation"
  | "event_dispatch" | "claimed_continuation" | "sqlite_busy" | "unknown";
/**
 * `interruptActive` admits a protected release that will interrupt in-process
 * Runs: the durable fence and triggers still stop every NEW Run/claim, but
 * existing running-Run, lock, claimed-message and claimed-wake rows no longer
 * defer it (the controlled-rollout reconciliation resolves them after writer
 * containment). Transient capacity/reservation/dispatch states still defer.
 */
export interface IdleUpgradeAdmissionOptions { interruptActive?: boolean }
export interface IdleUpgradeFence {
  version: 1;
  token: string;
  pid: number;
  startTicks: string;
  /** Distinguishes the same PID/ticks after a machine restart. */
  bootId: string;
  acquiredAt: string;
}
type AdmissionFailure = {
  stage: "owner" | "role_inventory" | "open" | "begin_immediate" | "transaction" | "close" | "release_roles";
  code: string;
};
type AdmissionRefusal = { state: IdleUpgradeState; reason?: IdleUpgradeDeferralReason; failure?: AdmissionFailure };
export type IdleUpgradeAdmission = { state: "admitted"; fence: IdleUpgradeFence } | AdmissionRefusal;

function failureCode(error: unknown): string {
  // SQLite supplies a symbolic code independent of the message, SQL or path.
  if (error instanceof Database.SqliteError) return error.code;
  if (error instanceof Error && "code" in error && typeof error.code === "string"
      && ["ENOENT", "EACCES", "EPERM", "EIO"].includes(error.code)) return error.code;
  return "UNEXPECTED_ERROR";
}


const TRIGGER_PREFIX = "ab_idle_maintenance_";
/**
 * These persisted triggers cover both updated and pre-upgrade Bridge processes.
 * A trigger installation is part of the same IMMEDIATE transaction as the
 * idle check and fence marker, not an asynchronous observation followed by a
 * vulnerable second write.
 */
const GATED_TABLES = [
  ["lock", "execution_locks", "INSERT", ""],
  ["run", "bridge_runs", "INSERT", ""],
  ["message", "pending_messages", "INSERT", ""],
  ["claim", "pending_messages", "UPDATE", "NEW.state = 'claimed'"],
  ["receipt", "event_receipts", "INSERT", ""],
  ["receipt_claim", "event_receipts", "UPDATE", "NEW.status IN ('dispatching', 'run_created')"],
  ["capacity", "execution_capacity_claims", "INSERT", ""],
  ["continuation", "settings", "INSERT", "NEW.key LIKE 'run-continuation:v1:%' OR NEW.key LIKE 'outward-queue-reservation:%'"],
  ["continuation_update", "settings", "UPDATE", "NEW.key LIKE 'run-continuation:v1:%' OR NEW.key LIKE 'outward-queue-reservation:%'"],
] as const;

// Active work the controlled-rollout reconciliation (db.reconcileControlledRollout)
// explicitly handles after writers are contained: running Runs, execution locks
// and claimed queue messages. An interruptible release does not defer to these.
const INTERRUPTIBLE_QUERIES = [
  "SELECT 1 FROM bridge_runs WHERE status = 'running' LIMIT 1",
  "SELECT 1 FROM execution_locks LIMIT 1",
  "SELECT 1 FROM pending_messages WHERE state <> 'queued' LIMIT 1",
] as const;

// Legacy mixed obligations and unconfirmed deliveries are reconciled only by
// the contained release owner. Durable same-surface questions, queues and
// wakes are preserved; unrelated transient ingress still defers admission.
const mixedCollaboration = (alias: string) => `${alias}.source = 'workstream-collaboration'
  AND json_extract(${alias}.payload_json, '$.source.surfaceIdentity') <> json_extract(${alias}.payload_json, '$.destination.surfaceIdentity')`;
const mixedDeliveryKey = (alias: string) => `'workstream-collaboration:v1:' || json_array('delivery',
  json_extract(${alias}.payload_json, CASE WHEN ${alias}.event_kind = 'question' THEN '$.destination.sessionId' ELSE '$.source.sessionId' END),
  'collaboration-' || CASE WHEN ${alias}.event_kind = 'question' THEN 'question:' ELSE 'report:' END || ${alias}.id)`;
const reservationQuery = "SELECT 1 FROM settings WHERE key LIKE 'outward-queue-reservation:%' LIMIT 1";
const dispatchQuery = "SELECT 1 FROM event_receipts WHERE status IN ('dispatching', 'run_created') LIMIT 1";
const TRANSIENT_QUERIES = [
  reservationQuery,
  `SELECT 1 FROM event_receipts e WHERE e.status IN ('dispatching', 'run_created')
    AND NOT COALESCE((
      ${mixedCollaboration("e")}
      OR (e.source = 'workstream-collaboration' AND (
        -- Delivery is never replayed; the contained owner records ambiguity.
        e.event_kind = 'delivery'
        OR (json_extract(e.payload_json, '$.source.surfaceIdentity') = json_extract(e.payload_json, '$.destination.surfaceIdentity')
          AND (
            -- An unanswered question has no running dispatch or queue claim.
            (e.event_kind = 'question' AND e.status = 'dispatching' AND e.run_id IS NULL)
            OR (e.event_kind IN ('task','reply','resume') AND (
              EXISTS (SELECT 1 FROM pending_messages p
                WHERE p.scheduled_occurrence_key = 'workstream-collaboration:v1:' || e.id
                  AND p.surface = json_extract(e.payload_json, '$.destination.surfaceIdentity')
                  AND p.chat_key = json_extract(e.payload_json, '$.destination.chatKey'))
              OR (e.status = 'run_created' AND EXISTS (SELECT 1 FROM settings w
                WHERE w.key LIKE 'run-continuation:v1:%'
                  AND json_extract(w.value, '$.state') IN ('pending','claimed')
                  AND json_extract(w.value, '$.surfaceIdentity') = json_extract(e.payload_json, '$.destination.surfaceIdentity')
                  AND json_extract(w.value, '$.chatKey') = json_extract(e.payload_json, '$.destination.chatKey')
                  AND e.run_id IN (json_extract(w.value, '$.originRunId'), json_extract(w.value, '$.successorRunId'))))
            ))
          ))
      ))
    ), 0)
    LIMIT 1`,
] as const;
const ACTIVE_QUERIES = [...INTERRUPTIBLE_QUERIES, reservationQuery, dispatchQuery] as const;

function openExisting(path: string, readonly: boolean, busyTimeoutMs = 2_000): Database.Database {
  if (!path || path === ":memory:") throw new Error("a persistent existing Bridge database is required");
  const db = new Database(path, { readonly, fileMustExist: true, timeout: busyTimeoutMs });
  db.pragma("foreign_keys = ON");
  return db;
}

function parseFence(value: string | null): IdleUpgradeFence | null {
  if (!value) return null;
  try {
    const item: unknown = JSON.parse(value);
    if (!item || typeof item !== "object") return null;
    const record = item as Partial<IdleUpgradeFence>;
    return record.version === 1 && typeof record.token === "string"
      && /^[0-9a-f-]{36}$/.test(record.token)
      && Number.isSafeInteger(record.pid) && record.pid! > 0
      && typeof record.startTicks === "string" && /^\d+$/.test(record.startTicks)
      && typeof record.bootId === "string" && /^[0-9a-f-]{36}$/.test(record.bootId)
      && typeof record.acquiredAt === "string" && Number.isFinite(Date.parse(record.acquiredAt))
      ? record as IdleUpgradeFence : null;
  } catch { return null; }
}

function storedFence(db: Database.Database): { exists: boolean; fence: IdleUpgradeFence | null } {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?")
    .get(IDLE_UPGRADE_FENCE_KEY) as { value: string | null } | undefined;
  return { exists: !!row, fence: parseFence(row?.value ?? null) };
}

/**
 * Capture only unambiguous, already accepted ordinary ACP objectives inside
 * the same IMMEDIATE admission transaction, BEFORE the fence marker exists.
 * Reuse any existing agent-requested continuation; never invent a second wake.
 * No background owner, timer, database table, or mutating prompt replay.
 */
function armInterruptedWorkstreamRecovery(db: Database.Database, nowMs: number): void {
  const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outward_acp_sessions'").get();
  if (!hasSessions) return;
  const runs = db.prepare(`
    SELECT r.run_id AS runId, r.chat_id AS chatKey, r.bot AS provider, s.session_id AS sessionId
    FROM bridge_runs r JOIN outward_acp_sessions s ON s.conversation_id = r.chat_id
    WHERE r.status = 'running' AND r.outcome_status IS NULL
      AND r.surface_identity = 'acp:outward' AND s.archived_at IS NULL
  `).all() as Array<{ runId: string; chatKey: string; provider: string; sessionId: string }>;
  const conversations = new ConversationRepository(db);
  const successors = new Set<string>();
  for (const row of db.prepare("SELECT value FROM settings WHERE key LIKE 'run-continuation:v1:%'")
    .all() as Array<{ value: string }>) {
    try {
      const id = (JSON.parse(row.value) as { successorRunId?: unknown }).successorRunId;
      if (typeof id === "string" && id.length > 0) successors.add(id);
    } catch { /* Corrupt records do not authorise a successor. */ }
  }
  for (const run of runs) {
    if (successors.has(run.runId) || !run.sessionId) continue;
    if (db.prepare("SELECT 1 FROM settings WHERE key IN (?, ?) LIMIT 1")
      .get(`outward-stop-fence:${run.chatKey}`, `outward-cancel:${run.runId}`)) continue;
    const key = `run-continuation:v1:${run.runId}`;
    // Existing scheduled work must retain its original terms when a rollout
    // is deferred or aborted. The post-rollout claimant may upgrade it to a
    // recovery wake only after a completed containment audit is proven.
    if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(key)) continue;
    const turnLink = db.prepare("SELECT value FROM settings WHERE key = ?")
      .get(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + run.runId) as { value: string } | undefined;
    if (!turnLink || !/^[1-9][0-9]*$/.test(turnLink.value)) continue;
    const turnId = Number(turnLink.value);
    if (!Number.isSafeInteger(turnId)) continue;
    const turn = conversations.getAcceptedOutwardTurn(run.chatKey, run.provider, turnId);
    if (!turn || /^\/(?:stop|cancel|reset)(?:\s|$)/i.test(turn.text)) continue;
    const continuation = {
      version: 1, id: run.runId, originRunId: run.runId,
      surfaceIdentity: "acp:outward", chatKey: run.chatKey,
      provider: run.provider, reason: "Inspect accepted Workstream objective and finish only uncompleted work",
      requestedAt: new Date(nowMs).toISOString(),
      dueAt: new Date(nowMs + 10_000).toISOString(),
      expiresAt: new Date(nowMs + 2 * 60 * 60_000).toISOString(),
      state: "pending", depth: 1, outwardSessionId: run.sessionId,
      rolloutRecoveryOnly: true, recoveryOriginalTurnId: turn.id,
    };
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(key, JSON.stringify(continuation));
  }
}

interface InitiatingRun { runId: string; surface: string; chatKey: string }

/** Running Runs whose recorded provider process is one of these kernel process
 * instances (`<boot>/<pid>/<startTicks>`), which the root deployer read from the
 * requester's own ancestry. A caller cannot choose its ancestors, so this needs
 * no identity the caller asserts. */
function runsStartedBy(db: Database.Database, processes: readonly string[]): InitiatingRun[] {
  const boot = currentBootId();
  const ancestors = new Set(processes);
  const rows = db.prepare(`
    SELECT r.run_id AS runId, r.surface_identity AS surface, r.chat_id AS chatKey, e.payload_json AS payload
    FROM bridge_runs r JOIN bridge_events e ON e.run_id = r.run_id AND e.type = 'run.started'
    WHERE r.status = 'running'
  `).all() as Array<InitiatingRun & { payload: string }>;
  const matched = new Map<string, InitiatingRun>();
  for (const { payload, ...run } of rows) {
    let child: { pid?: unknown; startTicks?: unknown } | undefined;
    try { child = (JSON.parse(payload) as { process?: typeof child }).process; } catch { continue; }
    if (child && ancestors.has(`${boot}/${child.pid}/${child.startTicks}`)) matched.set(run.runId, run);
  }
  return [...matched.values()];
}

/** ACTIVE_QUERIES without the initiating Run, its chat lane and its receipt. */
function otherWorkIsActive(db: Database.Database, run: InitiatingRun): boolean {
  const lane = [run.surface, run.chatKey];
  return !!(db.prepare("SELECT 1 FROM bridge_runs WHERE status = 'running' AND run_id <> ? LIMIT 1").get(run.runId)
    ?? db.prepare("SELECT 1 FROM execution_locks WHERE NOT (surface = ? AND chat_key = ?) LIMIT 1").get(...lane)
    ?? db.prepare("SELECT 1 FROM pending_messages WHERE state <> 'queued' AND NOT (surface = ? AND chat_key = ?) LIMIT 1").get(...lane)
    ?? db.prepare(reservationQuery).get()
    ?? db.prepare(`${dispatchQuery.replace(" LIMIT 1", "")} AND COALESCE(run_id, '') <> ? LIMIT 1`).get(run.runId));
}

function idleState(db: Database.Database, options: IdleUpgradeAdmissionOptions = {}, initiator?: InitiatingRun): IdleUpgradeState {
  const marker = storedFence(db);
  if (marker.exists) return marker.fence ? "deferred_busy" : "unknown";
  if (hasUncontainedCapacityClaims(db, options.interruptActive === true, initiator?.runId)) return "deferred_busy";
  if (initiator) {
    if (otherWorkIsActive(db, initiator)) return "deferred_busy";
  } else {
    for (const sql of options.interruptActive ? TRANSIENT_QUERIES : ACTIVE_QUERIES) if (db.prepare(sql).get()) return "deferred_busy";
  }
  const continuationRows = db.prepare(
    "SELECT value FROM settings WHERE key LIKE 'run-continuation:v1:%'",
  ).all() as Array<{ value: string | null }>;
  for (const { value } of continuationRows) {
    try {
      if (!value) return "unknown";
      const continuation: unknown = JSON.parse(value);
      if (!continuation || typeof continuation !== "object") return "unknown";
      const state = (continuation as { state?: unknown }).state;
      // A pending wake is dormant durable work, like a queued message. The
      // atomic fence below prevents it being claimed or starting during rollout.
      if (state === "pending") {
        // Only a valid dormant record can be exempted from upgrade admission.
        if (!parseRunContinuation(value)) return "unknown";
        continue;
      }
      if (state === "claimed") {
        const wake = continuation as { claimRunId?: unknown; successorRunId?: unknown };
        if (options.interruptActive || (initiator && wake.successorRunId === initiator.runId)) continue;
        return "deferred_busy";
      }
      if (!["completed", "failed", "expired", "cancelled"].includes(String(state))) return "unknown";
    } catch { return "unknown"; }
  }
  return "idle";
}

/**
 * The janitor must preserve dormant work, unlike rollout. Use the same
 * durable Run/queue/lane owners inside the existing IMMEDIATE transaction,
 * scoped to the directory's persisted identity. An unrelated idle/active
 * Workstream must not prevent reclaiming this one.
 */
export function canReapConversationArtifacts(db: Database.Database, directoryKey: string, protectRecentRuns = false): boolean {
  if (!db.inTransaction || storedFence(db).exists) return false;
  // Reservations and receipts can precede a durable lane identity. Preserve
  // all candidates during these short, ambiguous ingress transitions.
  if (db.prepare("SELECT 1 FROM settings WHERE key LIKE 'outward-queue-reservation:%' AND value IS NOT NULL LIMIT 1").get()) return false;
  // A linked receipt or capacity claim has a durable Run owner. Unlinked
  // or malformed ownership remains ambiguous and defers all cleanup, but an
  // unlinked receipt is a short ingress transition: beyond a day it is stuck,
  // and must not stall every directory indefinitely (#1433).
  const ingress = db.prepare(`
    SELECT r.surface_identity AS surfaceIdentity, r.chat_id AS chatKey,
      julianday(e.received_at) < julianday('now', '-1 day') AS stale
      FROM event_receipts e LEFT JOIN bridge_runs r ON r.run_id = e.run_id
      WHERE e.status IN ('dispatching', 'run_created')
  `).all() as Array<{ surfaceIdentity: string | null; chatKey: string | null; stale?: number | null }>;
  const capacity = db.prepare(`SELECT c.claim_id, c.execution_id, c.lease_expires_at, r.surface_identity AS surfaceIdentity, r.chat_id AS chatKey
    FROM execution_capacity_claims c LEFT JOIN bridge_runs r ON r.run_id = c.execution_id`).all() as Array<{ claim_id: string; execution_id: string; lease_expires_at: string; surfaceIdentity: string | null; chatKey: string | null }>;
  for (const lane of [...ingress, ...capacity.filter(row => !isCapacityClaimContained(db, row))]) {
    if (!lane.surfaceIdentity || !lane.chatKey) {
      if ("stale" in lane && lane.stale === 1) continue;
      return false;
    }
    if (conversationDirectorySettingKey({ surfaceIdentity: lane.surfaceIdentity, chatKey: lane.chatKey }) === directoryKey) return false;
  }
  const lanes = db.prepare(`
    SELECT surface AS surfaceIdentity, chat_key AS chatKey FROM execution_locks
    UNION SELECT surface_identity, chat_id FROM bridge_runs WHERE status = 'running'
      OR (? AND COALESCE(julianday(COALESCE(ended_at, started_at)), julianday('now')) >= julianday('now', '-3 days'))
    UNION SELECT surface, chat_key FROM pending_messages
  `).all(protectRecentRuns ? 1 : 0) as Array<{ surfaceIdentity: string | null; chatKey: string | null }>;
  for (const lane of lanes) {
    if (!lane.surfaceIdentity || !lane.chatKey) return false;
    if (conversationDirectorySettingKey({ surfaceIdentity: lane.surfaceIdentity, chatKey: lane.chatKey }) === directoryKey) return false;
  }
  const rows = db.prepare("SELECT value FROM settings WHERE key LIKE 'run-continuation:v1:%'")
    .all() as Array<{ value: string | null }>;
  for (const { value } of rows) {
    if (!value) return false;
    const record = parseRunContinuation(value);
    if (!record) return false;
    if (["pending", "claimed"].includes(record.state) && conversationDirectorySettingKey(record) === directoryKey) return false;
  }
  return true;
}

/** Read-only, non-sensitive explanation; never changes admission authority. */
function interruptibleDeferralReason(db: Database.Database): IdleUpgradeDeferralReason {
  const marker = storedFence(db);
  if (marker.exists) return marker.fence ? "existing_fence" : "unknown";
  if (hasUncontainedCapacityClaims(db, true)) return "capacity_claim";
  const reasons = ["outward_reservation", "event_dispatch"] as const;
  for (let i = 0; i < TRANSIENT_QUERIES.length; i++) {
    if (db.prepare(TRANSIENT_QUERIES[i]).get()) return reasons[i];
  }
  return "unknown";
}

function installGuard(db: Database.Database): void {
  for (const [name, table, event, predicate] of GATED_TABLES) {
    const condition = predicate ? `(${predicate}) AND ` : "";
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${TRIGGER_PREFIX}${name}
      BEFORE ${event} ON ${table}
      WHEN ${condition}EXISTS(SELECT 1 FROM settings WHERE key = '${IDLE_UPGRADE_FENCE_KEY}')
      BEGIN SELECT RAISE(ABORT, 'agent_bridge_idle_maintenance_deferred_busy'); END`);
  }
}

function uninstallGuard(db: Database.Database): void {
  for (const [name] of GATED_TABLES) db.exec(`DROP TRIGGER IF EXISTS ${TRIGGER_PREFIX}${name}`);
}

function withImmediate<T>(db: Database.Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Read-only, fail-closed status; does not create a database or migrate schema. */
export function readIdleUpgradeState(dbPath: string): IdleUpgradeState {
  return readStateSettingAside(dbPath) as IdleUpgradeState;
}

function readStateSettingAside(dbPath: string, initiator?: InitiatingRun): IdleUpgradeReadState {
  let db: Database.Database | undefined;
  try {
    db = openExisting(dbPath, true);
    const state = idleState(db);
    if (state !== "deferred_busy" || !initiator || storedFence(db).exists) return state;
    return idleState(db, {}, initiator) === "idle" ? "initiator_only" : state;
  } catch {
    return "unknown";
  } finally { db?.close(); }
}

/** The non-secret process instance recorded in a fence; never its token. */
export interface IdleUpgradeOwnerIdentity { bootId: string; pid: number; startTicks: string }
export type IdleUpgradeRoleOwner =
  | { dbPath: string; fenced: false }
  | { dbPath: string; fenced: true; owner: IdleUpgradeOwnerIdentity | null };

/** Read each role's stored fence owner. Throws if any role cannot be read. */
export function readIdleUpgradeRoleOwners(dbPaths: readonly string[]): IdleUpgradeRoleOwner[] {
  return dbPaths.map((dbPath) => {
    const db = openExisting(dbPath, true);
    try {
      const { exists, fence } = storedFence(db);
      if (!exists) return { dbPath, fenced: false };
      return { dbPath, fenced: true, owner: fence && { bootId: fence.bootId, pid: fence.pid, startTicks: fence.startTicks } };
    } finally { db.close(); }
  });
}

/** Atomically install one durable owner fence, or return a retryable busy state. */
export function tryAdmitIdleUpgrade(dbPath: string, ownerPid = process.pid, options: IdleUpgradeAdmissionOptions = {}): IdleUpgradeAdmission {
  let stage: AdmissionFailure["stage"] = "owner";
  try {
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
      return { state: "unknown", failure: { stage, code: "UNVERIFIED" } };
    }
    const startTicks = readProcessStartTicks(ownerPid);
    const bootId = currentBootId();
    if (!startTicks || !bootId) return { state: "unknown", failure: { stage, code: "UNVERIFIED" } };
    stage = "open";
    const db = openExisting(dbPath, false);
    try {
      stage = "begin_immediate";
      return withImmediate(db, () => {
        stage = "transaction";
        const state = idleState(db, options);
        if (state !== "idle") return options.interruptActive && state === "deferred_busy"
          ? { state, reason: interruptibleDeferralReason(db) }
          : { state };
        const fence: IdleUpgradeFence = {
          version: 1, token: randomUUID(), pid: ownerPid,
          startTicks, bootId, acquiredAt: new Date().toISOString(),
        };
        installGuard(db);
        if (options.interruptActive) armInterruptedWorkstreamRecovery(db, Date.now());
        db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)")
          .run(IDLE_UPGRADE_FENCE_KEY, JSON.stringify(fence));
        return { state: "admitted" as const, fence };
      });
    } finally {
      try { db.close(); }
      catch (error) { stage = "close"; throw error; }
    }
  } catch (error) {
    const failure = { stage, code: failureCode(error) };
    return stage === "begin_immediate" && failure.code === "SQLITE_BUSY"
      ? { state: "deferred_busy", reason: "sqlite_busy", failure }
      : { state: "unknown", failure };
  }
}

/** Called only by the guarded rollout's offline reconciliation phase, after
 * all cohort services and SQLite writers have been stopped and verified.
 * An active fence identifies the still-live rollout owner; expiry alone
 * cannot authorize this cleanup. The outer rollout rechecks containment
 * after the offline command and rolls back on failure. */
export function reconcileContainedLegacyCapacityClaims(db: Database.Database, reason: string): void {
  const rows = db.prepare("SELECT * FROM execution_capacity_claims WHERE length(claim_id) = 36").all() as Array<{
    claim_id: string; execution_id: string; lease_expires_at: string; service_id: string; run_id: string; acquisition_id: string;
  }>;
  if (!rows.length) return;
  const { fence } = storedFence(db);
  if (!fence || fence.bootId !== currentBootId() || readProcessStartTicks(fence.pid) !== fence.startTicks) {
    throw new Error("legacy capacity reconciliation requires the live guarded rollout owner");
  }
  const now = Date.now();
  // Do not let a survivor of the old cohort or an unreadable process table
  // become a reclaimed slot, even under the rollout fence.
  if (rows.some(row => !isLegacyCapacityContainmentCandidate(db, row, now))) {
    throw new Error("legacy capacity claim containment is unproven");
  }
  const at = new Date(now).toISOString();
  db.transaction(() => {
    if (storedFence(db).fence?.token !== fence.token) throw new Error("rollout fence changed");
    for (const row of rows) {
      const removed = db.prepare(`DELETE FROM execution_capacity_claims WHERE claim_id = ? AND service_id = ?
        AND run_id = ? AND acquisition_id = ? AND execution_id = ? AND lease_expires_at = ?`)
        .run(row.claim_id, row.service_id, row.run_id, row.acquisition_id, row.execution_id, row.lease_expires_at);
      if (removed.changes !== 1) throw new Error("legacy capacity claim changed during containment");
      db.prepare(`INSERT INTO reconciliation_audit
        (id, kind, subject_id, status, reason, before_json, after_json, created_at, completed_at)
        VALUES (?, 'capacity_claim', ?, 'completed', ?, ?, ?, ?, ?)`)
        .run(randomUUID(), row.claim_id, reason, JSON.stringify(row),
          JSON.stringify({ processState: "absent", containmentState: "proven", retired: true }), at, at);
    }
  }).immediate();
}

/** Existing offline release reconciliation, after backup and writer containment.
 * Unconfirmed external delivery claims are terminal ambiguity, never replayed.
 * Preserve same-surface work and terminal results; retire mixed obligations. */
export function reconcileContainedMixedCollaboration(db: BridgeDb, reason: string): void {
  const raw = db.raw;
  const rows = raw.prepare(`SELECT e.id, e.event_kind, e.status, e.run_id, e.result_reference,
      d.id AS deliveryId, d.status AS deliveryStatus,
      json_extract(e.payload_json, CASE WHEN e.event_kind = 'question' THEN '$.destination.surfaceIdentity' ELSE '$.source.surfaceIdentity' END) AS recipient
    FROM event_receipts e LEFT JOIN event_receipts d ON d.source = 'workstream-collaboration'
      AND d.event_kind = 'delivery' AND d.authority_scope = e.authority_scope
      AND d.idempotency_key = ${mixedDeliveryKey("e")}
    WHERE ${mixedCollaboration("e")} AND e.event_kind IN ('task','reply','question','resume')
      AND NOT EXISTS (SELECT 1 FROM reconciliation_audit a WHERE a.kind = 'collaboration_cutover'
        AND a.subject_id = CAST(e.id AS TEXT) AND a.status = 'completed')
    ORDER BY e.id`).all() as Array<{
      id: number; event_kind: string; status: string; run_id: string | null; result_reference: string | null;
      deliveryId: number | null; deliveryStatus: string | null; recipient: string;
    }>;
  const deliveries = raw.prepare(`SELECT id, status, authority_scope FROM event_receipts
    WHERE source = 'workstream-collaboration' AND event_kind = 'delivery'
      AND status IN ('dispatching','run_created') ORDER BY id`).all() as Array<{
        id: number; status: string; authority_scope: string;
      }>;
  if (!rows.length && !deliveries.length) return;
  const { fence } = storedFence(raw);
  if (!fence || fence.bootId !== currentBootId() || readProcessStartTicks(fence.pid) !== fence.startTicks || !raw.inTransaction) {
    throw new Error("collaboration reconciliation requires the live guarded rollout transaction");
  }
  const now = Date.now();
  const at = new Date(now).toISOString();
  const disposition = "cross-surface collaboration retired by controlled rollout";
  const correlations = new Set(rows.map(row => "workstream-collaboration:v1:" + row.id));
  const runIds = new Set(rows.filter(row => row.run_id && ["received","dispatching","run_created"].includes(row.status)).map(row => row.run_id));
  if (rows.some(row => row.run_id && db.getRun(row.run_id)?.status === "running")) {
    throw new Error("mixed collaboration Run containment is unproven");
  }
  if (rows.length) {
    // Only the offline writer holds this IMMEDIATE transaction. The existing
    // cancellation owner needs the continuation UPDATE; restore its fence
    // before commit, so another connection never observes it absent.
    raw.exec(`DROP TRIGGER IF EXISTS ${TRIGGER_PREFIX}continuation_update`);
    for (const { value } of raw.prepare("SELECT value FROM settings WHERE key LIKE 'run-continuation:v1:%'").all() as Array<{ value: string }>) {
      const wake = parseRunContinuation(value);
      if (!wake || !["pending","claimed"].includes(wake.state)) continue;
      if (runIds.has(wake.originRunId) || runIds.has(wake.successorRunId ?? null) ||
          correlations.has(wake.outward?.receiptKey ?? "") ||
          (wake.retainedPendingMessageIds ?? []).some(id => {
            const row = raw.prepare("SELECT scheduled_occurrence_key AS key FROM pending_messages WHERE id = ?").get(id) as { key: string | null } | undefined;
            return correlations.has(row?.key ?? "");
          })) {
        cancelPendingRunContinuation(db, wake.id, disposition, now);
      }
    }
    installGuard(raw);
  }
  const audit = raw.prepare(`INSERT INTO reconciliation_audit
    (id, kind, subject_id, status, reason, before_json, after_json, created_at, completed_at)
    VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, ?)`);
  for (const delivery of deliveries) {
    db.finishEventReceipt(delivery.id, {
      status: "ambiguous", error_class: "native collaboration delivery unconfirmed at controlled rollout", preservePayload: true,
    });
    audit.run(randomUUID(), "collaboration_delivery", String(delivery.id), reason,
      JSON.stringify({ status: delivery.status, workspace: delivery.authority_scope }),
      JSON.stringify({ status: "ambiguous", replay: false }), at, at);
  }
  for (const row of rows) {
    const current = db.getEventReceipt(row.id)!;
    if (["received","dispatching","run_created"].includes(current.status)) {
      // A linked Run may have produced effects; never assert non-execution.
      raw.prepare("UPDATE event_receipts SET status = ?, error_class = ? WHERE id = ?")
        .run(current.run_id && row.event_kind !== "question" ? "ambiguous" : "cancelled", disposition, row.id);
    }
    if (row.deliveryId !== null && row.deliveryStatus === "received") {
      raw.prepare("UPDATE event_receipts SET status = 'ambiguous', error_class = ? WHERE id = ?")
        .run("legacy delivery unconfirmed at cutover", row.deliveryId);
    }
    const deliveryStatus = row.deliveryId === null ? null : db.getEventReceipt(row.deliveryId)?.status;
    audit.run(randomUUID(), "collaboration_cutover", String(row.id), reason,
      JSON.stringify({ kind: row.event_kind, status: row.status, runId: row.run_id, deliveryId: row.deliveryId, deliveryStatus: row.deliveryStatus }),
      JSON.stringify({ status: db.getEventReceipt(row.id)!.status, visibility: "retired",
        delivery: row.event_kind === "resume" ? "not_applicable" : row.recipient === "acp:outward" ? "history_read_unverified" : deliveryStatus ?? "not_attempted" }), at, at);
  }
}

/** Exact owner token is required, including for rollback and pre-stop failure. */
export function releaseIdleUpgrade(dbPath: string, token: string, busyTimeoutMs?: number): boolean {
  const db = openExisting(dbPath, false, busyTimeoutMs);
  try {
    return withImmediate(db, () => {
      const record = storedFence(db);
      if (!record.fence || record.fence.token !== token) return false;
      db.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      uninstallGuard(db);
      return true;
    });
  } finally { db.close(); }
}

export type IdleReleaseFailureReason = "busy_exhausted" | "token_mismatch" | "error";
export type IdleReleaseOutcome =
  | { released: true }
  | { released: false; reason: IdleReleaseFailureReason; code?: string };
export interface IdleReleaseRetryOptions {
  /** Total time spent retrying SQLITE_BUSY/SQLITE_LOCKED before giving up. */
  budgetMs?: number;
  /** Per-attempt SQLite busy timeout. */
  busyTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  sleep?: (ms: number) => void;
}
export const IDLE_RELEASE_DEFAULT_BUDGET_MS = 30_000;

function isTransientSqliteLock(error: unknown): boolean {
  return error instanceof Database.SqliteError && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(error.code);
}

function blockingSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

class TransientLockExhausted extends Error {
  constructor(readonly code: string) { super("transient SQLite lock outlasted the retry budget"); }
}

/** One retry budget shared by every SQLite operation in a release or recovery pass. */
class TransientLockRetry {
  attempts = 0;
  private readonly deadline: number;
  private backoffMs: number;
  constructor(
    budgetMs: number,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => void,
    private readonly maxBackoffMs: number,
    initialBackoffMs: number,
    private readonly jitter: (ms: number) => number = (ms) => ms,
  ) {
    this.deadline = now() + budgetMs;
    this.backoffMs = initialBackoffMs;
  }

  /** Retries SQLITE_BUSY/SQLITE_LOCKED only; every other error is rethrown at once. */
  run<T>(operation: () => T): T {
    for (;;) {
      this.attempts++;
      try { return operation(); }
      catch (error) {
        if (!isTransientSqliteLock(error)) throw error;
        const remaining = this.deadline - this.now();
        if (remaining <= 0) throw new TransientLockExhausted(failureCode(error));
        this.sleep(Math.min(this.jitter(this.backoffMs), remaining));
        this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
      }
    }
  }
}

/**
 * Exact-token release with bounded retry for SQLITE_BUSY/SQLITE_LOCKED only.
 * A token mismatch or missing fence, and any other error, fail immediately;
 * the fence is never removed except by a successful exact-token transaction.
 * Outcomes carry reason codes only, never tokens or error text.
 */
export function releaseIdleUpgradeWithRetry(dbPath: string, token: string, options: IdleReleaseRetryOptions = {}): IdleReleaseOutcome {
  const retry = new TransientLockRetry(
    options.budgetMs ?? IDLE_RELEASE_DEFAULT_BUDGET_MS, options.now ?? Date.now, options.sleep ?? blockingSleep,
    options.maxBackoffMs ?? 1_000, options.initialBackoffMs ?? 100,
  );
  try {
    return retry.run(() => releaseIdleUpgrade(dbPath, token, options.busyTimeoutMs))
      ? { released: true }
      : { released: false, reason: "token_mismatch" };
  } catch (error) {
    if (error instanceof TransientLockExhausted) return { released: false, reason: "busy_exhausted", code: error.code };
    return { released: false, reason: "error", code: failureCode(error) };
  }
}

/**
 * An upgrade owner must fence the entire known database cohort before it may
 * contain any service. There is no "idle" success for an empty/duplicate role
 * list or for missing or unreadable databases. Each BEGIN IMMEDIATE blocks
 * concurrent writes in that role; a Run winning in any not-yet-fenced role
 * forces deferral and exact-token rollback of previously acquired roles.
 */
export interface IdleUpgradeRoleFence {
  dbPath: string;
  fence: IdleUpgradeFence;
}
export type IdleUpgradeRolesAdmission = { state: "admitted"; roles: IdleUpgradeRoleFence[] } | AdmissionRefusal;

function distinctRolePaths(dbPaths: readonly string[]): string[] {
  if (dbPaths.length === 0) throw new Error("at least one database role is required");
  const paths = dbPaths.map((path) => realpathSync(path));
  if (new Set(paths).size !== paths.length) throw new Error("duplicate database role");
  return paths.sort();
}

export function readIdleUpgradeRolesState(dbPaths: readonly string[], initiatingProcesses: readonly string[] = []): IdleUpgradeReadState {
  try {
    const paths = distinctRolePaths(dbPaths);
    // Exactly one running Run across every role, or nobody is the requester.
    const requesters = initiatingProcesses.length === 0 ? [] : paths.flatMap((path) => {
      const db = openExisting(path, true);
      try { return runsStartedBy(db, initiatingProcesses).map((run) => ({ path, run })); } finally { db.close(); }
    });
    const initiator = requesters.length === 1 ? requesters[0] : undefined;
    // Only the requester's own database may set its Run and chat lane aside.
    const states = paths.map((path) => readStateSettingAside(path, initiator?.path === path ? initiator.run : undefined));
    if (states.includes("unknown")) return "unknown";
    if (states.includes("deferred_busy")) return "deferred_busy";
    return states.includes("initiator_only") ? "initiator_only" : "idle";
  } catch { return "unknown"; }
}

/** All-or-none admission. On failed partial release, return unknown (fail closed). */
export function tryAdmitIdleUpgradeRoles(dbPaths: readonly string[], ownerPid = process.pid, options: IdleUpgradeAdmissionOptions = {}): IdleUpgradeRolesAdmission {
  let paths: string[];
  try { paths = distinctRolePaths(dbPaths); }
  catch (error) {
    return { state: "unknown", failure: { stage: "role_inventory", code: failureCode(error) } };
  }

  const owned: IdleUpgradeRoleFence[] = [];
  let refusal: AdmissionRefusal = { state: "unknown", failure: { stage: "owner", code: "UNVERIFIED" } };
  for (const dbPath of paths) {
    const result = tryAdmitIdleUpgrade(dbPath, ownerPid, options);
    if (result.state !== "admitted") {
      refusal = result;
      break;
    }
    owned.push({ dbPath, fence: result.fence });
  }
  if (owned.length === paths.length) {
    // A dead/reused maintenance owner cannot receive a fresh all-roles fence.
    const ticks = readProcessStartTicks(ownerPid);
    const bootId = currentBootId();
    if (ticks && bootId && owned.every(({ fence }) => fence.startTicks === ticks && fence.bootId === bootId)) {
      return { state: "admitted", roles: owned };
    }
  }

  // Only a successful, committed exact-token release of every partial fence
  // lets the caller see the original refusal as retryable.
  const failure = releaseRoleFences(owned);
  return failure ? { state: "unknown", failure } : refusal;
}

function releaseRoleFences(roles: readonly IdleUpgradeRoleFence[]): AdmissionFailure | undefined {
  let code: string | undefined;
  for (const { dbPath, fence } of roles) {
    try {
      if (!releaseIdleUpgrade(dbPath, fence.token)) code ??= "UNVERIFIED";
    } catch (error) { code ??= failureCode(error); }
  }
  if (code) return { stage: "release_roles", code };
}

/** Token-bound release after activation, rollback or an aborted pre-stop attempt. */
export function releaseIdleUpgradeRoles(roles: readonly IdleUpgradeRoleFence[]): boolean {
  return roles.length > 0 && !releaseRoleFences(roles);
}

/**
 * PID/start-ticks can be recycled after a reboot, so an owner from an older
 * boot is conclusively dead. On this boot an unreadable /proc record is not
 * proof of death; only ESRCH is. EPERM or a transient read stays ambiguous.
 */
function fenceOwnerMayBeAlive(fence: IdleUpgradeOwnerIdentity, bootId: string): boolean {
  if (bootId !== fence.bootId) return false;
  const ticks = readProcessStartTicks(fence.pid);
  if (ticks !== null) return ticks === fence.startTicks;
  try { process.kill(fence.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/**
 * A process death alone is insufficient: an interrupted release can have
 * contained services. The caller must independently prove that the release
 * transaction/containment is finished before requesting orphan recovery.
 */
export function recoverIdleUpgrade(dbPath: string, containmentEnded: (fence: IdleUpgradeFence) => boolean, busyTimeoutMs?: number): boolean {
  const db = openExisting(dbPath, false, busyTimeoutMs);
  try {
    return withImmediate(db, () => {
      const record = storedFence(db);
      if (!record.fence) return false; // malformed owner stays unknown/fenced
      const fence = record.fence;
      const bootId = currentBootId();
      if (!bootId || fenceOwnerMayBeAlive(fence, bootId)) return false;
      if (!containmentEnded(fence)) return false;
      db.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      uninstallGuard(db);
      return true;
    });
  } finally { db.close(); }
}


/**
 * A trusted release owner may recover an abandoned cohort only after checking
 * its own service-containment transaction. Every DB is checked against the
 * original kernel process instance, never a wall-clock timeout. Unknown or
 * still-owned roles remain fenced and the aggregate result stays false.
 */
export function recoverIdleUpgradeRoles(
  dbPaths: readonly string[],
  containmentEnded: (dbPath: string, fence: IdleUpgradeFence) => boolean,
): boolean {
  let paths: string[];
  try { paths = distinctRolePaths(dbPaths); } catch { return false; }

  // Preflight the entire cohort before changing a single marker. A live owner
  // or unproved containment in one role must not open admission in another.
  const recoverable: IdleUpgradeRoleFence[] = [];
  const bootId = currentBootId();
  if (!bootId) return false;
  for (const dbPath of paths) {
    try {
      const db = openExisting(dbPath, true);
      let record: { exists: boolean; fence: IdleUpgradeFence | null };
      try { record = storedFence(db); } finally { db.close(); }
      if (!record.exists) continue;
      if (!record.fence) return false;
      const { fence } = record;
      if (fenceOwnerMayBeAlive(fence, bootId)) return false;
      if (!containmentEnded(dbPath, fence)) return false;
      recoverable.push({ dbPath, fence });
    } catch { return false; }
  }

  // Each role is re-checked under its IMMEDIATE transaction and by its exact
  // token. An intervening owner cannot be released by this recovery pass.
  let fullyRecovered = true;
  for (const { dbPath, fence } of recoverable) {
    try {
      if (!recoverIdleUpgrade(dbPath, (current) => current.token === fence.token)) fullyRecovered = false;
    } catch { fullyRecovered = false; }
  }
  return fullyRecovered;
}

export const IDLE_RECOVERY_DEFAULT_BUDGET_MS = 10 * 60_000;
export type IdleRecoveryFailureReason = "busy_exhausted" | "owner_alive" | "ownership_conflict" | "identity_invalid" | "error";
export type IdleRecoveryOutcome =
  & ({ recovered: true } | { recovered: false; reason: IdleRecoveryFailureReason; code?: string })
  & { attempts: number; elapsedMs: number };
export interface IdleRecoveryOptions {
  /** Total time spent retrying SQLITE_BUSY/SQLITE_LOCKED in this pass. */
  budgetMs?: number;
  /** Per-operation SQLite busy timeout. */
  busyTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => void;
  /** Uniform [0, 1) source for backoff jitter. */
  random?: () => number;
}

interface IdleFenceOwnerRecord { owner: IdleUpgradeOwnerIdentity; roles: string[] }

/**
 * The owner record written by the rollout at acquire time. It must be a
 * regular 0600 file owned by this process's effective user, opened without
 * following symlinks, naming one well-formed owner and distinct absolute roles.
 */
function readIdleFenceOwnerRecord(path: string): IdleFenceOwnerRecord | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || (stats.mode & 0o777) !== 0o600 || stats.uid !== process.geteuid?.()) return null;
    const item: unknown = JSON.parse(readFileSync(descriptor, "utf8"));
    if (!item || typeof item !== "object") return null;
    const { schemaVersion, owner, roles } = item as { schemaVersion?: unknown; owner?: Partial<IdleUpgradeOwnerIdentity>; roles?: unknown };
    if (schemaVersion !== 1 || !owner || typeof owner !== "object") return null;
    if (typeof owner.bootId !== "string" || !/^[0-9a-f-]{36}$/.test(owner.bootId)
        || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0
        || typeof owner.startTicks !== "string" || !/^\d+$/.test(owner.startTicks)) return null;
    if (!Array.isArray(roles) || roles.length === 0 || new Set(roles).size !== roles.length
        || roles.some((role) => typeof role !== "string" || !isAbsolute(role) || /[\0\r\n]/.test(role))) return null;
    return { owner: { bootId: owner.bootId, pid: owner.pid!, startTicks: owner.startTicks }, roles };
  } catch { return null; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

/**
 * Finish an accepted rollout's fence release after the rollout itself failed
 * to. A role is released only if its stored fence was installed by exactly the
 * recorded owner process instance, and only once that owner is dead. The whole
 * cohort is preflighted before any role changes; each release then re-checks
 * its fence by token inside its own IMMEDIATE transaction. Roles already
 * released are skipped, so a repeated pass is safe. Tokens never leave the DB.
 */
export function recoverAcceptedIdleUpgradeRoles(identityPath: string, options: IdleRecoveryOptions = {}): IdleRecoveryOutcome {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const started = now();
  const retry = new TransientLockRetry(
    options.budgetMs ?? IDLE_RECOVERY_DEFAULT_BUDGET_MS, now, options.sleep ?? blockingSleep, 5_000, 100,
    (ms) => ms / 2 + random() * (ms / 2),
  );
  const finish = (result: { recovered: true } | { recovered: false; reason: IdleRecoveryFailureReason; code?: string }): IdleRecoveryOutcome =>
    ({ ...result, attempts: retry.attempts, elapsedMs: now() - started });

  const record = readIdleFenceOwnerRecord(identityPath);
  if (!record) return finish({ recovered: false, reason: "identity_invalid" });
  const bootId = currentBootId();
  if (!bootId) return finish({ recovered: false, reason: "error", code: "UNVERIFIED" });
  const { owner } = record;
  try {
    const fenced: IdleUpgradeRoleFence[] = [];
    for (const dbPath of record.roles) {
      const stored = retry.run(() => {
        const db = openExisting(dbPath, true, options.busyTimeoutMs);
        try { return storedFence(db); } finally { db.close(); }
      });
      if (!stored.exists) continue;
      const { fence } = stored;
      if (!fence || fence.bootId !== owner.bootId || fence.pid !== owner.pid || fence.startTicks !== owner.startTicks) {
        return finish({ recovered: false, reason: "ownership_conflict" });
      }
      fenced.push({ dbPath, fence });
    }
    if (fenced.length > 0 && fenceOwnerMayBeAlive(owner, bootId)) return finish({ recovered: false, reason: "owner_alive" });
    for (const { dbPath, fence } of fenced) {
      const released = retry.run(() => recoverIdleUpgrade(dbPath, (current) => current.token === fence.token, options.busyTimeoutMs));
      // The fence changed after preflight: never guess which owner holds it now.
      if (!released) return finish({ recovered: false, reason: "ownership_conflict" });
    }
    return finish({ recovered: true });
  } catch (error) {
    if (error instanceof TransientLockExhausted) return finish({ recovered: false, reason: "busy_exhausted", code: error.code });
    return finish({ recovered: false, reason: "error", code: failureCode(error) });
  }
}
