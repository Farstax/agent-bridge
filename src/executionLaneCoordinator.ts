/**
 * PURPOSE: Own execution-lane coordination and cancellation shared across surfaces.
 * INPUTS: BridgeDb identity, stable surface identity, and lane-scoped state transitions.
 * OUTPUTS: Shared ingress, cancellation, drain, recovery, delivery, steering, and exact-owner Stop proof.
 * NEIGHBORS: src/engine.ts, src/db.ts, src/durableQueueRecovery.ts
 */

import type { BridgeDb, ExecutionLaneHandle } from "./db.js";
import { abortCliProcessAndWait, abortExecutionAndWait } from "./cli.js";
import type { RunningRun } from "./repositories/runRepository.js";

/** Containment of the lane's current execution. Steering never creates one. */
export interface LaneCancellation {
  mode: "augment" | "interrupt" | "stop";
  promise: Promise<void>;
  /** Resolves once the supervised provider process has settled. */
  contained: Promise<void>;
  /** Stop does not wait for the delivery that an interrupt lets finish. */
  escalate: () => void;
}

/** Wait for containment or an operation failure, never for the outer Run to
 * settle itself. The latter may depend on this very containment. */
function awaitCancellationContainment(cancellation: LaneCancellation): Promise<void> {
  return Promise.race([cancellation.contained, cancellation.promise]);
}

