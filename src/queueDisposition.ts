/**
 * Core owns what happens to an accepted queue row, for every surface.
 *
 * Two durable marks decide it: `admitted_run_id` (a Run was created for the row)
 * and `steered_run_id` (the row was submitted into a running provider turn).
 * A marked row is never executed again; only its disposition is recorded.
 * Transports supply a projection (receipt, history) that commits with it.
 */
import { EVENT_RECEIPT_CORRELATION_PREFIX, eventReceiptIds } from "./interactiveIngress.js";
import { WORKSTREAM_COLLABORATION_PREFIX, type BridgeDb, type ExecutionLaneHandle } from "./db.js";
import { resolveLaneBusyMessageMode, type BusyMessageMode } from "./busyMessageMode.js";
import { executionLaneCoordinator, remoteStopKey, stopFenceKey, type AugmentedTask, type SteeredTurn } from "./executionLaneCoordinator.js";
import { persistAugmentFallback } from "./augmentFallback.js";
import { hasPendingCapacityWait, cancelPendingRunContinuation, listRunContinuations, ordinaryContinuationAdmission, ordinarySuccessorDisposition, RUN_CONTINUATION_PREFIX, settleCollaborationTask, settleRunContinuation, type RunContinuation } from "./runContinuation.js";
import { linkScheduledOccurrenceRun, markScheduledOccurrenceFailed, SCHEDULED_OCCURRENCE_PREFIX } from "./scheduledRunCorrelation.js";

/** Evaluate admission inside the same transaction as the lane or queue claim.
 * Transport consent/defaults are inputs; only Core decides whether existing
 * work may be interrupted or augmented. A capacity wait owns its lane until
 * its exact claimed successor is admitted or the wait is settled. */
export function messageAdmissionPolicy(
  db: BridgeDb, surface: string, chatKey: string, defaultMode: BusyMessageMode, queueOnly: boolean,
  capacityResume?: { id: string; claimToken: string; sessionId: string },
): { blocked: "stop" | "capacity" | null; capacitySuccessor: boolean; mode: BusyMessageMode; action: BusyMessageMode; actionRunId?: string } {
  const coordinator = executionLaneCoordinator(db, surface);
  const lane = JSON.stringify([surface, chatKey]);
  const capacitySuccessor = Boolean(capacityResume && listRunContinuations(db, surface).some(wait =>
    wait.id === capacityResume.id && wait.claimToken === capacityResume.claimToken &&
    wait.state === "claimed" && wait.capacityWait && wait.chatKey === chatKey &&
    wait.outward?.sessionId === capacityResume.sessionId));
  const blocked = coordinator.getCancellation(lane)?.mode === "stop" ||
    (surface === "acp:outward" && db.getSetting(stopFenceKey(chatKey))) ? "stop"
    : hasPendingCapacityWait(db, surface, chatKey, capacitySuccessor ? capacityResume!.id : undefined) ? "capacity" : null;
  const mode = queueOnly ? "queue" : resolveLaneBusyMessageMode(db, surface, chatKey, defaultMode);
  const activeRun = mode !== "queue" && !blocked && !coordinator.hasFinalDelivery(lane)
    ? db.listRunningRuns(surface).find(run => run.chat_id === chatKey) : undefined;
  return { blocked, capacitySuccessor, mode, action: activeRun ? mode : "queue", actionRunId: activeRun?.run_id };
}

export interface QueueDisposition {
  /** `uncertain`: a provider may have consumed the input; it is never retried. */
  status: "done" | "failed" | "cancelled" | "expired" | "uncertain";
  runId?: string;
  reason?: string;
  /** Retained with an uncertain acknowledgement; never implies it was injected. */
  prompt?: string;
}

/** Runs inside the settlement transaction; a throw rolls the disposition back. */
export type QueueProjection = (correlationKey: string, disposition: QueueDisposition) => void;

