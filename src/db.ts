import { registerRolloutAdmissionGate } from "./rolloutAdmissionGate.js";
import { deleteQueuedAttachments } from "./fileDownload.js";
/**
 * PURPOSE: SQLite database storage interface and migration definitions for Agent Bridge state.
 * INPUTS: Database file paths, chat IDs, bot types, and session tokens.
 * OUTPUTS: Active session IDs, locks, update indices, and model overrides.
 * NEIGHBORS: src/index.ts, src/bridge.ts
 * LOGIC: Executes DDL schema checks, implements migrations for new columns, and exposes parameterized CRUD operations on the SQLite backend.
 */

import { outwardEventSession, recordWorkstreamStateChange, workstreamEventFacts } from "./workstreamChangeProjection.js";
import { WorkstreamChangeLog } from "./repositories/workstreamChangeLog.js";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { LockRepository, type ExecutionLaneHandle } from "./repositories/lockRepository.js";
import { ExecutionCapacityRepository, type ExecutionCapacityClaim } from "./repositories/executionCapacityRepository.js";
export type { ExecutionLaneHandle } from "./repositories/lockRepository.js";
/** Occurrence key marking a /btw side question held for execution capacity. */
export const BTW_PENDING_OCCURRENCE_KEY = "agent-bridge:btw";
import { armInterruptedRuns } from "./interruptedRuns.js";
import { OWNER_LOST_AUDIT_REASON, OWNER_LOST_RUN_ERROR, RUN_CONTINUATION_PREFIX } from "./repositories/runContinuationRecord.js";
export { RUN_CONTINUATION_PREFIX } from "./repositories/runContinuationRecord.js";
/** Collaboration operations have independent task authority, even in augment mode. */
export const WORKSTREAM_COLLABORATION_PREFIX = "workstream-collaboration:v1:";
export const MAX_QUEUE_DEPTH = 5;

export function requiresIndependentQueueRun(key: string | null | undefined): boolean {
  return key === BTW_PENDING_OCCURRENCE_KEY
    || key?.startsWith(RUN_CONTINUATION_PREFIX) === true
    || key?.startsWith(WORKSTREAM_COLLABORATION_PREFIX) === true;
}
import { AUGMENT_FALLBACK_SETTING_PREFIX } from "./augmentFallback.js";
import { SCHEDULED_OCCURRENCE_PREFIX } from "./scheduledRunCorrelation.js";
import { RunRepository, type RunningRun } from "./repositories/runRepository.js";
import { SessionRepository } from "./repositories/sessionRepository.js";
import { AcpSessionRepository } from "./repositories/acpSessionRepository.js";
import type { AcpSessionBinding } from "./acp/sessionMap.js";
import { SettingsRepository } from "./repositories/settingsRepository.js";
import { EventReceiptRepository } from "./repositories/eventReceiptRepository.js";
import { getRunOwnedProcessState, hasLiveRecordedProvider, isOwnerProcessAbsent } from "./runOwnedProcesses.js";

export type ReconciliationContainment = "proven" | "unproven" | "ambiguous";
export type ReconciliationLockState = "absent" | "live" | "stale" | "ambiguous";

class ReconciliationLostRace extends Error {}

export interface ControlledRolloutReconciliationOptions {
  nowMs?: number;
  reason: string;
  isProcessAlive?: (runId: string) => boolean;
}


import { ConversationRepository, type AuthorizedConversationSearchScope, type ConversationTurnProvenance } from "./repositories/conversationRepository.js";
export { DEFAULT_CONTEXT_MAX_CHARS, DEFAULT_CONTEXT_RECENT_TURN_LIMIT } from "./repositories/conversationRepository.js";
import { applyMigrations, CURRENT_SCHEMA_VERSION, MigrationRequiredError, UnsupportedSchemaVersionError } from "./db/schema.js";
import { assertDatabaseForeignKeyIntegrity } from "./db/roleAssignmentsMigration.js";
import type { BotKind } from "./types.js";
import type { ConversationIdentity } from "./conversationIdentity.js";

function assertExecutionScope(surface: string, chatKey: string): void {
  if (!surface?.trim()) throw new Error("surface is required");
  if (!chatKey?.trim()) throw new Error("chatKey is required");
}

export interface DiscardedPendingMessage {
  id: number;
  state: "queued" | "claimed";
  steeredRunId: string | null;
  attachments: string[];
  scheduledOccurrenceKey: string | null;
}

export interface OpenDbOptions {
  /** Stable across configuration changes and restarts. */
  serviceId?: string;
  /** Unique to one live process generation. */
  runId?: string;
  lockLeaseMs?: number;
  /** Test-only clock injection for deterministic lease expiry. */
  clock?: () => number;
  /** Test fixtures may record another process as the lane owner. */
  ownerProcess?: string;
  /** Appliance installation identity expected by production startup. */
  installationId?: string;
  /** Fail closed when the database has no fresh-install provenance. */
  requireInstallationIdentity?: boolean;
  /** Expected provenance role for this service's database. */
  databaseRole?: string;
  /** Leave expiry cleanup to existing maintenance; reads still reject stale sessions. */
  /**
   * Full `PRAGMA foreign_key_check` before production use (default true).
   * Only transient per-connection openers of an already-managed database may
   * skip it: guarded rollout verifies integrity and foreign keys for every
   * managed database, long-lived services verify at their own startup, and
   * every runtime connection enforces foreign keys, so no runtime write can
   * introduce a violation between those boundaries.
   */
  verifyForeignKeyIntegrity?: boolean;
}

export class ExecutionLockLostError extends Error {
  constructor() { super("execution lock ownership lost"); }
}

/**
 * Thrown by openProductionDb() (Phase 4C.2, issue #135) when the database
 * file does not exist. Unlike openDb(), openProductionDb() never creates a
 * database implicitly — missing-file bootstrap is a distinct, explicitly
 * owned path (the guarded rollout helper's bootstrap mode), not an ordinary
 * startup side effect.
 */
export class DatabaseMissingError extends Error {
  constructor(dbPath: string) {
    super(`production database does not exist: ${dbPath}`);
    this.name = "DatabaseMissingError";
  }
}

/**
 * Shared post-version-check construction tail for openDb() and
 * openProductionDb() (Phase 4C.2, issue #135): WAL/foreign-key pragmas,
 * migration application, non-schema runtime maintenance, and BridgeDb
 * construction. Both callers have already validated dbPath/schemaVersion
 * before reaching here, so this never needs to reject or close raw itself.
 */
function finishOpen(raw: Database.Database, options: OpenDbOptions): BridgeDb {
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  applyMigrations(raw, undefined, options.databaseRole);

  // Retained conversation turns are source evidence. Historical summary,
  // compaction-attempt, and project-memory tables remain in the schema so #544
  // does not perform a destructive migration, but startup does not read,
  // regenerate, or prune through those retired execution paths.

  const leaseMs = options.lockLeaseMs ?? 90_000;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("lockLeaseMs must be greater than zero");
  return new BridgeDb(raw, {
    serviceId: options.serviceId ?? "diagnostic",
    runId: options.runId ?? randomUUID(),
    leaseMs,
    clock: options.clock,
    ownerProcess: options.ownerProcess,
  });
}

/** Read-only provenance proof used by strict startup and the contained
 * rollout owner. This neither opens the file nor marks first boot. */
export function assertDatabaseInstallationProvenance(
  raw: Database.Database, dbPath: string, installationId: string | undefined, databaseRole?: string,
): void {
  const expected = installationId?.trim();
  if (!expected) throw new Error("agent bridge installation identity is required");
  const get = (key: string): string | null => {
    const row = raw.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value?: string | null } | undefined;
    return row?.value ?? null;
  };
  const stored = get("agent_bridge_installation_id");
  if (!stored || stored !== expected) throw new Error("database installation provenance is missing or mismatched");
  const provenanceText = get("agent_bridge_database_provenance");
  if (!provenanceText) throw new Error("database installation provenance is missing");
  let provenance: unknown;
  try { provenance = JSON.parse(provenanceText); } catch { throw new Error("database installation provenance is malformed"); }
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) {
    throw new Error("database installation provenance is malformed");
  }
  const record = provenance as Record<string, unknown>;
  if (record.schemaVersion !== 1 || (record.source !== "fresh-install" && record.source !== "adopted-existing")
    || record.installationId !== expected || (databaseRole !== undefined && record.role !== databaseRole) || record.path !== dbPath) {
    throw new Error("database installation provenance is invalid");
  }
}

function assertProductionInstallation(raw: Database.Database, dbPath: string, options: OpenDbOptions): void {
  if (!options.requireInstallationIdentity && !options.installationId) return;
  assertDatabaseInstallationProvenance(raw, dbPath, options.installationId, options.databaseRole);
  const verified = raw.prepare("SELECT value FROM settings WHERE key = ?").get("agent_bridge_first_boot_verified") as { value?: string | null } | undefined;
  if (verified?.value) return;
  const sessionCount = Number((raw.prepare(`SELECT COUNT(*) AS n FROM bridge_state
    WHERE codex_session_id IS NOT NULL OR claude_session_id IS NOT NULL
       OR antigravity_session_id IS NOT NULL OR grok_session_id IS NOT NULL
       OR cursor_session_id IS NOT NULL`).get() as { n: number }).n);
  const runCount = Number((raw.prepare("SELECT COUNT(*) AS n FROM bridge_runs").get() as { n: number }).n);
  if (sessionCount > 0 || runCount > 0) throw new Error("first boot database already contains sessions or runs");
  raw.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run("agent_bridge_first_boot_verified", new Date().toISOString());
}