/** A caller's confirmation deadline does not cancel the owned operation. */
export async function confirmCancellation(operation: Promise<void>, waitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Outer Run owners can admit before the provider lifecycle is registered.
 * This is their existing terminal projection, not another cancellation store. */
export interface AdmittedCancellation {
  cancelReason: "user" | "shutdown" | null;
  settled: boolean;
  readonly done: Promise<void>;
}

export interface PreProviderIngressScope {
  readonly controller: AbortController;
  state: "preparing" | "aborted" | "claimed";
}

/** The user turn a provider is answering. Its history order needs this when text is injected. */
export interface SteeredTurn {
  readonly prompt: string;
  /** The first injection already recorded the original prompt. */
  recorded: boolean;
  /** The single inspection allowance, with execution evidence from an admitted wake. */
  reconciliation?: { used: boolean; requiresInspection?: boolean };
}

/** Original objective held while an active Run may be amended. */
export interface AugmentedTask {
  runId: string;
  prompt: string;
  attachments: string[];
  activeRowIds?: number[];
  actorId?: string;
  authorised?: () => boolean;
}

export interface LaneDrainer {
  promise: Promise<void>;
}

export interface FinalDeliveryPhase {
  promise: Promise<void>;
  release: () => void;
}

export type LaneRecoveryAttempt = () => Promise<boolean>;

/**
 * Live steering for one lane's in-flight provider turn, set only by the attempt
 * that owns the turn. Kept untyped against the ACP outcome shape so this module
 * does not depend on the ACP client.
 */
export type LaneSteerHandle = (prompt: string) => Promise<{ outcome: string; [key: string]: unknown }>;
interface LaneSteering { steer: LaneSteerHandle; turn?: SteeredTurn; end: () => void }

type LaneRecoveryState = {
  attempt: LaneRecoveryAttempt;
  delayMs: number;
  generation: number;
  timer: NodeJS.Timeout | null;
  running: boolean;
};

export class ExecutionLaneCoordinator {
  private readonly cancellationOperations = new Map<string, LaneCancellation>();
  private readonly preProviderIngressScopes = new Map<string, Set<PreProviderIngressScope>>();
  private readonly laneDrainers = new Map<string, LaneDrainer>();
  private readonly laneRecoveries = new Map<string, LaneRecoveryState>();
  private readonly finalDeliveryPhases = new Map<string, FinalDeliveryPhase>();
  private readonly augmentedTasks = new Map<string, AugmentedTask>();
  private readonly steerings = new Map<string, LaneSteering>();
  private readonly steeringWork = new Map<string, Promise<void>>();
  private readonly abortedChats = new Set<string>();
  private readonly resettingChats = new Set<string>();

  getCancellation(lane: string): LaneCancellation | undefined { return this.cancellationOperations.get(lane); }
  hasCancellation(lane: string): boolean { return this.cancellationOperations.has(lane); }
  setCancellation(lane: string, cancellation: LaneCancellation): void { this.cancellationOperations.set(lane, cancellation); }
  clearCancellation(lane: string, expected?: LaneCancellation): void {
    if (!expected || this.cancellationOperations.get(lane) === expected) this.cancellationOperations.delete(lane);
  }
  cancellationCount(): number { return this.cancellationOperations.size; }

  /** One local cancellation decision per lane. The execution owner supplies
   * containment and settlement mechanics; duplicate requests join, and only
   * a stronger intent can escalate the operation. */
  requestCancellation(
    lane: string, mode: LaneCancellation["mode"], installStopFence: () => void,
    run: (record: LaneCancellation, escalated: Promise<void>, confirm: () => void, finish: () => void) => Promise<void>,
  ): LaneCancellation {
    const existing = this.getCancellation(lane);
    if (existing) {
      if (mode === "stop" && existing.mode !== "stop") {
        existing.mode = "stop";
        this.fenceCancellation(lane, true);
        installStopFence();
        existing.escalate();
      } else if (mode === "interrupt" && existing.mode === "augment") {
        existing.mode = "interrupt";
      }
      return existing;
    }
    let escalate!: () => void;
    const escalated = new Promise<void>((resolve) => { escalate = resolve; });
    let confirm!: () => void;
    const contained = new Promise<void>((resolve) => { confirm = resolve; });
    const record: LaneCancellation = { mode, promise: Promise.resolve(), contained, escalate };
    if (mode === "stop") {
      this.fenceCancellation(lane, true);
      installStopFence();
    }
    this.setCancellation(lane, record);
    const finish = () => {
      if (this.getCancellation(lane) !== record) return;
      this.clearAborted(lane);
      this.clearResetting(lane);
      this.clearCancellation(lane, record);
    };
    record.promise = (async () => {
      try { await run(record, escalated, confirm, finish); }
      finally { finish(); }
    })();
    return record;
  }

  /** Fence local execution without retiring other accepted work. */
  fenceCancellation(lane: string, stop = false): void {
    this.markResetting(lane);
    this.markAborted(lane);
    if (stop) this.abortPreProviderIngress(lane);
  }

  /** The supervised lifecycle owns process containment; the caller retains
   * the exact handle for its existing settlement or session mutation. */
  containExecution(
    lane: string, onContained?: () => void,
    cancellation?: { record: LaneCancellation; escalated: Promise<void> },
  ): Promise<ExecutionLaneHandle | null> {
    const abort = () => {
      this.fenceCancellation(lane);
      return abortExecutionAndWait(lane, onContained);
    };
    const delivery = this.getFinalDelivery(lane);
    // An answered turn may finish delivery unless an explicit Stop wins.
    return delivery && cancellation && cancellation.record.mode !== "stop"
      ? Promise.race([delivery.promise, cancellation.escalated]).then(abort)
      : abort();
  }

  /** Every outward cancellation (including augment) joins this operation.
   * The outer Run may have been admitted before provider registration. */
  requestAdmittedCancellation(
    lane: string, mode: LaneCancellation["mode"], run: AdmittedCancellation,
    reason: "user" | "shutdown" = "user",
  ): LaneCancellation {
    // Record intent even if starting containment fails; terminal projection
    // must not turn a committed amendment into a successful predecessor.
    run.cancelReason = reason === "user" ? "user" : (run.cancelReason ?? "shutdown");
    return this.requestCancellation(lane, mode, () => undefined,
      async (record, escalated, confirm, finish) => {
        const delivery = this.getFinalDelivery(lane);
        if (delivery && record.mode === "augment") {
          await Promise.race([delivery.promise, escalated]);
        }
        this.fenceCancellation(lane);
        while (!run.settled) {
          await abortCliProcessAndWait(lane);
          if (!run.settled) {
            await Promise.race([run.done, new Promise<void>((resolve) => setTimeout(resolve, 10))]);
          }
        }
        // The outer owner waits for containment before releasing its lane.
        // Clear this operation before allowing that owner to advance.
        finish();
        confirm();
      });
  }

  async cancelAdmittedRun(
    lane: string, mode: LaneCancellation["mode"], run: AdmittedCancellation,
    reason: "user" | "shutdown", waitMs: number,
  ): Promise<boolean> {
    if (run.settled) return confirmCancellation(run.done, waitMs);
    const cancellation = this.requestAdmittedCancellation(lane, mode, run, reason);
    const operation = Promise.all([awaitCancellationContainment(cancellation), run.done]).then(() => undefined);
    return confirmCancellation(operation, waitMs).catch(() => false);
  }

  /** The outer Run must not release its acquisition before containment ends. */
  async settleAdmittedCancellation(lane: string, run: AdmittedCancellation): Promise<void> {
    run.settled = true;
    const cancellation = this.getCancellation(lane);
    if (cancellation) await awaitCancellationContainment(cancellation).catch(() => undefined);
  }

  beginPreProviderIngress(lane: string): PreProviderIngressScope {
    // A scope always starts open. It is only aborted by an explicit stop/reset
    // (markAborted -> abortPreProviderIngress) that lands while the scope is
    // still tracked here. A lingering stop/reset flag from a *prior* fence
    // must not retroactively block a *new* message's ingress: ordinary
    // durable admission (db.admitMessage) already owns queuing/coalescing
    // once the pre-provider claim succeeds.
    const scope: PreProviderIngressScope = { controller: new AbortController(), state: "preparing" };
    let scopes = this.preProviderIngressScopes.get(lane);
    if (!scopes) {
      scopes = new Set<PreProviderIngressScope>();
      this.preProviderIngressScopes.set(lane, scopes);
    }
    scopes.add(scope);
    return scope;
  }

  abortPreProviderIngress(lane: string): number {
    const scopes = this.preProviderIngressScopes.get(lane);
    if (!scopes) return 0;
    let aborted = 0;
    for (const scope of scopes) {
      if (scope.state !== "preparing") continue;
      scope.state = "aborted";
      scope.controller.abort();
      aborted += 1;
    }
    return aborted;
  }

  claimPreProviderIngress(lane: string, scope: PreProviderIngressScope): boolean {
    const scopes = this.preProviderIngressScopes.get(lane);
    if (!scopes?.has(scope) || scope.state !== "preparing" || scope.controller.signal.aborted) return false;
    scope.state = "claimed";
    scopes.delete(scope);
    if (scopes.size === 0) this.preProviderIngressScopes.delete(lane);
    return true;
  }

  clearPreProviderIngress(lane: string, scope: PreProviderIngressScope): void {
    const scopes = this.preProviderIngressScopes.get(lane);
    if (!scopes) return;
    scopes.delete(scope);
    if (scopes.size === 0) this.preProviderIngressScopes.delete(lane);
  }

  preProviderIngressCount(lane?: string): number {
    if (lane) return this.preProviderIngressScopes.get(lane)?.size ?? 0;
    let count = 0;
    for (const scopes of this.preProviderIngressScopes.values()) count += scopes.size;
    return count;
  }

  getDrainer(lane: string): LaneDrainer | undefined { return this.laneDrainers.get(lane); }
  setDrainer(lane: string, drainer: LaneDrainer): void {
    this.clearRecovery(lane);
    this.laneDrainers.set(lane, drainer);
  }
  clearDrainer(lane: string, expected?: LaneDrainer): void {
    if (!expected || this.laneDrainers.get(lane) === expected) this.laneDrainers.delete(lane);
  }

  scheduleRecovery(lane: string, delayMs: number, attempt: LaneRecoveryAttempt): void {
    const existing = this.laneRecoveries.get(lane);
    if (existing) {
      existing.attempt = attempt;
      existing.delayMs = Math.max(1, delayMs);
      existing.generation += 1;
      return;
    }

    const state: LaneRecoveryState = {
      attempt,
      delayMs: Math.max(1, delayMs),
      generation: 0,
      timer: null,
      running: false,
    };
    this.laneRecoveries.set(lane, state);

    const arm = () => {
      if (this.laneRecoveries.get(lane) !== state || state.timer || state.running) return;
      state.timer = setTimeout(() => {
        state.timer = null;
        state.running = true;
        const generation = state.generation;
        void state.attempt()
          .then((done) => {
            if (this.laneRecoveries.get(lane) !== state) return;
            if (done && state.generation === generation) {
              this.laneRecoveries.delete(lane);
              return;
            }
            state.running = false;
            arm();
          })
          .catch((error) => {
            console.error(`[queue-recovery] durable recovery attempt failed lane=${lane}`, error);
            if (this.laneRecoveries.get(lane) !== state) return;
            state.running = false;
            arm();
          });
      }, state.delayMs);
      state.timer.unref();
    };

    arm();
  }

  clearRecovery(lane: string): void {
    const state = this.laneRecoveries.get(lane);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.laneRecoveries.delete(lane);
  }

  getFinalDelivery(lane: string): FinalDeliveryPhase | undefined { return this.finalDeliveryPhases.get(lane); }
  hasFinalDelivery(lane: string): boolean { return this.finalDeliveryPhases.has(lane); }
  setFinalDelivery(lane: string, phase: FinalDeliveryPhase): void { this.finalDeliveryPhases.set(lane, phase); }
  clearFinalDelivery(lane: string, expected?: FinalDeliveryPhase): void {
    if (!expected || this.finalDeliveryPhases.get(lane) === expected) this.finalDeliveryPhases.delete(lane);
  }

  setAugmentedTask(lane: string, task: AugmentedTask): void { this.augmentedTasks.set(lane, task); }
  getAugmentedTask(lane: string): AugmentedTask | undefined { return this.augmentedTasks.get(lane); }
  clearAugmentedTask(lane: string, runId?: string): void {
    if (!runId || this.augmentedTasks.get(lane)?.runId === runId) this.augmentedTasks.delete(lane);
  }

  getSteering(lane: string): Omit<LaneSteering, "end"> | undefined { return this.steerings.get(lane); }
  /** An acknowledgement belongs to its turn: one that is still missing when the
   * turn ends is lost, and cannot reach the lane's next Run. */
  setSteerHandle(lane: string, steer: LaneSteerHandle, turn?: SteeredTurn): void {
    this.steerings.get(lane)?.end();
    let end!: () => void;
    const ended = new Promise<never>((_resolve, reject) => {
      end = () => reject(new Error("provider turn ended before it acknowledged steering"));
    });
    ended.catch(() => undefined);
    this.steerings.set(lane, { turn, end, steer: (prompt) => Promise.race([steer(prompt), ended]) });
  }
  /** End steering with its turn and wait for the dispositions of submitted input. */
  async clearSteerHandle(lane: string): Promise<void> {
    this.steerings.get(lane)?.end();
    this.steerings.delete(lane);
    await this.steeringWork.get(lane);
  }
  /** One steering submission at a time, in arrival order. Never blocks cancellation. */
  steerInOrder<T>(lane: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.steeringWork.get(lane) ?? Promise.resolve()).then(operation);
    const settled: Promise<void> = result.then(() => undefined, () => undefined).then(() => {
      if (this.steeringWork.get(lane) === settled) this.steeringWork.delete(lane);
    });
    this.steeringWork.set(lane, settled);
    return result;
  }

  // markAborted is also used by the interrupt busy-mode
  // replacement path (see BridgeEngine._cancelLane), where it must NOT tear
  // down other in-flight pre-provider ingress scopes (e.g. a concurrently
  // arriving message's voice transcription) that are legitimately queuing
  // for the same lane. Only a real /stop fences pre-provider ingress; callers
  // that mean an actual stop call abortPreProviderIngress explicitly.
  markAborted(lane: string): void {
    this.abortedChats.add(lane);
  }
  clearAborted(lane: string): void { this.abortedChats.delete(lane); }
  isAborted(lane: string): boolean { return this.abortedChats.has(lane); }

  markResetting(lane: string): void { this.resettingChats.add(lane); }
  clearResetting(lane: string): void { this.resettingChats.delete(lane); }
  isResetting(lane: string): boolean { return this.resettingChats.has(lane); }

  dispose(): void {
    for (const lane of [...this.laneRecoveries.keys()]) {
      this.clearRecovery(lane);
    }
  }
}