interface QueueRow { id: number; chatKey: string; scheduledOccurrenceKey: string | null; prompt?: string }

/** Settle the durable origin (receipt, routine occurrence or wake) behind one queue key. */
export function settleQueueCorrelation(
  db: BridgeDb, correlationKey: string, disposition: QueueDisposition, claimToken?: string,
): QueueDisposition {
  const { status, runId, reason } = disposition;
  if (correlationKey.startsWith(WORKSTREAM_COLLABORATION_PREFIX)) {
    const receipt = db.getWorkstreamCollaborationReceipt(correlationKey);
    if (!receipt) return { ...disposition, status: "failed", reason: "collaboration_receipt_missing" };
    settleCollaborationTask(db, receipt, status, runId, reason);
  } else if (correlationKey.startsWith(EVENT_RECEIPT_CORRELATION_PREFIX)) {
    for (const receiptId of eventReceiptIds(correlationKey)) {
      if (runId) db.linkEventReceiptRun(receiptId, runId);
      db.finishEventReceipt(receiptId, {
        status: status === "done" ? "completed" : status === "cancelled" ? "cancelled" : status === "uncertain" ? "ambiguous" : "failed",
        ...(status === "uncertain" ? { preservePayload: true } : {}),
        ...(runId ? { result_reference: runId } : { error_class: reason ?? status }),
      });
    }
  } else if (correlationKey.startsWith(SCHEDULED_OCCURRENCE_PREFIX)) {
    if (!runId || !linkScheduledOccurrenceRun(db, correlationKey, runId)) {
      markScheduledOccurrenceFailed(db, correlationKey, reason ?? status);
    }
  } else if (correlationKey.startsWith(RUN_CONTINUATION_PREFIX)) {
    const id = correlationKey.slice(RUN_CONTINUATION_PREFIX.length);
    if (!runId) {
      // Stop cancels a wake whoever claimed it; every other refusal needs the claim.
      if (status === "cancelled") cancelPendingRunContinuation(db, id, reason ?? "cancelled");
      else settleRunContinuation(db, id, status === "expired" ? "expired" : "failed", reason, Date.now(), claimToken);
      return disposition;
    }
    const wake = listRunContinuations(db).find((item) => item.id === id);
    const successor = wake?.successorRunId === runId ? ordinarySuccessorDisposition(db, wake) : null;
    if (successor) settleRunContinuation(db, id, successor.outcome, successor.error, Date.now(), claimToken);
    // A finished exchange without an objective outcome is not a completed wake.
    if (successor?.outcome === "failed") return { ...disposition, status: "failed", reason: successor.error };
  }
  return disposition;
}

/** Retire a claimed row that Core or its transport refuses to execute. No Run exists for it. */
export function refuseQueuedMessage(
  db: BridgeDb, lane: ExecutionLaneHandle, row: QueueRow, disposition: QueueDisposition,
  project?: QueueProjection, claimToken?: string, detail?: string,
): boolean {
  return db.runInTransaction(() => {
    const admission = db.getPendingAdmission(lane, row.id);
    if (!admission || admission.admittedRunId || admission.steeredRunId) return false;
    if (!db.completePendingMsg(lane, row.id)) return false;
    if (row.scheduledOccurrenceKey) {
      // Origins keep the readable detail; receipts keep the stable reason code.
      settleQueueCorrelation(db, row.scheduledOccurrenceKey, { ...disposition, reason: detail ?? disposition.reason }, claimToken);
      project?.(row.scheduledOccurrenceKey, disposition);
    }
    return true;
  });
}

/**
 * Give every already admitted or steered claim its durable disposition before
 * any new work is considered. A stale admitted row is settled from durable
 * state before another row is considered.
 */