export function openDb(dbPath: string, options: OpenDbOptions = {}): BridgeDb {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const raw = new Database(dbPath);
  // Version-gate before WAL mode or any other write-affecting operation, so a
  // future, negative, or otherwise unsupported database is rejected without
  // being mutated. Mirrors the validation in applyMigrationsUpTo() so no
  // invalid version can reach WAL mode via this earlier gate.
  const schemaVersion = Number(raw.pragma("user_version", { simple: true }));
  if (!Number.isInteger(schemaVersion) || schemaVersion < 0 || schemaVersion > CURRENT_SCHEMA_VERSION) {
    raw.close();
    throw new UnsupportedSchemaVersionError(schemaVersion);
  }
  return finishOpen(raw, options);
}

/**
 * Explicit source-onboarding bootstrap (issue #696): creates or migrates the
 * source interactive database at `dbPath` so a subsequent openProductionDb()
 * call finds a current-schema database in place. Confined to db.ts because
 * openDb() is a migration-owning primitive (Phase 4C.2, issue #135) that
 * ordinary startup code must not call directly; source setup goes through
 * this dedicated bootstrap entrypoint instead.
 */
export function bootstrapSourceInteractiveDb(dbPath: string): void {
  const db = openDb(resolve(dbPath), {
    serviceId: "telegram:interactive-source-setup",
    databaseRole: "interactive",
  });
  db.raw.close();
}

/**
 * Strict, production-only opener (Phase 4C.2, issue #135). Used only by the
 * five ordinary-startup service entrypoints. Unlike openDb():
 *  - Never creates a missing file — fails closed with DatabaseMissingError.
 *  - Only accepts a database already at exactly CURRENT_SCHEMA_VERSION — a
 *    valid but behind-current (legacy/migratable) version fails closed with
 *    MigrationRequiredError instead of being auto-migrated. Schema migration
 *    on a production database is owned exclusively by the guarded rollout
 *    helper (scripts/rollout-agent-bridge.sh + scripts/rollout-db.ts).
 *  - Future/negative/non-integer versions still fail closed with the
 *    existing UnsupportedSchemaVersionError, exactly as openDb() does today.
 * All checks happen before WAL mode is enabled or any write occurs.
 *
 * The `{ fileMustExist: true }` open itself is the authoritative check —
 * there is deliberately no separate existsSync() pre-check, which would
 * leave a check-then-open race (the file could be deleted between the check
 * and the open). Missing-file translation happens in the open's own failure
 * path instead: existsSync() is consulted only after the open has already
 * failed, purely to classify the failure, not to gate it.
 */
export function openProductionDb(dbPath: string, options: OpenDbOptions = {}): BridgeDb {
  let raw: Database.Database;
  try {
    raw = new Database(dbPath, { fileMustExist: true });
  } catch (err) {
    if (dbPath !== ":memory:" && !existsSync(dbPath)) {
      throw new DatabaseMissingError(dbPath);
    }
    throw err;
  }
  const schemaVersion = Number(raw.pragma("user_version", { simple: true }));
  if (!Number.isInteger(schemaVersion) || schemaVersion < 0 || schemaVersion > CURRENT_SCHEMA_VERSION) {
    raw.close();
    throw new UnsupportedSchemaVersionError(schemaVersion);
  }
  if (schemaVersion !== CURRENT_SCHEMA_VERSION) {
    raw.close();
    throw new MigrationRequiredError(schemaVersion);
  }
  try {
    if (options.verifyForeignKeyIntegrity !== false) assertDatabaseForeignKeyIntegrity(raw);
    assertProductionInstallation(raw, dbPath, options);
  } catch (error) {
    raw.close();
    throw error;
  }
  return finishOpen(raw, options);
}

export class BridgeDb {
  readonly raw: Database.Database;
  readonly lockHeartbeatMs: number;
  private readonly sessions: SessionRepository;
  private readonly acpSessions: AcpSessionRepository;
  private readonly locks: LockRepository;
  private readonly executionCapacity: ExecutionCapacityRepository;
  private readonly settings: SettingsRepository;
  private readonly runs: RunRepository;
  private readonly eventReceipts: EventReceiptRepository;
  private readonly conversations: ConversationRepository;

  constructor(raw: Database.Database, lockOptions: {
    serviceId: string; runId: string; leaseMs: number; clock?: () => number; ownerProcess?: string;
  } = { serviceId: "diagnostic", runId: randomUUID(), leaseMs: 90_000 }) {
    registerRolloutAdmissionGate(raw);
    this.raw = raw;
    this.sessions = new SessionRepository(raw);
    this.acpSessions = new AcpSessionRepository(raw);
    this.locks = new LockRepository(raw, lockOptions);
    this.executionCapacity = new ExecutionCapacityRepository(raw, lockOptions);
    this.lockHeartbeatMs = Math.max(100, Math.floor(lockOptions.leaseMs / 3));
    this.settings = new SettingsRepository(raw);
    this.runs = new RunRepository(raw);
    this.eventReceipts = new EventReceiptRepository(raw);
    this.conversations = new ConversationRepository(raw);
  }

  /** Every durable transition reads before it writes. A deferred transaction
   * would fail at once with SQLITE_BUSY_SNAPSHOT when another surface process
   * commits in between, which the busy timeout cannot retry. */
  runInTransaction<T>(operation: () => T): T {
    return this.raw.transaction(operation).immediate();
  }

  runWithLockFence<T>(handle: ExecutionLaneHandle, operation: () => T): T {
    assertExecutionScope(handle.surface, handle.chatKey);
    return this.runInTransaction(() => {
      if (!this.locks.heartbeat(handle)) throw new ExecutionLockLostError();
      return operation();
    });
  }

  // ── Session management ───────────────────────────────────────────────────

  getSession(identity: ConversationIdentity, bot: BotKind): string | null {
    if (bot === "opencode") return null; // ACP-only; no legacy session column.
    return this.sessions.getSession(identity, bot);
  }

  setSession(identity: ConversationIdentity, bot: BotKind, sessionId: string | null): void {
    if (bot === "opencode") {
      if (sessionId !== null) throw new Error("OpenCode sessions require an ACP binding");
      return;
    }
    this.sessions.setSession(identity, bot, sessionId);
  }

  /** Run the existing seven-day session cleanup from the scheduled maintenance owner. */
  pruneExpiredSessions(): void {
    for (const bot of ["codex", "antigravity", "claude", "grok", "cursor"] as const) {
      this.raw.exec(`UPDATE bridge_state
        SET ${bot}_session_id = NULL, ${bot}_session_created_at = NULL
        WHERE ${bot}_session_created_at IS NOT NULL
          AND ${bot}_session_created_at < datetime('now', '-7 days')
          AND chat_id NOT GLOB 'workstream-task:*'`);
    }
    this.raw.exec("DELETE FROM acp_session_bindings WHERE updated_at < datetime('now', '-7 days') AND conversation_id NOT GLOB 'workstream-task:*'");
  }

  getAcpSessionBinding(identity: ConversationIdentity, providerId: string): AcpSessionBinding | null {
    return this.acpSessions.get(identity, providerId);
  }

  putAcpSessionBinding(binding: AcpSessionBinding): void {
    this.acpSessions.put(binding);
  }

  clearAcpSessionBinding(identity: ConversationIdentity, providerId: string): void {
    this.acpSessions.clear(identity, providerId);
  }

  // ── Per-chat execution lock ──────────────────────────────────────────────

  acquireLock(surface: string, chatKey: string): ExecutionLaneHandle | null {
    this.recoverLane(surface, chatKey);
    return this.locks.acquire(surface, chatKey);
  }

  /**
   * The one abandoned-lane policy for every surface and every acquirer.
   *
   * An expired lease is necessary and never sufficient. An admitted Run needs
   * proof that its exact acquiring process is dead. Detached tools may outlive
   * that process and do not own the lane. A genuinely pre-admission lapsed lane
   * remains reclaimable.
   *
   * Interrupted Runs, the dead generation's queue claims and the lock settle in
   * one transaction. An admitted row keeps its Run link, so the drainer reads
   * its terminal disposition and never replays it; unadmitted input is only
   * requeued. Returns the Runs this recovery settled.
   */
  recoverLane(surface: string, chatKey: string): RunningRun[] {
    assertExecutionScope(surface, chatKey);
    const lock = this.locks.expiredLock(surface, chatKey);
    if (!lock) return [];
    const abandoned = () => this.runs.listRunningRuns(surface).filter((run) => run.chat_id === chatKey);
    const runs = abandoned();
    const runIds = [...new Set([...runs.map(run => run.run_id), ...(lock.admitted_run_id ? [lock.admitted_run_id] : [])])];
    if (runIds.length && (!isOwnerProcessAbsent(lock.acquisition_id)
      || runIds.some(runId => hasLiveRecordedProvider(this.getEventsForRun(runId))))) return [];
    try {
      return this.runInTransaction(() => {
        const current = abandoned();
        if (current.length !== runs.length || current.some((run, index) => run.run_id !== runs[index].run_id)
          || !this.locks.releaseExact(lock)) throw new ReconciliationLostRace();
        this._auditRecovery("lock", `${surface}:${chatKey}`, lock, { released: true });
        for (const run of runs) this._settleInterruptedRun(run);
        this.raw.prepare(`
          UPDATE pending_messages SET state = 'queued', claim_run_id = NULL, claim_acquisition_id = NULL, claimed_at = NULL
          WHERE surface = ? AND chat_key = ? AND state = 'claimed' AND claim_acquisition_id = ?
        `).run(surface, chatKey, lock.acquisition_id);
        return runs;
      });
    } catch (error) {
      if (error instanceof ReconciliationLostRace) return [];
      throw error;
    }
  }