/** Remote ACP cancellation keeps its existing durable key format, scoped
 * to the exact Run; only its owning process or lane recovery may settle it. */
export function remoteStopKey(runId: string): string { return `outward-cancel:${runId}`; }
export function stopFenceKey(chatKey: string): string { return `outward-stop-fence:${chatKey}`; }

function laneSettlementProven(db: BridgeDb, surface: string, chatKey: string, runIds?: readonly string[]): boolean {
  const running = runIds
    ? runIds.some((id) => db.getRun(id)?.status === "running")
    : db.listRunningRuns(surface).some((run) => run.chat_id === chatKey);
  return !running && !db.hasExecutionLaneLock(surface, chatKey);
}

export async function waitForLaneSettlement(
  db: BridgeDb, surface: string, chatKey: string, waitMs: number,
  runIds?: readonly string[], pollMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (!laneSettlementProven(db, surface, chatKey, runIds)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return true;
}

export async function requestRemoteCancellation(
  db: BridgeDb, surface: string, chatKey: string, waitMs: number, expectedRunId?: string,
): Promise<boolean> {
  const runIds = db.runInTransaction(() => {
    const ids = db.listRunningRuns(surface).filter(run => run.chat_id === chatKey &&
      (!expectedRunId || run.run_id === expectedRunId)).map(run => run.run_id);
    for (const runId of ids) db.setSetting(remoteStopKey(runId), new Date().toISOString());
    return ids;
  });
  // A busy action belongs to the Run observed at admission, not a later successor.
  if ((expectedRunId && !runIds.length) || laneSettlementProven(db, surface, chatKey, runIds)) return true;
  // Requests whose owner died never get consumed; retain the existing expiry.
  db.raw.prepare("DELETE FROM settings WHERE key LIKE 'outward-cancel:%' AND (value IS NULL OR value < ?)")
    .run(new Date(Date.now() - 60 * 60 * 1000).toISOString());
  return waitForLaneSettlement(db, surface, chatKey, waitMs, runIds, 50);
}

/** Messaging's foreign owner is recovered only by the existing exact-owner
 * recovery policy; local process containment may precede irreversible delivery. */
export async function waitForForeignLaneRelease(
  db: BridgeDb, surface: string, chatKey: string, recovered: (runs: RunningRun[]) => void,
): Promise<void> {
  while (db.raw.open && db.heldLaneKeys(surface).includes(chatKey)) {
    recovered(db.recoverLane(surface, chatKey));
    await new Promise((resolve) => { setTimeout(resolve, db.lockHeartbeatMs).unref(); });
  }
}

export function clearSettledStopFence(
  db: BridgeDb, surface: string, chatKey: string, hasDeferred: () => boolean,
): boolean {
  return db.runInTransaction(() => {
    if (!laneSettlementProven(db, surface, chatKey) || hasDeferred()) return false;
    // Post-Stop queue rows belong to the next Run, not the stopped one.
    db.raw.prepare("DELETE FROM settings WHERE key = ?").run(stopFenceKey(chatKey));
    return true;
  });
}

export function reconcileStopFences(
  db: BridgeDb, surface: string, hasDeferred: (chatKey: string) => boolean,
): void {
  const prefix = "outward-stop-fence:";
  const rows = db.raw.prepare("SELECT key FROM settings WHERE key LIKE ? ORDER BY key")
    .all(`${prefix}%`) as Array<{ key: string }>;
  for (const { key } of rows) {
    const chatKey = key.slice(prefix.length);
    clearSettledStopFence(db, surface, chatKey, () => hasDeferred(chatKey));
  }
}

/** Only the exact owner observes its durable request. */
export function watchRemoteCancellation(
  db: BridgeDb, runId: string, ownsRun: () => boolean, cancel: () => void,
): NodeJS.Timeout {
  const timer = setInterval(() => {
    try {
      if (ownsRun() && db.getSetting(remoteStopKey(runId))) cancel();
    } catch { /* a transient read failure is retried on the next tick */ }
  }, 200);
  timer.unref();
  return timer;
}

const coordinatorByDb = new WeakMap<BridgeDb, Map<string, ExecutionLaneCoordinator>>();

export function executionLaneCoordinator(db: BridgeDb, surfaceIdentity: string): ExecutionLaneCoordinator {
  let bySurface = coordinatorByDb.get(db);
  if (!bySurface) {
    bySurface = new Map<string, ExecutionLaneCoordinator>();
    coordinatorByDb.set(db, bySurface);
    (db as any).onClose?.(() => {
      for (const coordinator of bySurface!.values()) {
        coordinator.dispose();
      }
      coordinatorByDb.delete(db);
    });
  }

  let coordinator = bySurface.get(surfaceIdentity);
  if (!coordinator) {
    coordinator = new ExecutionLaneCoordinator();
    bySurface.set(surfaceIdentity, coordinator);
  }
  return coordinator;
}