export function retireAdmittedMessages<T extends QueueRow>(
  db: BridgeDb, lane: ExecutionLaneHandle, rows: readonly T[], project?: QueueProjection,
): { marked: boolean; retired: Array<{ row: T; disposition: QueueDisposition }> } {
  const marked = rows.flatMap((row) => {
    const admission = db.getPendingAdmission(lane, row.id);
    return admission?.admittedRunId || admission?.steeredRunId ? [{ row, ...admission }] : [];
  });
  const retired: Array<{ row: T; disposition: QueueDisposition }> = [];
  for (const { row, admittedRunId, steeredRunId } of marked) {
    const ownRun = () => {
      const run = admittedRunId ? db.getRun(admittedRunId) : null;
      return run?.surface_identity === lane.surface && run.chat_id === lane.chatKey ? run : null;
    };
    // This lane is owned now, so a Run still marked running lost its settlement.
    const abandoned = ownRun()?.status === "running";
    const disposition = db.runInTransaction(() => {
      if (abandoned) db.settleInterruptedRun(lane, admittedRunId!);
      const run = ownRun();
      const key = row.scheduledOccurrenceKey;
      const token = key?.startsWith(RUN_CONTINUATION_PREFIX) ? queuedWake(db, lane.surface, row)?.claimToken : undefined;
      let result: QueueDisposition = steeredRunId
        ? { status: "uncertain", reason: "steering_interrupted", runId: steeredRunId, prompt: row.prompt }
        : run ? { status: run.status, runId: admittedRunId!, ...(run.status === "failed" ? { reason: run.error ?? "interrupted" } : {}) }
        : { status: "failed", reason: db.getRun(admittedRunId!) ? "run_authority_lost" : "interrupted" };
      if (!db.completePendingMsg(lane, row.id)) return null;
      if (key) {
        // The steered-into Run belongs to another request; it is not this origin's successor.
        const origin = settleQueueCorrelation(db, key, steeredRunId ? { ...result, runId: undefined } : result, token);
        result = { ...result, status: origin.status };
        project?.(key, result);
      }
      return result;
    });
    if (disposition) retired.push({ row, disposition });
  }
  return { marked: marked.length > 0, retired };
}

function queuedWake(db: BridgeDb, surface: string, row: QueueRow): RunContinuation | undefined {
  const id = row.scheduledOccurrenceKey!.slice(RUN_CONTINUATION_PREFIX.length);
  return listRunContinuations(db, surface).find((item) => item.id === id && item.queuedClaim?.messageId === row.id &&
    item.queuedClaim.token === item.claimToken);
}

/** Core's authority check for a queued ordinary wake. A refused wake is settled
 * and its row retired here, whichever surface accepted it. */
export function authoriseQueuedWake(
  db: BridgeDb, lane: ExecutionLaneHandle, row: QueueRow, project?: QueueProjection,
): { kind: "none" } | { kind: "authorised"; wake: RunContinuation; claimToken: string } | { kind: "refused" } {
  if (!row.scheduledOccurrenceKey?.startsWith(RUN_CONTINUATION_PREFIX)) return { kind: "none" };
  const wake = queuedWake(db, lane.surface, row);
  const admitted = wake && ordinaryContinuationAdmission(db, { surfaceIdentity: lane.surface, chatKey: lane.chatKey },
    wake.id, wake.claimToken, row.id);
  if (admitted) return { kind: "authorised", wake: admitted, claimToken: admitted.claimToken! };
  const expired = wake?.state === "claimed" && Date.parse(wake.expiresAt) <= Date.now();
  refuseQueuedMessage(db, lane, row, expired
    ? { status: "expired", reason: "continuation_expired" }
    : { status: "failed", reason: "ordinary_continuation_authority_lost" }, project, wake?.claimToken);
  return { kind: "refused" };
}

/** `uncertain` covers a lost, failed or protocol-violating acknowledgement. */
export type SteerVerdict = "injected" | "not_injected" | "uncertain";

/**
 * Submit claimed rows into the lane's running provider turn. The mark commits
 * before the provider boundary, so no crash, lease loss or transport failure
 * can turn the same instruction into a second execution. Only the provider's
 * explicit `promptRequired` proves non-injection and returns the rows to the queue.
 */
