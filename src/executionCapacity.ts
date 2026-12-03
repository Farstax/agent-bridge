import { resolve } from "node:path";
import { openProductionDb, type BridgeDb, type OpenDbOptions } from "./db.js";
import type { ExecutionCapacityConfig } from "./config.js";
import { containRunProcesses, getRunOwnedProcessState } from "./runOwnedProcesses.js";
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

/** `release` is idempotent and never throws, so it cannot change the Run's
 * settlement. The claim is deleted only after every process of the execution is
 * proven gone, and a failed write is repeated on the claim's own timer until the
 * exact claim is absent; callers have nothing to wait for or retry. */
export interface RunExecutionCapacity { readonly claim?: ExecutionCapacityClaim; readonly release: () => void }

type ExecutionCapacityOptions = { maxConcurrentExecutions?: number; executionCapacityDb?: BridgeDb };

/** Reserve once at the active Run boundary, before any provider side effect.
 * All attempts of that Run reuse the exact live claim. It counts provider
 * execution only: presentation and delivery keep the lane, not the slot. */
export function acquireRunExecutionCapacity(
  options: ExecutionCapacityOptions, executionId: string, acquisitionId: string, onLost: () => void,
): RunExecutionCapacity {
  const limit = options.maxConcurrentExecutions ?? 0;
  // No slot to free, but what the turn left running ends with it all the same.
  if (limit === 0) return { release: () => { void containRunProcesses(executionId); } };
  const coordinator = options.executionCapacityDb;
  if (!coordinator || limit <= 0) throw new Error("execution capacity coordinator is required");
  const claim = coordinator.acquireExecutionCapacity(limit, executionId, acquisitionId);
  if (!claim) throw new ProviderExecutionCapacityError();
  let state: "held" | "containing" | "releasing" | "released" = "held";
  const remove = (): void => {
    state = "releasing";
    try {
      // Exact-claim delete: false means that the claim is already absent.
      coordinator.releaseExecutionCapacity(claim);
      state = "released";
      clearInterval(timer);
    } catch (error) {
      // A closed coordinator cannot be written again; its process exit proves containment.
      if (!coordinator.raw.open) clearInterval(timer);
      console.error(`[execution-capacity] release failed execution=${executionId}`, error);
    }
  };
  const release = (): void => {
    if (state === "containing" || state === "released") return;
    // The slot counts live provider work, so a finished turn alone does not free it.
    if (state === "held" && getRunOwnedProcessState(executionId) !== "absent") {
      state = "containing";
      void containRunProcesses(executionId).then(remove);
    } else remove();
  };
  const timer = setInterval(() => {
    if (state === "releasing") { remove(); return; }
    try {
      if (!coordinator.heartbeatExecutionCapacity(claim) && state === "held") {
        console.error(`[execution-capacity] claim lost execution=${executionId}`);
        onLost();
      }
    } catch (error) {
      console.error(`[execution-capacity] heartbeat failed execution=${executionId}`, error);
    }
  }, coordinator.lockHeartbeatMs);
  timer.unref();
  return { claim, release };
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