  /** Startup and supervised-worker recovery of every lane of one surface.
   * A Run is admitted and settled only under its lane, so a running Run whose
   * lane has no lock was abandoned by its owner's failed settlement. */
  recoverSurfaceLanes(surface: string): RunningRun[] {
    const recovered = this.locks.listLocks(surface).flatMap((lock) => this.recoverLane(surface, lock.chat_key));
    for (const run of this.runs.listRunningRuns(surface)) {
      if (this.locks.hasLaneLock(surface, run.chat_id)) continue;
      if (hasLiveRecordedProvider(this.getEventsForRun(run.run_id))) continue;
      const settled = this.runInTransaction(() => {
        if (this.locks.hasLaneLock(surface, run.chat_id) || this.getRun(run.run_id)?.status !== "running") return false;
        this._settleInterruptedRun(run);
        return true;
      });
      if (settled) recovered.push(run);
    }
    return recovered;
  }

  /** Lanes of a surface that another owner still holds; their recovery is retried later. */
  heldLaneKeys(surface: string): string[] {
    return this.locks.listLocks(surface).filter((lock) => lock.run_id !== this.runId).map((lock) => lock.chat_key);
  }

  /** Compatibility for a pre-atomic autonomous wake: the exact linked Run
   * may have persisted technical completion without its objective result.
   * Never correct an unrelated or cancelled Run, or recover a live provider. */
  recoverUnreconciledAutonomousRun(lane: ExecutionLaneHandle, receiptId: number, reason: string): void {
    this.runWithLockFence(lane, () => {
      const receipt = this.raw.prepare(`SELECT run_id FROM event_receipts
        WHERE id = ? AND source = 'autonomous' AND event_kind = 'goal_wake'
          AND authority_scope = 'goal-constraints-only' AND status = 'run_created'
          AND 'autonomous:' || json_extract(payload_json, '$.goalId') = ?`).get(receiptId, lane.chatKey) as { run_id: string | null } | undefined;
      if (lane.surface !== "autonomous" || !receipt) throw new Error("unreconciled autonomous wake authority lost");
      if (!receipt.run_id) return;
      const run = this.getRun(receipt.run_id);
      if (!run) return;
      const legacy = run.surface_identity === "telegram:interactive";
      if (run.chat_id !== lane.chatKey || (run.surface_identity !== lane.surface && !legacy)) {
        throw new Error("unreconciled autonomous Run authority lost");
      }
      const lock = this.locks.listLocks(lane.surface).find(item => item.chat_key === lane.chatKey);
      if (!lock || (lock.admitted_run_id !== null && (lock.admitted_run_id !== run.run_id || run.status !== "done"))
        || (legacy && this.locks.hasLaneLock(run.surface_identity, run.chat_id))) {
        throw new Error("unreconciled autonomous Run still owned");
      }
      if (run.status !== "running" && run.status !== "done") return;
      if (hasLiveRecordedProvider(this.getEventsForRun(run.run_id))) throw new Error("unreconciled autonomous provider still live");
      this._settleInterruptedRun(run, run.status, reason);
    });
  }

  private _settleInterruptedRun(run: RunningRun, expectedStatus: "running" | "done" = "running", errorMessage = OWNER_LOST_RUN_ERROR): void {
    const now = new Date().toISOString();
    const session = outwardEventSession(this, run.surface_identity, run.chat_id);
    recordWorkstreamStateChange(this, session, () => {
      // Nobody else will pick this Desk Run up, so its resume commits with its settlement.
      if (run.surface_identity === "acp:outward" && expectedStatus === "running") armInterruptedRuns(this.raw, Date.parse(now), run.run_id);
      if (!this.runs.reconcileOrphanedRun(run.run_id, now, {
        reason: OWNER_LOST_AUDIT_REASON, errorMessage,
        reconciledAt: now, processState: "absent", lockState: "absent",
      }, expectedStatus)) throw new ReconciliationLostRace();
      this.cancelCollaborationQuestions("originRunId", run.run_id);
      this._auditRecovery("run", run.run_id, { status: expectedStatus, processState: "absent", containmentState: "proven" }, { status: "failed" });
      if (session) new WorkstreamChangeLog(this.raw).append(session.cwd, {
        name: "workstream.run.failed", data: { ...workstreamEventFacts(this, session), runId: run.run_id, category: "interrupted" },
      });
    });
  }

  private _auditRecovery(kind: "lock" | "run", subjectId: string, before: unknown, after: unknown): void {
    const now = new Date().toISOString();
    this.raw.prepare(`INSERT INTO reconciliation_audit
      (id, kind, subject_id, status, reason, before_json, after_json, created_at, completed_at)
      VALUES (?, ?, ?, 'completed', 'interrupted_owner', ?, ?, ?, ?)`)
      .run(randomUUID(), kind, subjectId, JSON.stringify(before), JSON.stringify(after), now, now);
  }

  heartbeatLock(handle: ExecutionLaneHandle): boolean {
    return this.locks.heartbeat(handle);
  }

  ownsLock(handle: ExecutionLaneHandle): boolean {
    return this.locks.owns(handle);
  }

  unlock(handle: ExecutionLaneHandle): boolean {
    return this.locks.unlock(handle);
  }

  hasChatLock(chatKey: string): boolean {
    return this.locks.hasChatLock(chatKey);
  }

  hasExecutionLaneLock(surface: string, chatKey: string): boolean {
    return this.locks.hasLaneLock(surface, chatKey);
  }

  hasRunLock(runId: string): boolean {
    return this.locks.hasRunLock(runId);
  }

  get runId(): string {
    return this.locks.runId;
  }

  get lockLeaseMs(): number {
    return this.locks.leaseMs;
  }

  acquireExecutionCapacity(limit: number, executionId: string, acquisitionId: string): ExecutionCapacityClaim | null {
    return this.executionCapacity.acquire(limit, executionId, acquisitionId);
  }

  heartbeatExecutionCapacity(claim: ExecutionCapacityClaim): boolean {
    return this.executionCapacity.heartbeat(claim);
  }

  releaseExecutionCapacity(claim: ExecutionCapacityClaim): boolean {
    return this.executionCapacity.release(claim);
  }

  executionCapacityCount(): number {
    return this.executionCapacity.count();
  }

  // ── Global polling offset (per bot kind) ────────────────────────────────

  getLastUpdateId(bot: BotKind): number {
    return this.settings.getLastUpdateId(bot);
  }

  setLastUpdateId(bot: BotKind, updateId: number): void {
    this.settings.setLastUpdateId(bot, updateId);
  }

  // ── Model-override settings ──────────────────────────────────────────────

  getSetting(key: string): string | null {
    return this.settings.getSetting(key);
  }

  // ── Session failure circuit breaker ─────────────────────────────────────

  incrementFailures(identity: ConversationIdentity, bot: BotKind): number {
    return this.settings.incrementFailures(identity, bot);
  }

  resetFailures(identity: ConversationIdentity, bot: BotKind): void {
    this.settings.resetFailures(identity, bot);
  }

  getMaxConsecutiveFailures(): { bot: string; count: number }[] {
    return this.settings.getMaxConsecutiveFailures();
  }

  setSetting(key: string, value: string | null): void {
    this.settings.setSetting(key, value);
  }

  insertRun(
    runId: string,
    identity: ConversationIdentity,
    bot: string,
    lane?: ExecutionLaneHandle,
  ): void {
    if (!lane) { this.runs.insertRun(runId, identity, bot); return; }
    this.runInTransaction(() => {
      if (lane.surface !== identity.surfaceIdentity || lane.chatKey !== identity.chatKey
        || !this.locks.markAdmittedRun(lane, runId)) throw new ExecutionLockLostError();
      this.runs.insertRun(runId, identity, bot);
    });
  }

  /** Clear the exact admitted lane fence after the supervised provider settles.
   * A failed write cannot allow a successor or require a restart. */
  async settleLaneRun(lane: ExecutionLaneHandle, runId: string): Promise<void> {
    while (this.raw.open) {
      try {
        this.locks.clearAdmittedRun(lane, runId);
        return;
      } catch (error) {
        console.error(`[lane-settlement] fence clearance failed runId=${runId}`, error);
        if (!this.raw.open) return;
        await new Promise(resolve => setTimeout(resolve, this.lockHeartbeatMs));
      }
    }
  }

  getRun(runId: string): any {
    return this.runs.getRun(runId);
  }

  getLatestRunForConversation(identity: ConversationIdentity) {
    return this.runs.getLatestRunForConversation(identity);
  }

  contiguousSessionRunTelemetry(identity: ConversationIdentity, provider: string, sessionId: string) {
    return this.runs.contiguousSessionRunTelemetry(identity, provider, sessionId);
  }

  recentRunTelemetry(identity: ConversationIdentity, limit: number) {
    return this.runs.recentRunTelemetry(identity, limit);
  }

  latestRunContext(identity: ConversationIdentity, provider: BotKind, sessionId: string) {
    return this.runs.latestRunContext(identity, provider, sessionId);
  }

  listRunningRuns(surfaceIdentity?: string): RunningRun[] {
    return this.runs.listRunningRuns(surfaceIdentity);
  }

  updateRunCompleted(runId: string, text: string, sessionId: string | null): boolean {
    return this.runs.updateRunCompleted(runId, text, sessionId);
  }

  updateRunFailed(runId: string, error: string, text?: string): boolean {
    return this.runInTransaction(() => {
      if (!this.runs.updateRunFailed(runId, error, text)) return false;
      this.cancelCollaborationQuestions("originRunId", runId);
      return true;
    });
  }

  updateRunCancelled(runId: string, reason: string): boolean {
    return this.runInTransaction(() => {
      if (!this.runs.updateRunCancelled(runId, reason)) return false;
      this.cancelCollaborationQuestions("originRunId", runId);
      return true;
    });
  }

  insertEvent(runId: string, seq: number, type: string, timestamp: string, payload: any): void {
    this.runs.insertEvent(runId, seq, type, timestamp, payload);
  }

  getEventsForRun(runId: string): any[] {
    return this.runs.getEventsForRun(runId);
  }

  // ── Event receipts ───────────────────────────────────────────────────────

  createEventReceipt(input: {
    event_id: string;
    source: string;
    event_kind: string;
    idempotency_key: string;
    received_at: string;
    occurred_at: string;
    payload_json: string;
    authority_scope: string;
  }): EventReceipt {
    return this.eventReceipts.createReceipt(input);
  }