export async function steerClaimedMessages(db: BridgeDb, input: {
  lane: ExecutionLaneHandle;
  rows: readonly { id: number; prompt: string; scheduledOccurrenceKey: string | null }[];
  steer: (prompt: string) => Promise<{ outcome: string }>;
  mayBegin?: () => boolean;
  /** History and receipts. `owned` is false once Stop or recovery took the rows. */
  project: (verdict: SteerVerdict, owned: boolean) => void;
}): Promise<{ verdict: SteerVerdict; owned: boolean; detachedTurn: boolean }> {
  const { lane, rows } = input;
  const ids = rows.map((row) => row.id);
  const begun = db.runInTransaction(() => input.mayBegin?.() !== false && db.markPendingSteered(lane, ids));
  if (!begun) {
    for (const id of ids) db.releasePendingClaim(lane, id);
    return { verdict: "not_injected", owned: false, detachedTurn: false };
  }
  let outcome: string | null = null;
  try { outcome = (await input.steer(rows.map((row) => row.prompt).join("\n\n"))).outcome; }
  catch (error) { console.warn(`[steering] acknowledgement lost surface=${lane.surface} chatKey=${lane.chatKey}`, error); }
  const verdict: SteerVerdict = outcome === "injected" ? "injected" : outcome === "promptRequired" ? "not_injected" : "uncertain";
  const owned = db.runInTransaction(() => {
    const stillOwned = ids.every((id) => db.ownsPendingClaim(lane, id));
    input.project(verdict, stillOwned);
    if (verdict === "not_injected") db.clearPendingSteered(lane, ids);
    else if (stillOwned) {
      for (const { id, prompt, scheduledOccurrenceKey: key } of rows) {
        if (key) settleQueueCorrelation(db, key, verdict === "injected"
          ? { status: "done", runId: db.getPendingAdmission(lane, id)!.steeredRunId! }
          : { status: "uncertain", reason: "steering_unconfirmed", prompt });
      }
      db.retireSteeredMsgs(lane, ids);
    }
    return stillOwned;
  });
  return { verdict, owned, detachedTurn: outcome === "startedNewTurn" };
}


type AugmentRow = ReturnType<BridgeDb["dequeueMsgs"]>[number];
type SteeredRows = ReturnType<BridgeDb["claimSteerableMsgs"]>;

/** Core owns the entire accepted augment decision. Transports only project
 * evidence and prepare/retire their own attachments. Cancellation is requested
 * after serialization, because provider settlement itself waits for steering. */
