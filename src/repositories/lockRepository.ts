import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { currentProcessOwner } from "../runOwnedProcesses.js";

export interface ExecutionLaneHandle {
  readonly surface: string;
  readonly chatKey: string;
  readonly serviceId: string;
  readonly runId: string;
  readonly acquisitionId: string;
}

export interface LockRepositoryOptions {
  serviceId: string;
  runId: string;
  leaseMs: number;
  clock?: () => number;
  /** Test fixtures may record a spawned child as the lane owner. */
  ownerProcess?: string;
}

export interface ExecutionLockRecord {
  surface: string;
  chat_key: string;
  service_id: string;
  run_id: string;
  acquisition_id: string;
  acquired_at: string;
  lease_expires_at: string;
  admitted_run_id: string | null;
}

export class LockRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: Database.Database,
    private readonly options: LockRepositoryOptions,
  ) {
    this.now = options.clock ?? Date.now;
  }

  /** Claims an unowned lane only. An expired lease is never replaced here:
   * BridgeDb.recoverLane is the single owner of abandoned-lane recovery. */
  acquire(surface: string, chatKey: string): ExecutionLaneHandle | null {
    const now = this.now();
    const owner = this.options.ownerProcess ?? currentProcessOwner();
    const acquisitionId = owner ? `${owner}/${randomUUID()}` : randomUUID();
    const { changes } = this.db.prepare(`
      INSERT INTO execution_locks (surface, chat_key, service_id, run_id, acquisition_id, acquired_at, lease_expires_at)
      VALUES (bridge_admit(?), ?, ?, ?, ?, ?, ?)
      ON CONFLICT (surface, chat_key) DO NOTHING
    `).run(surface, chatKey, this.options.serviceId, this.options.runId, acquisitionId,
      new Date(now).toISOString(), new Date(now + this.options.leaseMs).toISOString());
    return changes === 1 ? Object.freeze({
      surface, chatKey, serviceId: this.options.serviceId, runId: this.options.runId, acquisitionId,
    }) : null;
  }

  /** The lane's lock, only once its lease has lapsed. */
  expiredLock(surface: string, chatKey: string): ExecutionLockRecord | null {
    return (this.db.prepare(`
      SELECT surface, chat_key, service_id, run_id, acquisition_id, acquired_at, lease_expires_at, admitted_run_id
      FROM execution_locks WHERE surface = ? AND chat_key = ? AND lease_expires_at <= ?
    `).get(surface, chatKey, new Date(this.now()).toISOString()) as ExecutionLockRecord | undefined) ?? null;
  }

  heartbeat(handle: ExecutionLaneHandle): boolean {
    if (!this.belongsToRun(handle)) return false;
    const leaseExpiresAt = new Date(this.now() + this.options.leaseMs).toISOString();
    const { changes } = this.db.prepare(`
      UPDATE execution_locks
      SET lease_expires_at = ?
      WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ?
    `).run(leaseExpiresAt, handle.surface, handle.chatKey, handle.serviceId, handle.runId, handle.acquisitionId);
    return changes === 1;
  }

  owns(handle: ExecutionLaneHandle): boolean {
    if (!this.belongsToRun(handle)) return false;
    return !!this.db.prepare(`
      SELECT 1 FROM execution_locks
      WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ?
    `).get(handle.surface, handle.chatKey, handle.serviceId, handle.runId, handle.acquisitionId);
  }

  get runId(): string {
    return this.options.runId;
  }

  get serviceId(): string {
    return this.options.serviceId;
  }

  get leaseMs(): number {
    return this.options.leaseMs;
  }

  hasRunLock(runId: string): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM execution_locks WHERE run_id = ? LIMIT 1
    `).get(runId);
  }

  hasChatLock(chatKey: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM execution_locks WHERE chat_key = ? LIMIT 1`).get(chatKey);
  }

  hasLaneLock(surface: string, chatKey: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM execution_locks WHERE surface = ? AND chat_key = ? LIMIT 1`).get(surface, chatKey));
  }

  listLocks(surface?: string): ExecutionLockRecord[] {
    return this.db.prepare(`
      SELECT surface, chat_key, service_id, run_id, acquisition_id, acquired_at, lease_expires_at, admitted_run_id
      FROM execution_locks WHERE ? IS NULL OR surface = ? ORDER BY surface, chat_key
    `).all(surface ?? null, surface ?? null) as ExecutionLockRecord[];
  }

  /** Record admission on the exact existing acquisition before provider dispatch. */
  markAdmittedRun(handle: ExecutionLaneHandle, runId: string): boolean {
    if (!this.belongsToRun(handle)) return false;
    return this.db.prepare(`
      UPDATE execution_locks SET admitted_run_id = ?
      WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ?
        AND admitted_run_id IS NULL
    `).run(runId, handle.surface, handle.chatKey, handle.serviceId, handle.runId, handle.acquisitionId).changes === 1;
  }

  /** Only the exact admitted Run can clear its containment fence. */
  clearAdmittedRun(handle: ExecutionLaneHandle, runId: string): boolean {
    if (!this.belongsToRun(handle)) return false;
    return this.db.prepare(`
      UPDATE execution_locks SET admitted_run_id = NULL
      WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ?
        AND admitted_run_id = ?
    `).run(handle.surface, handle.chatKey, handle.serviceId, handle.runId, handle.acquisitionId, runId).changes === 1;
  }

  /** Deletes exactly the observed generation; a renewed, admitted or replaced lease survives. */
  releaseExact(record: ExecutionLockRecord): boolean {
    return this.db.prepare(`
      DELETE FROM execution_locks
      WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ? AND lease_expires_at = ?
        AND admitted_run_id IS ?
    `).run(record.surface, record.chat_key, record.service_id, record.run_id, record.acquisition_id, record.lease_expires_at, record.admitted_run_id).changes === 1;
  }

  unlock(handle: ExecutionLaneHandle): boolean {
    if (!this.belongsToRun(handle)) return false;
    return this.db.prepare(`
      DELETE FROM execution_locks
      WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ?
        AND admitted_run_id IS NULL
    `).run(handle.surface, handle.chatKey, handle.serviceId, handle.runId, handle.acquisitionId).changes === 1;
  }

  private belongsToRun(handle: ExecutionLaneHandle): boolean {
    return handle.serviceId === this.options.serviceId && handle.runId === this.options.runId;
  }
}
