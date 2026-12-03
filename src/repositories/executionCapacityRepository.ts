import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { currentBootId, readProcessStartTicks, isProcessInstanceAbsent, getRunOwnedProcessState } from "../runOwnedProcesses.js";

interface CapacityClaimRow { claim_id: string; execution_id: string; lease_expires_at: string }

function expired(row: CapacityClaimRow, now: number): boolean {
  const expiry = Date.parse(row.lease_expires_at);
  return Number.isFinite(expiry) && new Date(expiry).toISOString() === row.lease_expires_at && expiry <= now;
}

/** Only the guarded, interruptible rollout may contain old UUID owners.
 * Before containment this is eligibility to stop the cohort, NOT to reclaim. */
export function isLegacyCapacityContainmentCandidate(row: CapacityClaimRow, now = Date.now()): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.claim_id)
    && expired(row, now) && Boolean(row.execution_id)
    && getRunOwnedProcessState(row.execution_id) === "absent";
}

/** Lease expiry is necessary, never sufficient. The existing claim identity
 * includes the kernel process incarnation so an expired paused owner cannot
 * be replaced; descendants must also be proven absent. Unknown old-format
 * claims remain fenced rather than guessing ownership. */
export function isCapacityClaimContained(row: CapacityClaimRow, now = Date.now()): boolean {
  if (!expired(row, now)) return false;
  const match = /^([0-9a-f-]{36})\/([1-9][0-9]*)\/([0-9]+)\/([0-9a-f-]{36})$/.exec(row.claim_id);
  const boot = currentBootId();
  if (!match || !boot) return false;
  return (boot !== match[1] || isProcessInstanceAbsent(Number(match[2]), match[3]))
    && getRunOwnedProcessState(row.execution_id) === "absent";
}

export function hasUncontainedCapacityClaims(db: Database.Database, allowLegacyContainment = false): boolean {
  return (db.prepare("SELECT claim_id, execution_id, lease_expires_at FROM execution_capacity_claims").all() as CapacityClaimRow[])
    .some(row => !isCapacityClaimContained(row) && !(allowLegacyContainment && isLegacyCapacityContainmentCandidate(row)));
}

export interface ExecutionCapacityClaim {
  readonly claimId: string;
  readonly serviceId: string;
  readonly runId: string;
  readonly acquisitionId: string;
  readonly executionId: string;
}

export interface ExecutionCapacityRepositoryOptions {
  serviceId: string;
  runId: string;
  leaseMs: number;
  clock?: () => number;
}

/** Atomic global provider-capacity admission over one existing SQLite DB. */
export class ExecutionCapacityRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: Database.Database,
    private readonly options: ExecutionCapacityRepositoryOptions,
  ) {
    this.now = options.clock ?? Date.now;
  }

  acquire(limit: number, executionId: string, acquisitionId: string): ExecutionCapacityClaim | null {
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("execution capacity limit must be a positive integer");
    const now = this.now();
    const acquiredAt = new Date(now).toISOString();
    const boot = currentBootId();
    const startTicks = readProcessStartTicks(process.pid);
    if (!boot || !startTicks) throw new Error("execution capacity owner identity unavailable");
    const claim: ExecutionCapacityClaim = Object.freeze({
      claimId: `${boot}/${process.pid}/${startTicks}/${randomUUID()}`,
      serviceId: this.options.serviceId,
      runId: this.options.runId,
      acquisitionId,
      executionId,
    });
    const contained = this.containedExpired(now);
    return this.db.transaction(() => {
      this.reclaimContained(contained);
      const active = this.db.prepare("SELECT COUNT(*) AS n FROM execution_capacity_claims").get() as { n: number };
      if (active.n >= limit) return null;
      this.db.prepare(`
        INSERT INTO execution_capacity_claims
          (claim_id, service_id, run_id, acquisition_id, execution_id, acquired_at, lease_expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        claim.claimId, claim.serviceId, claim.runId, claim.acquisitionId, claim.executionId,
        acquiredAt, new Date(now + this.options.leaseMs).toISOString(),
      );
      return claim;
    }).immediate();
  }

  heartbeat(claim: ExecutionCapacityClaim): boolean {
    if (claim.serviceId !== this.options.serviceId || claim.runId !== this.options.runId) return false;
    return this.db.prepare(`
      UPDATE execution_capacity_claims SET lease_expires_at = ?
      WHERE claim_id = ? AND service_id = ? AND run_id = ? AND acquisition_id = ? AND execution_id = ?
    `).run(
      new Date(this.now() + this.options.leaseMs).toISOString(),
      claim.claimId, claim.serviceId, claim.runId, claim.acquisitionId, claim.executionId,
    ).changes === 1;
  }

  release(claim: ExecutionCapacityClaim): boolean {
    if (claim.serviceId !== this.options.serviceId || claim.runId !== this.options.runId) return false;
    return this.db.prepare(`
      DELETE FROM execution_capacity_claims
      WHERE claim_id = ? AND service_id = ? AND run_id = ? AND acquisition_id = ? AND execution_id = ?
    `).run(claim.claimId, claim.serviceId, claim.runId, claim.acquisitionId, claim.executionId).changes === 1;
  }

  private containedExpired(now: number): CapacityClaimRow[] {
    const candidates = this.db.prepare("SELECT claim_id, execution_id, lease_expires_at FROM execution_capacity_claims WHERE lease_expires_at <= ?")
      .all(new Date(now).toISOString()) as CapacityClaimRow[];
    return candidates.filter(row => isCapacityClaimContained(row, now));
  }

  private reclaimContained(contained: readonly CapacityClaimRow[]): void {
    const remove = this.db.prepare("DELETE FROM execution_capacity_claims WHERE claim_id = ? AND execution_id = ? AND lease_expires_at = ?");
    for (const row of contained) remove.run(row.claim_id, row.execution_id, row.lease_expires_at);
  }

  count(): number {
    const contained = this.containedExpired(this.now());
    return this.db.transaction(() => {
      this.reclaimContained(contained);
      return (this.db.prepare("SELECT COUNT(*) AS n FROM execution_capacity_claims").get() as { n: number }).n;
    }).immediate();
  }
}