  /** True while the durable queue still owns work correlated to this key. */
  hasPendingMessageForCorrelationKey(surface: string, key: string): boolean {
    return Boolean(this.raw.prepare(
      "SELECT 1 FROM pending_messages WHERE surface = ? AND scheduled_occurrence_key = ? LIMIT 1",
    ).get(surface, key));
  }

  /** Durable queue row id correlated to `key` on `surface`, for idempotent re-submission. */
  getPendingMessageIdByCorrelationKey(surface: string, key: string): number | null {
    const row = this.raw.prepare(
      "SELECT id FROM pending_messages WHERE surface = ? AND scheduled_occurrence_key = ? ORDER BY id LIMIT 1",
    ).get(surface, key) as { id: number } | undefined;
    return row?.id ?? null;
  }

  /** One-based position of a queued row within its lane (rows ahead of it plus itself). */
  pendingMessagePosition(surface: string, chatKey: string, id: number): number {
    return Number((this.raw.prepare(
      "SELECT COUNT(*) AS n FROM pending_messages WHERE surface = ? AND chat_key = ? AND state = 'queued' AND id <= ?",
    ).get(surface, chatKey, id) as { n: number }).n);
  }

  /** Queued row counts for every lane of a surface, in one indexed read. */
  pendingMessageCounts(surface: string): Map<string, number> {
    const rows = this.raw.prepare(
      "SELECT chat_key AS chatKey, COUNT(*) AS n FROM pending_messages WHERE surface = ? AND state = 'queued' GROUP BY chat_key",
    ).all(surface) as Array<{ chatKey: string; n: number }>;
    return new Map(rows.map((row) => [row.chatKey, row.n]));
  }

