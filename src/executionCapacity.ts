import { resolve } from "node:path";
import { openProductionDb, type BridgeDb, type OpenDbOptions } from "./db.js";
import type { ExecutionCapacityConfig } from "./config.js";
import type { ExecutionCapacityClaim } from "./repositories/executionCapacityRepository.js";

/**
 * Core owns the single host-slot admission/lease policy across every surface.
 * Host congestion is not provider quota exhaustion or a provider failure.
 */
export class ProviderExecutionCapacityError extends Error {
  constructor() {
    super("all provider execution slots are occupied");
    this.name = "ProviderExecutionCapacityError";
  }
}

type ExecutionCapacityOptions = { maxConcurrentExecutions?: number; executionCapacityDb?: BridgeDb };

/** Reserve once at the active Run boundary, before any provider side effect.
 * All attempts of that Run reuse the exact live claim; the queue drainer
 * must release it before admitting another Run. */
export function acquireRunExecutionCapacity(
  options: ExecutionCapacityOptions, executionId: string, acquisitionId: string, onLost: () => void,
): { claim?: ExecutionCapacityClaim; release: () => void } {
  const limit = options.maxConcurrentExecutions ?? 0;
  if (limit === 0) return { release: () => {} };
  const coordinator = options.executionCapacityDb;
  if (!coordinator || limit <= 0) throw new Error("execution capacity coordinator is required");
  const claim = coordinator.acquireExecutionCapacity(limit, executionId, acquisitionId);
  if (!claim) throw new ProviderExecutionCapacityError();
  const heartbeat = setInterval(() => {
    try {
      if (!coordinator.heartbeatExecutionCapacity(claim)) {
        console.error(`[execution-capacity] claim lost execution=${executionId}`);
        onLost();
      }
    } catch (error) {
      console.error(`[execution-capacity] heartbeat failed execution=${executionId}`, error);
    }
  }, coordinator.lockHeartbeatMs);
  heartbeat.unref();
  return { claim, release: () => {
    clearInterval(heartbeat);
    coordinator.releaseExecutionCapacity(claim);
  } };
}

/** An admitted Run can carry its exact slot through its provider attempts. */
export async function withExecutionCapacity<T>(
  options: ExecutionCapacityOptions,
  executionId: string,
  acquisitionId: string,
  onLost: () => void,
  operation: (claim?: ExecutionCapacityClaim) => Promise<T>,
  heldClaim?: ExecutionCapacityClaim,
): Promise<T> {
  if (heldClaim) {
    const coordinator = options.executionCapacityDb;
    if (!coordinator || heldClaim.executionId !== executionId || heldClaim.acquisitionId !== acquisitionId ||
        !coordinator.heartbeatExecutionCapacity(heldClaim)) {
      onLost();
      throw new Error("execution capacity ownership lost");
    }
    return operation(heldClaim);
  }
  const lease = acquireRunExecutionCapacity(options, executionId, acquisitionId, onLost);
  try { return await operation(lease.claim); }
  finally { lease.release(); }
}

/**
 * Opens no new database: positive caps use an already-managed production DB
 * selected by installation configuration.  A separate connection is needed
 * only when this surface's conversation DB is not the shared coordinator.
 */
export function openExecutionCapacityCoordinator(
  config: ExecutionCapacityConfig,
  primaryDbPath: string,
  primaryDb: BridgeDb,
  options: OpenDbOptions,
): BridgeDb | null {
  if (config.maxConcurrentExecutions === 0) return null;
  const coordinatorPath = config.coordinatorDbPath!;
  if (resolve(coordinatorPath) === resolve(primaryDbPath)) return primaryDb;
  return openProductionDb(coordinatorPath, {
    serviceId: `${options.serviceId ?? "bridge"}:execution-capacity`,
    installationId: options.installationId,
    requireInstallationIdentity: options.requireInstallationIdentity,
    verifyForeignKeyIntegrity: options.verifyForeignKeyIntegrity,
    // This is a proven managed coordinator, not this service's own state DB.
    // openProductionDb still validates its schema and installation provenance.
  });
}