export async function augmentQueuedMessages(db: BridgeDb, lane: ExecutionLaneHandle, runId: string, options: {
  queueId?: number;
  mayBegin?: () => boolean;
  accepts?: (row: AugmentRow) => boolean;
  project: (rows: SteeredRows, verdict: SteerVerdict, owned: boolean, turn?: SteeredTurn) => void;
  prepareAttachments?: (task: AugmentedTask, row: AugmentRow) => Promise<{
    attachments: readonly string[];
    cleanup: (committed: boolean) => Promise<void>;
  } | null>;
  onAmended?: () => void;
  contain: (mode: "augment" | "interrupt") => Promise<void>;
}): Promise<AugmentRow | null> {
  const coordinator = executionLaneCoordinator(db, lane.surface);
  const key = JSON.stringify([lane.surface, lane.chatKey]);
  const task = coordinator.getAugmentedTask(key);
  const ownsRun = () => {
    const run = db.getRun(runId);
    return task?.runId === runId && coordinator.getAugmentedTask(key) === task &&
      run?.status === "running" && run.surface_identity === lane.surface && run.chat_id === lane.chatKey &&
      db.ownsLock(lane);
  };
  const current = () => ownsRun() && !coordinator.hasCancellation(key) && !coordinator.isAborted(key) &&
    !coordinator.hasFinalDelivery(key) && !db.getSetting(remoteStopKey(runId)) &&
    (lane.surface !== "acp:outward" || !db.getSetting(stopFenceKey(lane.chatKey))) &&
    task?.authorised?.() !== false;
  const mayBegin = () => current() && options.mayBegin?.() !== false;
  const leading = () => db.leadingAugmentMsgs(lane, task?.actorId, task?.activeRowIds, options.queueId);
  const result = await coordinator.steerInOrder(key, async () => {
    if (!task || !mayBegin()) return null;
    const fallback = async () => {
      // While private snapshot bytes are read, claim the exact row so Stop
      // defers deletion until its lane has settled. No new durable state.
      const row = db.runInTransaction(() => {
        if (!mayBegin()) return null;
        const first = leading()[0];
        if (!first || options.accepts?.(first) === false) return null;
        if (options.prepareAttachments && !db.claimPendingMsgs(lane, [first.id]).length) return null;
        return first;
      });
      if (!row) return false;
      let prepared: Awaited<ReturnType<NonNullable<typeof options.prepareAttachments>>> = null;
      let committed = false;
      try {
        if (options.prepareAttachments) {
          prepared = await options.prepareAttachments(task, row);
          if (!prepared) return false;
        }
        committed = db.runInTransaction(() => {
          if (options.prepareAttachments) {
            if (!db.ownsPendingClaim(lane, row.id)) return false;
            db.releasePendingClaim(lane, row.id);
          }
          if (!mayBegin() || leading()[0]?.id !== row.id || options.accepts?.(row) === false) return false;
          return persistAugmentFallback(db, lane, task.prompt, row, prepared?.attachments ?? [...task.attachments, ...row.attachments]);
        });
        if (committed) options.onAmended?.();
        return committed;
      } finally {
        if (options.prepareAttachments && !committed) db.releasePendingClaim(lane, row.id);
        await prepared?.cleanup(committed);
      }
    };
    const steering = coordinator.getSteering(key);
    if (!steering) return { mode: await fallback() ? "augment" as const : null, unconfirmed: null };
    const rows = db.runInTransaction(() => {
      const first = leading()[0];
      if (!mayBegin() || !first || options.accepts?.(first) === false) return [];
      return db.claimSteerableMsgs(lane, task.actorId, task.activeRowIds, options.queueId);
    });
    if (!rows.length) return { mode: leading().some(row => row.attachments.length) && await fallback() ? "augment" as const : null, unconfirmed: null };
    const { verdict, owned, detachedTurn } = await steerClaimedMessages(db, {
      lane, rows, steer: steering.steer, mayBegin,
      project: (verdict, owned) => options.project(rows, verdict, owned, steering.turn),
    });
    if (verdict === "injected" && steering.turn) steering.turn.recorded = true;
    if (detachedTurn) return { mode: "interrupt" as const, unconfirmed: owned ? rows[0] : null };
    if (verdict === "uncertain" || !owned) return { mode: null, unconfirmed: verdict === "uncertain" && owned ? rows[0] : null };
    const resume = (verdict === "not_injected" || leading().some(row => row.attachments.length)) && await fallback();
    return { mode: resume ? "augment" as const : null, unconfirmed: null };
  });
  // Detached work has already crossed the provider boundary. Containment
  // needs the original Run/acquisition, not permission to submit new work.
  if (result?.mode && (result.mode === "interrupt" ? ownsRun() : current())) {
    const mode = result.mode;
    if (mode === "interrupt") {
      console.error(`[steering] provider returned "startedNewTurn" on lane ${key}; containing its provider process`);
      void options.contain(mode).catch(error => console.error("[steering] detached steering cancellation failed", error));
    } else {
      try { await options.contain(mode); }
      catch (error) { console.warn("[steering] augment cancellation containment failed; queued follow-up retained", error); }
    }
  }
  return result?.unconfirmed ?? null;
}