  /** FIFO and live Run ownership are checked atomically with lane acquisition.
   * Only the oldest queued work or an authorised capacity successor may pass
   * earlier rows. Recovery remains the responsibility of the existing owner. */
  acquireMessageLane(surface: string, chatKey: string, allowEarlierRows = false): ExecutionLaneHandle | null {
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      if ((!allowEarlierRows && this.pendingMsgCount(surface, chatKey) > 0) ||
          this.listRunningRuns(surface).some(run => run.chat_id === chatKey)) return null;
      return this.locks.acquire(surface, chatKey);
    });
  }

  private enqueueBoundedMessage(
    surface: string, chatKey: string, msg: Parameters<BridgeDb["enqueueMsg"]>[2], maxDepth: number,
  ): { kind: "full" } | { kind: "queued"; id: number; position: number } {
    const pending = this.pendingMsgCount(surface, chatKey);
    if (pending >= maxDepth) return { kind: "full" };
    return { kind: "queued", id: this.enqueueMsg(surface, chatKey, msg), position: pending + 1 };
  }

  /** Acquire the idle lane and reserve an idempotent ACP request in one transaction. */
  acquireLaneForIdempotentRequest(
    surface: string,
    chatKey: string,
    requestKey: string,
    reservationSettingKey: string,
    receiptSettingKey: string,
    runLinkSettingKey: string,
    token: string,
  ): ExecutionLaneHandle | null {
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      if (this.queuedRequestEvidence(surface, chatKey, requestKey, receiptSettingKey, runLinkSettingKey)) return null;
      const reservation = this.getSetting(reservationSettingKey);
      const lock = this.raw.prepare(
        "SELECT 1 FROM execution_locks WHERE surface = ? AND chat_key = ? LIMIT 1",
      ).get(surface, chatKey);
      if (reservation && lock) return null;
      if (reservation) this.raw.prepare("DELETE FROM settings WHERE key = ?").run(reservationSettingKey);
      const lane = this.acquireMessageLane(surface, chatKey);
      if (!lane) return null;
      this.setSetting(reservationSettingKey, token);
      return lane;
    });
  }

  /** Interpret durable request evidence inside the caller's transaction.
   * A receipt outranks a Run link; any Run link outranks a surviving queue row.
   * A reservation is deliberately not evidence of execution. */
  queuedRequestEvidence(
    surface: string, chatKey: string, key: string, receiptSettingKey: string, runLinkSettingKey: string,
  ):
    | { kind: "receipt"; value: string }
    | { kind: "run"; status: string; runId?: string; reason?: string }
    | { kind: "existing"; id: number; position: number }
    | null {
    assertExecutionScope(surface, chatKey);
    const receipt = this.getSetting(receiptSettingKey);
    if (receipt) return { kind: "receipt", value: receipt };
    const runId = this.getSetting(runLinkSettingKey);
    if (runId) {
      const run = this.getRun(runId);
      if (!run || run.surface_identity !== surface || run.chat_id !== chatKey) {
        return { kind: "run", status: "failed", reason: run ? "run_authority_lost" : "interrupted" };
      }
      return { kind: "run", status: run.status, runId,
        ...(run.status === "failed" ? { reason: run.error ?? "interrupted" } : {}) };
    }
    const id = this.getPendingMessageIdByCorrelationKey(surface, key);
    return id === null ? null : { kind: "existing", id, position: this.pendingMessagePosition(surface, chatKey, id) };
  }

  /**
   * Atomically accept one outward busy message per correlation key. The row,
   * terminal receipt, and Run link share one SQLite transaction boundary, so
   * simultaneous ACP processes cannot both admit the same request ID.
   */
  admitQueuedMessageOnce(
    surface: string,
    chatKey: string,
    msg: { prompt: string; chatId: number | string; chatType: string; attachments?: string[]; scheduledOccurrenceKey: string },
    maxDepth: number,
    receiptSettingKey: string,
    runLinkSettingKey: string,
    reservationSettingKey: string,
    reservationToken: string,
    blocked?: "stop" | "capacity",
  ):
    | { kind: "queued"; id: number; position: number }
    | NonNullable<ReturnType<BridgeDb["queuedRequestEvidence"]>>
    | { kind: "reserved" }
    | { kind: "blocked"; reason: "stop" | "capacity" }
    | { kind: "full" } {
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      const existing = this.queuedRequestEvidence(surface, chatKey, msg.scheduledOccurrenceKey, receiptSettingKey, runLinkSettingKey);
      if (existing) return existing;
      if (blocked) return { kind: "blocked" as const, reason: blocked };
      const reservation = this.getSetting(reservationSettingKey);
      // A reservation is an in-flight owner, not evidence that a Run exists.
      // Callers must resolve it before promising the client execution started.
      if (reservation && reservation !== reservationToken) return { kind: "reserved" as const };
      const accepted = this.enqueueBoundedMessage(surface, chatKey, msg, maxDepth);
      if (accepted.kind === "queued" && reservation === reservationToken) this.raw.prepare("DELETE FROM settings WHERE key = ?").run(reservationSettingKey);
      return accepted;
    });
  }

  admitEventReceipt(input: Parameters<BridgeDb["createEventReceipt"]>[0]): { receipt: EventReceipt; created: boolean } {
    return this.eventReceipts.admitReceipt(input);
  }

  claimEventReceiptDispatch(id: number): boolean {
    return this.eventReceipts.claimDispatch(id);
  }

  releaseUnadmittedNativeDispatch(surface: string, ids: readonly number[]): boolean {
    return this.eventReceipts.releaseUnadmittedNativeDispatch(surface, ids);
  }

  cancelCollaborationQuestions(scope: "originRunId" | "taskId", id: string | number): void {
    this.eventReceipts.cancelCollaborationQuestions(scope, id);
  }

  finishEventReceipt(id: number, input: Parameters<EventReceiptRepository["finish"]>[1]): void {
    this.eventReceipts.finish(id, input);
  }

  listEventReceipts(source: string, statuses: readonly string[]): EventReceipt[] {
    return this.eventReceipts.listBySourceAndStatus(source, statuses);
  }

  pruneSettledEventReceipts(source: string, olderThanIso: string): number {
    return this.eventReceipts.pruneSettled(source, olderThanIso);
  }

  countEventReceipts(source: string, status: string): number {
    return this.eventReceipts.countBySourceAndStatus(source, status);
  }

  getEventReceipt(id: number): EventReceipt | null {
    return this.eventReceipts.getById(id);
  }

  /** A collaboration key can never name a receipt owned by another ingress. */
  getWorkstreamCollaborationReceipt(key: string): EventReceipt | null {
    if (!key.startsWith(WORKSTREAM_COLLABORATION_PREFIX)) return null;
    const suffix = key.slice(WORKSTREAM_COLLABORATION_PREFIX.length);
    const id = Number(suffix);
    if (!Number.isSafeInteger(id) || id < 1 || String(id) !== suffix) return null;
    const receipt = this.getEventReceipt(id);
    return receipt?.source === "workstream-collaboration" ? receipt : null;
  }

  getActiveWorkstreamCollaborationForRun(runId: string): EventReceipt | null {
    return this.eventReceipts.getActiveCollaborationForRun(runId);
  }

  /** Called in successor admission or fenced correlated report settlement. */
  advanceWorkstreamCollaborationRun(previousRunId: string, runId: string, completedReport = false): void {
    const receipt = this.getActiveWorkstreamCollaborationForRun(previousRunId);
    if (!receipt) return;
    const previous = this.getRun(previousRunId);
    const successor = this.getRun(runId);
    if (!this.raw.inTransaction || !previous || !successor ||
        (completedReport ? previous.status !== "done" || previous.outcome_status !== "continue" ||
          successor.status !== "done" || successor.outcome_status !== "complete" : successor.status !== "running") ||
        previous.surface_identity !== successor.surface_identity || previous.chat_id !== successor.chat_id ||
        !this.eventReceipts.advanceCollaborationRun(receipt.id, previousRunId, runId)) {
      throw new Error("collaboration successor authority lost");
    }
  }

  /** Validate a helper's exact live Run and acquisition without renewing its lease. */
  hasActiveRunFence(runId: string, provider: string, handle: ExecutionLaneHandle): boolean {
    return Boolean(this.raw.prepare(`
      SELECT 1 FROM execution_locks AS lock
      JOIN bridge_runs AS run ON run.run_id = lock.admitted_run_id
      WHERE lock.surface = ? AND lock.chat_key = ? AND lock.service_id = ?
        AND lock.run_id = ? AND lock.acquisition_id = ? AND lock.lease_expires_at > ?
        AND run.run_id = ? AND run.status = 'running' AND run.bot = ?
        AND run.surface_identity = lock.surface AND run.chat_id = lock.chat_key
    `).get(handle.surface, handle.chatKey, handle.serviceId, handle.runId, handle.acquisitionId,
      new Date().toISOString(), runId, provider));
  }

  getEventReceiptByIdempotencyKey(idempotencyKey: string): EventReceipt | null {
    return this.eventReceipts.getByIdempotencyKey(idempotencyKey);
  }

  listPendingEventReceipts(): EventReceipt[] {
    return this.eventReceipts.listPending();
  }

  linkEventReceiptRun(id: number, runId: string): void {
    this.eventReceipts.linkRun(id, runId);
  }

  recordEventReceiptResult(
    id: number,
    input: { status: "completed" | "failed" | "cancelled"; result_reference: string | null; error_class: string | null },
  ): void {
    this.eventReceipts.recordResult(id, input);
  }

  reconcileControlledRollout(options: ControlledRolloutReconciliationOptions): {
    reconciledRunIds: string[];
    releasedLockCount: number;
    requeuedClaimCount: number;
  } {
    if (!options.reason.trim()) throw new Error("reconciliation reason is required");
    const nowMs = options.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();
    const isAliveFn = options.isProcessAlive ?? ((runId: string) => getRunOwnedProcessState(runId) !== "absent");
    return this.runInTransaction(() => {
      const runs = this.runs.listRunningRuns();
      const locks = this.locks.listLocks();
      const claims = this.raw.prepare(`
        SELECT id, surface, chat_key, state, claim_run_id, claim_acquisition_id, claimed_at
        FROM pending_messages
        WHERE state = 'claimed' OR claim_run_id IS NOT NULL OR claim_acquisition_id IS NOT NULL
        ORDER BY id
      `).all() as Array<Record<string, unknown>>;
      // The offline owner must contain the entire cohort. Never retire a
      // surviving or unverified Run's claims/locks when its settlement is skipped.
      const runIds = new Set([
        ...runs.map(run => run.run_id),
        ...locks.flatMap(lock => [lock.admitted_run_id, this.getRun(lock.run_id) ? lock.run_id : null]),
        ...claims.map(claim => claim.claim_run_id),
      ].filter((id): id is string => typeof id === "string" && id.length > 0));
      const assertContained = () => {
        if ([...runIds].some(isAliveFn)) throw new Error("controlled rollout Run containment is unproven");
      };
      assertContained();
      const auditIds: string[] = [];
      for (const run of runs) {
        const auditId = randomUUID();
        auditIds.push(auditId);
        this.raw.prepare(`INSERT INTO reconciliation_audit
          (id, kind, subject_id, status, reason, before_json, created_at)
          VALUES (?, 'run', ?, 'started', ?, ?, ?)`)
          .run(auditId, run.run_id, options.reason, JSON.stringify({ status: "running", processState: "absent", containmentState: "proven" }), now);
      }
      for (const lock of locks) {
        const auditId = randomUUID();
        auditIds.push(auditId);
        this.raw.prepare(`INSERT INTO reconciliation_audit
          (id, kind, subject_id, status, reason, before_json, created_at)
          VALUES (?, 'lock', ?, 'started', ?, ?, ?)`)
          .run(auditId, `${lock.surface}:${lock.chat_key}`, options.reason, JSON.stringify(lock), now);
      }
      for (const claim of claims) {
        const auditId = randomUUID();
        auditIds.push(auditId);
        this.raw.prepare(`INSERT INTO reconciliation_audit
          (id, kind, subject_id, status, reason, before_json, created_at)
          VALUES (?, 'claim', ?, 'started', ?, ?, ?)`)
          .run(auditId, String(claim.id), options.reason, JSON.stringify(claim), now);
      }
      const reconciled: string[] = [];
      for (const run of runs) {
        if (!this.runs.reconcileOrphanedRun(run.run_id, now, {
          reason: options.reason, reconciledAt: now, processState: "absent", lockState: "absent",
        })) throw new ReconciliationLostRace();
        this.cancelCollaborationQuestions("originRunId", run.run_id);
        reconciled.push(run.run_id);
        // Reconciliation executes while the all-role idle fence is held.
        // Continuation settings are intentionally write-fenced until a
        // healthy activation or proven rollback releases that fence. Leave
        // the completed audit as durable evidence; the existing continuation
        // claimant attaches it in its own post-fence transaction.
      }
      // Recheck before retiring ownership; changed evidence rolls back the
      // entire transaction, including started audits and Run settlement.
      assertContained();
      for (const claim of claims) {
        const changed = this.raw.prepare(`
          UPDATE pending_messages
          SET state = 'queued', claim_run_id = NULL, claim_acquisition_id = NULL, claimed_at = NULL
          WHERE id = ? AND (state = 'claimed' OR claim_run_id IS NOT NULL OR claim_acquisition_id IS NOT NULL)
        `).run(claim.id).changes;
        if (changed !== 1) throw new ReconciliationLostRace();
      }
      this.raw.prepare("DELETE FROM settings WHERE key LIKE 'outward-queue-reservation:%'").run();
      for (const lock of locks) {
        const released = this.raw.prepare(`
          DELETE FROM execution_locks
          WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ?
        `).run(lock.surface, lock.chat_key, lock.service_id, lock.run_id, lock.acquisition_id).changes;
        if (released !== 1) throw new ReconciliationLostRace();
      }
      for (const auditId of auditIds) {
        this.raw.prepare(`UPDATE reconciliation_audit
          SET status = 'completed', after_json = ?, completed_at = ? WHERE id = ?`)
          .run(JSON.stringify({ reason: options.reason, reconciled: true }), now, auditId);
      }
      return { reconciledRunIds: reconciled, releasedLockCount: locks.length, requeuedClaimCount: claims.length };
    });
  }

  // ── Conversation turns ──────────────────────────────────────────────────

  getLinkedOutwardUserTurn(chatKey: string, turnId: number): { id: number; text: string } | null {
    return this.conversations.getLinkedOutwardUserTurn(chatKey, turnId);
  }


  addConvTurn(chatKey: string, role: "user" | "assistant", text: string, cli?: string, provenance?: ConversationTurnProvenance, createdAt?: string): number {
    return this.conversations.addConvTurn(chatKey, role, text, cli, provenance, createdAt);
  }

  getRecentConvTurns(
    chatKey: string,
    limit: number,
    sinceId?: number,
    surfaceIdentity?: string,
  ): Array<{ id: number; role: string; text: string; cli: string | null; created_at: string }> {
    return this.conversations.getRecentConvTurns(chatKey, limit, sinceId, surfaceIdentity);
  }

  resolveOutwardReply(chatKey: string, id: string) {
    return this.conversations.resolveOutwardReply(chatKey, id);
  }

  pruneOutwardReplySnapshots(): void {
    this.conversations.pruneOutwardReplySnapshots();
  }

  getOutwardReplay(chatKey: string, limit: number) {
    return this.conversations.getOutwardReplay(chatKey, limit);
  }

  getConvHistoryPage(chatKey: string, limit: number, beforeId?: number, surfaceIdentity?: string) {
    return this.conversations.getConvHistoryPage(chatKey, limit, beforeId, surfaceIdentity);
  }

  buildConvContext(chatKey: string, maxChars?: number, surfaceIdentity?: string): string {
    return this.conversations.buildConvContext(chatKey, maxChars, surfaceIdentity);
  }

  // ── Pending messages ────────────────────────────────────────────────────

  pendingMsgCount(surface: string, chatKey: string): number {
    assertExecutionScope(surface, chatKey);
    const row = this.raw
      .prepare(`SELECT COUNT(*) AS n FROM pending_messages WHERE surface = ? AND chat_key = ?`)
      .get(surface, chatKey) as { n: number };
    return row.n;
  }

  pendingMsgQueuedCount(surface: string, chatKey: string): number {
    assertExecutionScope(surface, chatKey);
    const row = this.raw.prepare(
      "SELECT COUNT(*) AS n FROM pending_messages WHERE surface = ? AND chat_key = ? AND state = 'queued'",
    ).get(surface, chatKey) as { n: number };
    return row.n;
  }

  enqueueMsg(
    surface: string,
    chatKey: string,
    msg: { prompt: string; chatId: number | string; threadId?: number | string; chatType: string; userId?: number | string; attachments?: string[]; scheduledOccurrenceKey?: string },
  ): number {
    assertExecutionScope(surface, chatKey);
    return Number(this.raw
      .prepare(
        `INSERT INTO pending_messages (surface, chat_key, prompt, chat_id, thread_id, chat_type, user_id, attachments_json, scheduled_occurrence_key)
         VALUES (bridge_admit(?), ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(surface, chatKey, msg.prompt, msg.chatId, msg.threadId ?? null, msg.chatType, msg.userId ?? null, JSON.stringify(msg.attachments ?? []), msg.scheduledOccurrenceKey ?? null).lastInsertRowid);
  }

  /** Amend an accepted queued input under the exact live lane owner. */
  attachAugmentContext(handle: ExecutionLaneHandle, id: number, activePrompt: string, attachments: readonly string[]): boolean {
    assertExecutionScope(handle.surface, handle.chatKey);
    return this.runInTransaction(() => {
      if (!this.ownsLock(handle)) return false;
      const row = this.raw.prepare("SELECT scheduled_occurrence_key AS key FROM pending_messages WHERE id = ?")
        .get(id) as { key: string | null } | undefined;
      if (!row || requiresIndependentQueueRun(row.key) || row.key?.startsWith(SCHEDULED_OCCURRENCE_PREFIX)) return false;
      const update = this.raw.prepare(`
        UPDATE pending_messages SET attachments_json = ?
        WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'queued'
          AND claim_run_id IS NULL AND claim_acquisition_id IS NULL
          AND admitted_run_id IS NULL AND steered_run_id IS NULL
      `).run(JSON.stringify(attachments), id, handle.surface, handle.chatKey);
      if (update.changes !== 1) return false;
      this.setSetting(`${AUGMENT_FALLBACK_SETTING_PREFIX}${id}`, JSON.stringify({ activePrompt }));
      return true;
    });
  }

  getAugmentContext(id: number): { activePrompt: string } | null {
    const value = this.getSetting(`${AUGMENT_FALLBACK_SETTING_PREFIX}${id}`);
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as { activePrompt?: unknown };
      return typeof parsed.activePrompt === "string" ? { activePrompt: parsed.activePrompt } : null;
    } catch { return null; }
  }

  markExecutionCapacityNotified(id: number): boolean {
    return this.raw.prepare(`
      UPDATE pending_messages SET execution_capacity_notified = 1
      WHERE id = ? AND execution_capacity_notified = 0
    `).run(id).changes === 1;
  }

  dequeueMsgs(surface: string, chatKey: string): Array<{
    id: number; prompt: string; chatId: number | string; threadId: number | string | null; chatType: string; userId: number | string | null; attachments: string[]; scheduledOccurrenceKey: string | null;
  }> {
    assertExecutionScope(surface, chatKey);
    return (this.raw
      .prepare(`SELECT id, prompt, chat_id AS chatId, thread_id AS threadId, chat_type AS chatType, user_id AS userId,
                       attachments_json AS attachmentsJson, scheduled_occurrence_key AS scheduledOccurrenceKey
                FROM pending_messages WHERE surface = ? AND chat_key = ? ORDER BY id ASC`)
      .all(surface, chatKey) as any[]).map(({ attachmentsJson, ...row }) => ({ ...row, attachments: JSON.parse(attachmentsJson || "[]") }));
  }

  /**
   * Atomically remove every pending message of a lane, queued or claimed, and
   * return what was removed. This is the one primitive behind a user Stop: after
   * it commits, none of those messages can be claimed or executed, and a claimed
   * row's owner finds its claim gone before it creates a Run.
   */
  discardPendingMsgs(surface: string, chatKey: string): DiscardedPendingMessage[] {
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      const rows = (this.raw.prepare(`SELECT id, state, steered_run_id AS steeredRunId, attachments_json AS attachmentsJson, scheduled_occurrence_key AS scheduledOccurrenceKey
        FROM pending_messages WHERE surface = ? AND chat_key = ? ORDER BY id ASC`).all(surface, chatKey) as any[])
        .map(({ attachmentsJson, ...row }) => ({ ...row, attachments: JSON.parse(attachmentsJson || "[]") }));
      const removeContext = this.raw.prepare("DELETE FROM settings WHERE key = ?");
      for (const row of rows) removeContext.run(`${AUGMENT_FALLBACK_SETTING_PREFIX}${row.id}`);
      this.raw.prepare(`DELETE FROM pending_messages WHERE surface = ? AND chat_key = ?`).run(surface, chatKey);
      return rows;
    });
  }

  /** True while `handle` still owns the claim on pending row `id`. */
  ownsPendingClaim(handle: ExecutionLaneHandle, id: number): boolean {
    return Boolean(this.raw.prepare(`
      SELECT 1 FROM pending_messages
      WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'claimed' AND claim_run_id = ? AND claim_acquisition_id = ?
    `).get(id, handle.surface, handle.chatKey, handle.runId, handle.acquisitionId));
  }

  /** Bind claimed input to its admitted Run, in the same admission transaction. */
  linkPendingMsgsToRun(handle: ExecutionLaneHandle, ids: readonly number[], runId: string): void {
    if (!this.raw.inTransaction || !this.ownsLock(handle)) throw new Error("pending admission requires the lane transaction");
    const run = this.getRun(runId);
    if (!run || run.status !== "running" || run.surface_identity !== handle.surface || run.chat_id !== handle.chatKey) {
      throw new Error("pending admission Run authority lost");
    }
    const link = this.raw.prepare(`
      UPDATE pending_messages SET admitted_run_id = ?
      WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'claimed'
        AND claim_run_id = ? AND claim_acquisition_id = ? AND admitted_run_id IS NULL
      RETURNING scheduled_occurrence_key AS correlationKey, prompt
    `);
    for (const id of new Set(ids)) {
      const row = link.get(runId, id, handle.surface, handle.chatKey, handle.runId, handle.acquisitionId) as
        { correlationKey: string | null; prompt: string } | undefined;
      if (!row) throw new Error("pending admission receipt authority lost");
      if (!row.correlationKey?.startsWith(WORKSTREAM_COLLABORATION_PREFIX)) continue;
      const receipt = this.getWorkstreamCollaborationReceipt(row.correlationKey);
      if (!receipt || !["dispatching", "run_created"].includes(receipt.status)) {
        throw new Error("collaboration receipt authority lost");
      }
      const payload = JSON.parse(receipt.payload_json);
      if (payload.version !== 1 || payload.destination?.surfaceIdentity !== handle.surface ||
          payload.destination?.chatKey !== handle.chatKey || payload.prompt !== row.prompt) {
        throw new Error("collaboration destination authority lost");
      }
      if (!receipt.run_id) {
        this.linkEventReceiptRun(receipt.id, runId);
        if (this.getEventReceipt(receipt.id)?.run_id !== runId) throw new Error("collaboration Run correlation lost");
      } else {
        // Only the existing capacity transfer can release an admitted row
        // for a new Run. Carry the logical receipt with that row.
        const original = this.getRun(receipt.run_id);
        if (!original || original.status !== "failed" || original.surface_identity !== handle.surface ||
            original.chat_id !== handle.chatKey) throw new Error("collaboration receipt already admitted");
        this.advanceWorkstreamCollaborationRun(receipt.run_id, runId);
      }
    }
  }

  /** Durable admission evidence of a row this handle has claimed; null without the claim. */
  getPendingAdmission(handle: ExecutionLaneHandle, id: number): { admittedRunId: string | null; steeredRunId: string | null } | null {
    return (this.raw.prepare(`
      SELECT admitted_run_id AS admittedRunId, steered_run_id AS steeredRunId FROM pending_messages
      WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'claimed'
        AND claim_run_id = ? AND claim_acquisition_id = ?
    `).get(id, handle.surface, handle.chatKey, handle.runId, handle.acquisitionId) as { admittedRunId: string | null; steeredRunId: string | null } | undefined) ?? null;
  }

  /** Record that claimed rows are about to cross into the lane's running provider
   * turn. False when the lane, a claim or the running Run is no longer there. */
  markPendingSteered(handle: ExecutionLaneHandle, ids: readonly number[]): boolean {
    if (!this.raw.inTransaction || !this.ownsLock(handle)) return false;
    const runs = this.runs.listRunningRuns(handle.surface).filter((run) => run.chat_id === handle.chatKey);
    const readKey = this.raw.prepare("SELECT scheduled_occurrence_key AS key FROM pending_messages WHERE id = ?");
    if (runs.length !== 1 || ids.some((id) => {
      const admission = this.getPendingAdmission(handle, id);
      const row = readKey.get(id) as { key: string | null } | undefined;
      return !admission || admission.admittedRunId || admission.steeredRunId || !row || requiresIndependentQueueRun(row.key);
    })) return false;
    const mark = this.raw.prepare("UPDATE pending_messages SET steered_run_id = ? WHERE id = ?");
    for (const id of ids) mark.run(runs[0].run_id, id);
    return true;
  }

  /** Only the provider's explicit proof of non-injection may clear the mark. */
  clearPendingSteered(handle: ExecutionLaneHandle, ids: readonly number[]): void {
    const clear = this.raw.prepare(`UPDATE pending_messages SET steered_run_id = NULL
      WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'claimed' AND claim_run_id = ? AND claim_acquisition_id = ?`);
    for (const id of ids) {
      clear.run(id, handle.surface, handle.chatKey, handle.runId, handle.acquisitionId);
      this.releasePendingClaim(handle, id);
    }
  }

  /** Steering is irreversible: the claim generation suffices even if the lease lapsed. */
  retireSteeredMsgs(handle: ExecutionLaneHandle, ids: readonly number[]): void {
    const remove = this.raw.prepare(`DELETE FROM pending_messages
      WHERE id = ? AND surface = ? AND chat_key = ? AND steered_run_id IS NOT NULL AND claim_acquisition_id = ?`);
    this.runInTransaction(() => {
      for (const id of ids) {
        if (remove.run(id, handle.surface, handle.chatKey, handle.acquisitionId).changes === 1) {
          this.raw.prepare("DELETE FROM settings WHERE key = ?").run(`${AUGMENT_FALLBACK_SETTING_PREFIX}${id}`);
        }
      }
    });
  }

  /** The lane's current owner settles a Run whose previous owner never did. */
  settleInterruptedRun(handle: ExecutionLaneHandle, runId: string): void {
    if (!this.raw.inTransaction || !this.ownsLock(handle)) throw new ExecutionLockLostError();
    const run = this.getRun(runId);
    if (run?.status === "running" && run.surface_identity === handle.surface && run.chat_id === handle.chatKey) this._settleInterruptedRun(run);
  }

  hasPendingMsgForRun(runId: string): boolean {
    return Boolean(this.raw.prepare("SELECT 1 FROM pending_messages WHERE admitted_run_id = ? LIMIT 1").get(runId));
  }

  /** Only an explicit, fenced successor disposition may release an admission.
   * Generic queue recovery never clears this evidence. */
  releasePendingRunLinks(handle: ExecutionLaneHandle, ids: readonly number[], runId: string): void {
    if (!this.raw.inTransaction || !this.ownsLock(handle)) throw new Error("pending successor requires the lane transaction");
    const run = this.getRun(runId);
    if (!run || !["failed", "cancelled"].includes(run.status) || run.surface_identity !== handle.surface || run.chat_id !== handle.chatKey) {
      throw new Error("pending successor Run authority lost");
    }
    const unlink = this.raw.prepare(`
      UPDATE pending_messages SET admitted_run_id = NULL
      WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'claimed'
        AND claim_run_id = ? AND claim_acquisition_id = ? AND admitted_run_id = ?
    `);
    for (const id of new Set(ids)) {
      if (unlink.run(id, handle.surface, handle.chatKey, handle.runId, handle.acquisitionId, runId).changes !== 1) {
        throw new Error("pending successor receipt authority lost");
      }
    }
  }

  deletePendingMsg(id: number): void {
    this.runInTransaction(() => {
      if (this.raw.prepare(`DELETE FROM pending_messages WHERE id = ?`).run(id).changes === 1) {
        this.raw.prepare("DELETE FROM settings WHERE key = ?").run(`${AUGMENT_FALLBACK_SETTING_PREFIX}${id}`);
      }
    });
  }

  hasAnyPendingMessageId(surface: string, chatKey: string, ids: number[]): boolean {
    if (!ids.length) return false;
    const placeholders = ids.map(() => "?").join(", ");
    return !!this.raw.prepare(`
      SELECT 1 FROM pending_messages
      WHERE surface = ? AND chat_key = ? AND id IN (${placeholders})
      LIMIT 1
    `).get(surface, chatKey, ...ids);
  }

  isAnyPendingMessageClaimed(surface: string, chatKey: string, ids: number[]): boolean {
    if (!ids.length) return false;
    const placeholders = ids.map(() => "?").join(", ");
    return !!this.raw.prepare(`
      SELECT 1 FROM pending_messages
      WHERE surface = ? AND chat_key = ? AND id IN (${placeholders})
        AND (state = 'claimed' OR claim_run_id IS NOT NULL OR claim_acquisition_id IS NOT NULL)
      LIMIT 1
    `).get(surface, chatKey, ...ids);
  }

  retireQueuedPendingMsgs(surface: string, chatKey: string, ids: number[]): boolean {
    assertExecutionScope(surface, chatKey);
    const mismatch = new Error("queued pending-message ownership changed");
    try {
      return this.runInTransaction(() => {
        const selectStmt = this.raw.prepare(`
          SELECT attachments_json FROM pending_messages
          WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'queued'
            AND claim_run_id IS NULL AND claim_acquisition_id IS NULL
        `);
        const deleteStmt = this.raw.prepare(`
          DELETE FROM pending_messages
          WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'queued'
            AND claim_run_id IS NULL AND claim_acquisition_id IS NULL
        `);
        const allAttachments: string[] = [];
        for (const id of ids) {
          const row = selectStmt.get(id, surface, chatKey) as { attachments_json: string } | undefined;
          if (!row) throw mismatch;
          if (row.attachments_json) {
            try {
              const parsed = JSON.parse(row.attachments_json);
              if (Array.isArray(parsed)) allAttachments.push(...parsed);
            } catch {}
          }
          if (deleteStmt.run(id, surface, chatKey).changes !== 1) throw mismatch;
          this.raw.prepare("DELETE FROM settings WHERE key = ?").run(`${AUGMENT_FALLBACK_SETTING_PREFIX}${id}`);
        }
        deleteQueuedAttachments(allAttachments);
        return true;
      });
    } catch (error) {
      if (error === mismatch) return false;
      throw error;
    }
  }

  claimNextPendingMsg(handle: ExecutionLaneHandle): {
    id: number; chatKey: string; prompt: string; chatId: number | string; threadId: number | string | null; chatType: string; userId: number | string | null; attachments: string[]; scheduledOccurrenceKey: string | null;
  } | null {
    const { surface, chatKey } = handle;
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      if (!this.ownsLock(handle)) return null;
      this.raw.prepare(`
        UPDATE pending_messages SET state = 'queued', claim_run_id = NULL, claim_acquisition_id = NULL, claimed_at = NULL
        WHERE surface = ? AND chat_key = ? AND state = 'claimed' AND (claim_run_id IS NOT ? OR claim_acquisition_id IS NOT ?)
      `).run(surface, chatKey, handle.runId, handle.acquisitionId);
      // No Run is active when the drainer claims. A steered row that this owner
      // still holds lost its disposition: return it, so that it can be retired.
      const active = this.raw.prepare(`
        SELECT 1 FROM pending_messages
        WHERE surface = ? AND chat_key = ? AND state = 'claimed' AND claim_run_id = ? AND claim_acquisition_id = ?
          AND steered_run_id IS NULL LIMIT 1
      `).get(surface, chatKey, handle.runId, handle.acquisitionId);
      if (active) return null;
      const row = this.raw.prepare(`
        SELECT id, chat_key AS chatKey, prompt, chat_id AS chatId, thread_id AS threadId, chat_type AS chatType, user_id AS userId,
               state, claim_run_id AS claimRunId, claim_acquisition_id AS claimAcquisitionId, attachments_json AS attachmentsJson,
               scheduled_occurrence_key AS scheduledOccurrenceKey
        FROM pending_messages WHERE surface = ? AND chat_key = ? AND (state = 'queued' OR steered_run_id IS NOT NULL) ORDER BY id ASC LIMIT 1
      `).get(surface, chatKey) as any;
      if (!row) return null;
      const changed = this.raw.prepare(`
        UPDATE pending_messages SET state = 'claimed', claim_run_id = bridge_admit(?), claim_acquisition_id = ?, claimed_at = ?
        WHERE id = ? AND (state = 'queued' OR steered_run_id IS NOT NULL)
      `).run(handle.runId, handle.acquisitionId, new Date().toISOString(), row.id).changes;
      if (changed !== 1) return null;
      const { attachmentsJson, state: _state, claimRunId: _claimRunId, claimAcquisitionId: _claimAcquisitionId, ...claimed } = row;
      return { ...claimed, attachments: JSON.parse(attachmentsJson || "[]") };
    });
  }

  claimPendingMsgs(handle: ExecutionLaneHandle, onlyIds?: readonly number[]): Array<{
    id: number; chatKey: string; prompt: string; chatId: number | string; threadId: number | string | null; chatType: string; userId: number | string | null; attachments: string[]; scheduledOccurrenceKey: string | null; createdAt: string;
  }> {
    const { surface, chatKey } = handle;
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      if (!this.ownsLock(handle)) return [];
      this.raw.prepare(`
        UPDATE pending_messages SET state = 'queued', claim_run_id = NULL, claim_acquisition_id = NULL, claimed_at = NULL
        WHERE surface = ? AND chat_key = ? AND state = 'claimed' AND (claim_run_id IS NOT ? OR claim_acquisition_id IS NOT ?)
      `).run(surface, chatKey, handle.runId, handle.acquisitionId);
      const rows = this.raw.prepare(`
        SELECT id, chat_key AS chatKey, prompt, chat_id AS chatId, thread_id AS threadId, chat_type AS chatType, user_id AS userId,
               state, claim_run_id AS claimRunId, claim_acquisition_id AS claimAcquisitionId, attachments_json AS attachmentsJson,
               scheduled_occurrence_key AS scheduledOccurrenceKey, created_at AS createdAt
        FROM pending_messages
        WHERE surface = ? AND chat_key = ?
          AND (state = 'queued' OR (state = 'claimed' AND claim_run_id = ? AND claim_acquisition_id = ?))
        ORDER BY id ASC
      `).all(surface, chatKey, handle.runId, handle.acquisitionId) as any[];
      if (onlyIds) {
        const wanted = new Set(onlyIds);
        for (let index = rows.length - 1; index >= 0; index -= 1) {
          if (!wanted.has(rows[index].id)) rows.splice(index, 1);
        }
        if (rows.length !== wanted.size) return [];
      }
      // Independent operations carry their own authority and cannot be merged.
      // A routine runs as the owner, so its Run never includes a sender's message.
      // A retained set was already admitted as one Run and stays whole.
      const boundary = rows.findIndex((row) => requiresIndependentQueueRun(row.scheduledOccurrenceKey)
        || (!onlyIds && row.scheduledOccurrenceKey?.startsWith(SCHEDULED_OCCURRENCE_PREFIX)));
      if (boundary >= 0) rows.splice(boundary === 0 ? 1 : boundary);
      // Coalescing must never assign another actor's input to this Run.
      const actorBoundary = rows.findIndex(row => row.userId !== rows[0]?.userId);
      if (actorBoundary > 0) rows.splice(actorBoundary);
      if (rows.length === 0) return [];
      const claimedAt = new Date().toISOString();
      const claim = this.raw.prepare(`
        UPDATE pending_messages SET state = 'claimed', claim_run_id = bridge_admit(?), claim_acquisition_id = ?, claimed_at = ?
        WHERE id = ? AND state = 'queued'
      `);
      for (const row of rows) {
        if (row.state === "claimed" && row.claimRunId === handle.runId && row.claimAcquisitionId === handle.acquisitionId) continue;
        if (claim.run(handle.runId, handle.acquisitionId, claimedAt, row.id).changes !== 1) {
          throw new Error("pending message claim lost race");
        }
      }
      return rows.map(({ attachmentsJson, state: _state, claimRunId: _claimRunId, claimAcquisitionId: _claimAcquisitionId, ...row }) => ({ ...row, attachments: JSON.parse(attachmentsJson || "[]") }));
    });
  }

  /** Only the leading unstarted input can amend this Run. Its own admitted
   * rows are excluded, but any other claimed, marked, independent or foreign
   * actor row is a barrier. An existing durable amendment is not submitted again. */
  leadingAugmentMsgs(handle: ExecutionLaneHandle, actorId?: string, activeIds: readonly number[] = [], onlyId?: number): ReturnType<BridgeDb["dequeueMsgs"]> {
    if (!this.ownsLock(handle)) return [];
    const pending = this.raw.prepare(`
      SELECT id, prompt, chat_id AS chatId, thread_id AS threadId, chat_type AS chatType, user_id AS userId,
             attachments_json AS attachmentsJson, scheduled_occurrence_key AS scheduledOccurrenceKey,
             state, admitted_run_id AS admitted, steered_run_id AS steered
      FROM pending_messages WHERE surface = ? AND chat_key = ? ORDER BY id ASC
    `).all(handle.surface, handle.chatKey) as Array<Omit<ReturnType<BridgeDb["dequeueMsgs"]>[number], "attachments"> & {
      attachmentsJson: string | null; state: string; admitted: string | null; steered: string | null;
    }>;
    const rows = pending.filter(row => !activeIds.includes(row.id));
    const boundary = rows.findIndex(row => row.state !== "queued" || row.admitted || row.steered ||
      requiresIndependentQueueRun(row.scheduledOccurrenceKey) || row.scheduledOccurrenceKey?.startsWith(SCHEDULED_OCCURRENCE_PREFIX) ||
      (actorId !== undefined && String(row.userId) !== actorId) || this.getAugmentContext(row.id));
    const leading = boundary < 0 ? rows : rows.slice(0, boundary);
    const selected = onlyId === undefined ? leading : leading[0]?.id === onlyId ? leading.slice(0, 1) : [];
    return selected.map(({ attachmentsJson, state: _state, admitted: _admitted, steered: _steered, ...row }) =>
      ({ ...row, attachments: JSON.parse(attachmentsJson || "[]") }));
  }

  /** Claim leading text only; attachments must use durable augment fallback. */
  claimSteerableMsgs(handle: ExecutionLaneHandle, actorId?: string, activeIds: readonly number[] = [], onlyId?: number): ReturnType<BridgeDb["claimPendingMsgs"]> {
    return this.runInTransaction(() => {
      const rows = this.leadingAugmentMsgs(handle, actorId, activeIds, onlyId);
      const boundary = rows.findIndex(row => row.attachments.length > 0);
      const ids = (boundary < 0 ? rows : rows.slice(0, boundary)).map(row => row.id);
      return ids.length ? this.claimPendingMsgs(handle, ids) : [];
    });
  }

  completePendingMsg(handle: ExecutionLaneHandle, id: number): boolean {
    return this.completePendingMsgs(handle, [id]);
  }

  /** A confirmed injection is part of the conversation from its accepted time,
   * whoever owns the queue row by now. */
  recordInjectedTurns(
    handle: ExecutionLaneHandle,
    injected: readonly { id: number; prompt: string; createdAt: string }[],
    cli: string,
    provenance: ConversationTurnProvenance,
    originalPrompt?: string,
  ): number[] {
    return this.runInTransaction(() => {
      if (originalPrompt !== undefined) this.addConvTurn(handle.chatKey, "user", originalPrompt, cli, provenance);
      const accepted = this.raw.prepare("SELECT created_at AS createdAt FROM pending_messages WHERE id = ?");
      return injected.map(item => {
        const row = accepted.get(item.id) as { createdAt: string } | undefined;
        return this.addConvTurn(handle.chatKey, "user", item.prompt, cli, provenance, row?.createdAt ?? item.createdAt);
      });
    });
  }

  completePendingMsgs(handle: ExecutionLaneHandle, ids: readonly number[]): boolean {
    if (ids.length === 0) return true;
    const { surface, chatKey } = handle;
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      if (!this.locks.owns(handle)) return false;
      const statement = this.raw.prepare(`
        DELETE FROM pending_messages
        WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'claimed' AND claim_run_id = ? AND claim_acquisition_id = ?
      `);
      for (const id of ids) {
        const owned = this.raw.prepare(`
          SELECT 1 FROM pending_messages
          WHERE id = ? AND surface = ? AND chat_key = ? AND state = 'claimed' AND claim_run_id = ? AND claim_acquisition_id = ?
        `).get(id, surface, chatKey, handle.runId, handle.acquisitionId);
        if (!owned) return false;
      }
      const removeContext = this.raw.prepare("DELETE FROM settings WHERE key = ?");
      for (const id of ids) {
        removeContext.run(`${AUGMENT_FALLBACK_SETTING_PREFIX}${id}`);
        statement.run(id, surface, chatKey, handle.runId, handle.acquisitionId);
      }
      return true;
    });
  }

  admitMessage(
    surface: string,
    chatKey: string,
    msg: { prompt: string; chatId: number | string; threadId?: number | string; chatType: string; userId?: number | string; attachments?: string[]; scheduledOccurrenceKey?: string },
    maxDepth: number,
    laneBlocked = false,
  ): { kind: "execute_current"; handle: ExecutionLaneHandle } | { kind: "queued"; position: number } | { kind: "full" } |
     { kind: "execute_claimed"; position: number; handle: ExecutionLaneHandle; claimed: ReturnType<BridgeDb["claimNextPendingMsg"]> & {} } {
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      const directHandle = laneBlocked ? null : this.acquireMessageLane(surface, chatKey);
      if (directHandle) return { kind: "execute_current" as const, handle: directHandle };
      const accepted = this.enqueueBoundedMessage(surface, chatKey, msg, maxDepth);
      if (accepted.kind === "full") return accepted;
      const { position } = accepted;
      const queueHandle = laneBlocked ? null : this.acquireMessageLane(surface, chatKey, true);
      if (queueHandle) {
        const claimed = this.claimNextPendingMsg(queueHandle);
        if (claimed) return { kind: "execute_claimed" as const, position, handle: queueHandle, claimed };
        this.unlock(queueHandle);
      }
      return { kind: "queued" as const, position };
    });
  }

  releasePendingClaim(handle: ExecutionLaneHandle, id: number): void {
    if (!this.locks.owns(handle)) return;
    this.raw.prepare(`UPDATE pending_messages SET state = 'queued', claim_run_id = NULL, claim_acquisition_id = NULL, claimed_at = NULL WHERE id = ? AND claim_run_id = ? AND claim_acquisition_id = ?`)
      .run(id, handle.runId, handle.acquisitionId);
  }

  unlockIfQueueEmpty(handle: ExecutionLaneHandle): boolean {
    const { surface, chatKey } = handle;
    assertExecutionScope(surface, chatKey);
    return this.runInTransaction(() => {
      if (!this.ownsLock(handle)) return false;
      const pending = this.raw.prepare(`SELECT 1 FROM pending_messages WHERE surface = ? AND chat_key = ? LIMIT 1`).get(surface, chatKey);
      if (pending) return false;
      return this.unlock(handle);
    });
  }

  getQuarantinedPendingMessageCount(): number {
    const { count } = this.raw.prepare(
      `SELECT COUNT(*) AS count FROM pending_messages WHERE surface = 'legacy'`
    ).get() as { count: number };
    return count;
  }

  getPendingLaneKeys(surface: string): string[] {
    if (!surface?.trim()) throw new Error("surface is required");
    return (this.raw.prepare(`SELECT DISTINCT chat_key AS chatKey FROM pending_messages WHERE surface = ? ORDER BY chat_key`)
      .all(surface) as Array<{ chatKey: string }>).map((row) => row.chatKey);
  }

  // Historical summaries remain only for schema/data compatibility.
  addConvSummary(chatKey: string, startTurnId: number, endTurnId: number, summaryMd: string): void {
    this.conversations.addConvSummary(chatKey, startTurnId, endTurnId, summaryMd);
  }

  getLatestConvSummary(chatKey: string): {
    id: number; range_start_turn_id: number; range_end_turn_id: number; summary_md: string; created_at: string;
  } | null {
    return this.conversations.getLatestConvSummary(chatKey);
  }

  /** Issue #350 — legacy chat-key exact-turn search. */
  searchConvTurns(chatKey: string, query: string, limit?: number) {
    return this.conversations.searchConvTurns(chatKey, query, limit);
  }

  /** Explicit mechanically authorized exact-turn search. */
  searchAuthorizedConvTurns(scope: AuthorizedConversationSearchScope, query: string, limit?: number) {
    return this.conversations.searchAuthorizedConvTurns(scope, query, limit);
  }

  getConvStatus(chatKey: string, surface: string): {
    turnCount: number; pendingCount: number; latestSummaryAt: string | null; latestTurnAt: string | null;
  } {
    assertExecutionScope(surface, chatKey);
    const pc = this.raw
      .prepare(`SELECT COUNT(*) AS n FROM pending_messages WHERE surface = ? AND chat_key = ?`)
      .get(surface, chatKey) as { n: number };
    return {
      turnCount: this.conversations.getTurnCount(chatKey, surface),
      pendingCount: pc.n,
      latestSummaryAt: this.conversations.getLatestSummaryAt(chatKey, surface),
      latestTurnAt: this.conversations.getLatestTurnAt(chatKey, surface),
    };
  }

  private readonly closeHooks: Array<() => void> = [];

  onClose(hook: () => void): void {
    this.closeHooks.push(hook);
  }

  close(): void {
    for (const hook of this.closeHooks) {
      try { hook(); } catch {}
    }
    this.closeHooks.length = 0;
    this.raw.close();
  }
}

// ── Domain types ─────────────────────────────────────────────────────────────

export interface EventReceipt {
  id: number;
  event_id: string;
  source: string;
  event_kind: string;
  idempotency_key: string;
  received_at: string;
  occurred_at: string;
  payload_json: string;
  authority_scope: string;
  status: string;
  run_id: string | null;
  result_reference: string | null;
  error_class: string | null;
  created_at: string;
}
