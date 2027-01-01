import { outwardEventSession, recordWorkstreamStateChange, workstreamEventFacts } from "../workstreamChangeProjection.js";
import { WorkstreamChangeLog } from "../repositories/workstreamChangeLog.js";
import type { DeskArtifact } from "../acpServer/artifacts.js";
import { captureCollaborationOriginSession, retireShownReportWakes } from "../workstreamCollaboration.js";
import type { BridgeDb, ExecutionLaneHandle } from "../db.js";
import { RunRepository } from "../repositories/runRepository.js";
import { clearRunTelemetry, finalizeRunTelemetry } from "../runTelemetry.js";
import type { BridgeEvent } from "./types.js";
import type { ConversationIdentity } from "../conversationIdentity.js";
import { rolloutAllowsNativeDispatch } from "../rolloutAdmissionGate.js";
import { cancelOriginatingOrdinaryContinuation, listRunContinuations, requestRunContinuation, requeueContinuationAfterCapacity, settleCollaborationTask, type RequestRunContinuationInput, type RunContinuation } from "../runContinuation.js";
import { providerCapacityWaitPolicy, type CapacityRetryOpportunity } from "../providers/capacityRetryTiming.js";
import type { RouteableBotKind } from "../types.js";
import { settleQueueCorrelation, type QueueProjection } from "../queueDisposition.js";

interface CapacityFailureDisposition {
  exhausted: boolean;
  opportunity?: CapacityRetryOpportunity;
  authRequired: boolean;
  requiresInspection?: boolean;
  reconciliationUsed?: true;
  resume?: { id: string; claimToken: string };
  /** The transport has authorised unattended recovery and retained its input. */
  newWait?: () => Pick<RequestRunContinuationInput, "continuationId" | "retainedPendingMessageIds" | "delivery" | "outward" | "reconciliationUsed">;
}

type SettledStatus = "done" | "cancelled" | "failed";

/** Everything Core needs to settle one admitted Run. Transports only project. */
interface AcceptedRunSettlement {
  lane: ExecutionLaneHandle;
  runId: string;
  /** Claimed queue rows this Run consumed, and the origin keys it answers. */
  pendingIds: readonly number[];
  correlationKeys: readonly string[];
  claimToken?: string;
  terminal:
    /** `store` holds the staged completion or cancellation event. */
    | { status: "done"; store: EventStore; text?: string; sessionId?: string | null }
    | { status: "cancelled"; reason: string; store?: EventStore }
    | { status: "failed"; reason: string; text?: string; capacity?: CapacityFailureDisposition; store?: EventStore };
  /** Stop evidence, re-read inside the settlement transaction; it outranks every outcome. */
  stopped?: () => string | null;
  /** Transport history and session projection, before the Run becomes terminal. */
  project?: (status: SettledStatus | "deferred", store: EventStore) => void;
  /** Domain receipt/goal projection of the actual terminal CAS, including a prior cancellation. */
  projectTerminal?: (status: SettledStatus) => void;
  projectReceipt?: QueueProjection;
  /** This process is shutting down, so the Run's ending is not its own. */
  interrupted?: () => boolean;
  projectDeferred?: (wait: RunContinuation | null) => void;
  retainedArtifacts?: readonly Pick<DeskArtifact, "id" | "runId" | "mimeType" | "size">[];
}

type AcceptedRunResult =
  /** `retained`: no Run was admitted. `fenced`: Stop or recovery owns the input. */
  | { kind: "retained" | "fenced" }
  /** An upgrade stopped this Run: it stays running for the upgrade to resume and settle. */
  | { kind: "held" }
  | { kind: "terminal"; status: SettledStatus }
  | { kind: "deferred"; wait: RunContinuation | null };

const TERMINAL_SETTLEMENT_RETRY_DELAY_MS = 250;

/**
 * A dropped bridge_runs/bridge_events write leaves a run permanently
 * unauditable, with no trace it ever happened. Warn with only run/chat
 * identifiers — several event payloads carry prompt or response text, which
 * must never reach logs.
 */
function warnPersistenceFailure(phase: "collect" | "finalize", runId: string, chatKey: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  console.warn(`[EventStore.${phase}] dropped a persistence write runId=${runId} chatKey=${chatKey}: ${reason}`);
}

/**
 * Persists BridgeEvents to the database.
 * Extracted from BridgeEngine._createEventContext() so the persistence logic
 * is independently testable and not coupled to the engine's private state.
 */
export class EventStore {
  private db: BridgeDb;
  private readonly identity?: ConversationIdentity;
  private seq = 0;
  private runInserted = false;
  private terminalPersisted = false;
  private pendingCompleted: Extract<BridgeEvent, { type: "run.completed" }> | null = null;
  private pendingCancelled: Extract<BridgeEvent, { type: "run.cancelled" }> | null = null;
  private lastFailed: Extract<BridgeEvent, { type: "run.failed" }> | null = null;
  private attemptFailurePersisted = false;

  constructor(db: BridgeDb, identityOrExistingRunId?: ConversationIdentity | string, existingRunId?: string) {
    this.db = db;
    const identity = typeof identityOrExistingRunId === "string" ? undefined : identityOrExistingRunId;
    this.identity = identity;
    const resumedRunId = typeof identityOrExistingRunId === "string" ? identityOrExistingRunId : existingRunId;
    if (resumedRunId) {
      const run = db.getRun(resumedRunId);
      if (run?.status === "running") {
        this.runInserted = true;
        this.seq = db.getEventsForRun(resumedRunId).reduce((max, event) => Math.max(max, Number(event.seq) || 0), 0);
      }
    }
  }

  /** Admit before provider dispatch; claimed input and the Run share one
   * durable transaction on both interactive surfaces. */
  admitRun(runId: string, chatKey: string, bot: string, pending: { handle: ExecutionLaneHandle; ids: readonly number[] }): void {
    if (this.runInserted) throw new Error("Run already admitted");
    this.db.runInTransaction(() => {
      this.db.insertRun(runId, this._identityFor(chatKey), bot, pending.handle);
      if (pending.ids.length) this.db.linkPendingMsgsToRun(pending.handle, pending.ids, runId);
    });
    this.runInserted = true;
  }

  collect(event: BridgeEvent): void {
    try {
      if (event.type === "run.started") {
        this._persistRunStart(event);
      } else if (event.type === "run.cancelled") {
        // Stage like run.completed so Run, queue and originating continuation
        // settle together inside settleAcceptedRun's transaction.
        this.pendingCancelled = event;
      } else if (event.type === "run.failed") {
        this._persistAttemptFailure(event);
      } else if (event.type === "acp.event" || event.type === "run.diagnostic") {
        this._persistNonTerminal(event);
      }
      // run.completed is deferred — call queueCompleted() then finalize()
    } catch (error) {
      // Persistence errors must never propagate into the execution path —
      // the CLI already ran and the user already got their answer.
      warnPersistenceFailure("collect", event.runId, event.chatKey, error);
    }
  }

  /** Store a run.completed event for deferred persistence via finalize(). */
  queueCompleted(event: Extract<BridgeEvent, { type: "run.completed" }>): void {
    this.pendingCompleted = event;
  }

  /** Legacy event-only callers retain best-effort delivery; admitted Runs
   * use strict persistence below and retry the entire settlement transaction. */
  finalize(): void {
    const event = this.pendingCompleted ?? this.pendingCancelled ?? this.lastFailed;
    if (!event) return;
    try {
      this.persistStagedTerminal();
      clearRunTelemetry(event.runId);
    } catch (error) {
      warnPersistenceFailure("finalize", event.runId, event.chatKey, error);
    } finally {
      this.clearStagedTerminal();
    }
  }

  private persistStagedTerminal(): void {
    if (this.pendingCompleted) {
      const event = this.pendingCompleted;
      this._persistTerminal({ ...event, telemetry: finalizeRunTelemetry(event.runId, event.bot, event.telemetry) });
    } else if (this.pendingCancelled) {
      this._persistTerminal(this.pendingCancelled);
    } else if (this.lastFailed && !this.terminalPersisted) {
      this._persistFailedTerminal(this.lastFailed);
    }
  }

  private clearStagedTerminal(): void {
    this.pendingCompleted = null;
    this.pendingCancelled = null;
    this.lastFailed = null;
  }

  /** Terminal writes use the RunRepository CAS. Retire only the failed/cancelled Run's ordinary wake,
   * never a separately owned provider-capacity wait. */
  private finalizeRun(runId: string, terminal: AcceptedRunSettlement["terminal"] | { status: "cancelled"; reason: string }): void {
    this.db.runInTransaction(() => {
      // A returned answer is evidence, not success, when the objective's required disposition is absent.
      if (terminal.status === "failed" && terminal.text !== undefined && this.pendingCompleted) {
        const event = this.pendingCompleted;
        const telemetry = finalizeRunTelemetry(event.runId, event.bot, event.telemetry);
        this._persistTerminal({ ...event, type: "run.failed", error: terminal.reason, telemetry });
      } else this.persistStagedTerminal();
      this.clearStagedTerminal();
      const run = this.db.getRun(runId);
      if (run?.status === "running") {
        if (terminal.status === "cancelled") this.db.updateRunCancelled(runId, terminal.reason);
        else if (terminal.status === "failed") this.db.updateRunFailed(runId, terminal.reason, terminal.text);
        else if (terminal.text !== undefined) this.db.updateRunCompleted(runId, terminal.text, terminal.sessionId ?? null);
      }
      const settled = this.db.getRun(runId);
      if (settled?.status === "failed" || settled?.status === "cancelled") {
        cancelOriginatingOrdinaryContinuation(this.db, runId, `originating Run ${settled.status}`);
      }
    });
  }

  /** Pure read used before staging an external attachment snapshot. The
   * settlement transaction rechecks this same policy under the lane fence. */
  static mayDeferCapacity(db: BridgeDb, runId: string, capacity?: CapacityFailureDisposition): boolean {
    const run = db.getRun(runId);
    return Boolean(run?.status === "running" && !run.outcome_status &&
      capacity?.exhausted && capacity.opportunity && (capacity.resume || capacity.newWait));
  }

  /**
   * The only settlement of an admitted Run: success, cancellation, failure and
   * capacity deferral on every surface. The Run, its queue rows, the durable
   * origin (receipt, routine or wake) and the transport projection commit
   * together, so a crash leaves either running work or one final disposition.
   */
  static settleAcceptedRun(db: BridgeDb, input: AcceptedRunSettlement): AcceptedRunResult {
    const { lane, runId } = input;
    const staged = input.terminal.store;
    // Staging is in-memory evidence until the enclosing transaction commits.
    const before = staged && { seq: staged.seq, runInserted: staged.runInserted, terminalPersisted: staged.terminalPersisted,
      pendingCompleted: staged.pendingCompleted, pendingCancelled: staged.pendingCancelled, lastFailed: staged.lastFailed,
      attemptFailurePersisted: staged.attemptFailurePersisted };
    try {
      const result = db.runWithLockFence(lane, (): AcceptedRunResult => {
        const run = db.getRun(runId);
        if (!run) return { kind: "retained" };
        if (run.surface_identity !== lane.surface || run.chat_id !== lane.chatKey) throw new Error("settlement Run authority lost");
        const session = outwardEventSession(db, run.surface_identity, run.chat_id);
        return recordWorkstreamStateChange(db, session, () => {
          const stopReason = input.stopped?.() ?? null;
          const terminal = stopReason ? { status: "cancelled" as const, reason: stopReason } : input.terminal;
          if (run.status === "running" && terminal.status !== "done" && stopReason !== "user"
              && input.interrupted?.() && !rolloutAllowsNativeDispatch(db.raw)) return { kind: "held" };
          const ids = [...new Set(input.pendingIds)];
          const owned = ids.filter((id) => db.ownsPendingClaim(lane, id));
          // Only Stop may have retired this Run's accepted rows before it settled.
          if (owned.length !== ids.length && terminal.status !== "cancelled") return { kind: "fenced" };
          const capacity = terminal.status === "failed" ? terminal.capacity : undefined;
          const defer = EventStore.mayDeferCapacity(db, runId, capacity);
          if (run.status === "running") {
            // A rolled-back settlement leaves staged events behind; they are not durable authority.
            // Cancellation and failure reuse the admission store when it already holds the staged event.
            const store = terminal.status === "done" ? terminal.store
              : (terminal.store ?? new EventStore(db, { surfaceIdentity: lane.surface, chatKey: lane.chatKey }, runId));
            input.project?.(defer ? "deferred" : terminal.status, store);
            store.finalizeRun(runId, terminal);
            if (db.getRun(runId)?.status !== terminal.status) throw new Error("terminal Run settlement unavailable");
          } else if (terminal.status === "done" && run.status !== "done") {
            throw new Error("Run was already settled without this result");
          }
          if (defer) return { kind: "deferred", wait: EventStore.transferToCapacityWait(db, input, capacity!, run.bot, owned) };
          const status: SettledStatus = db.getRun(runId).status;
          input.projectTerminal?.(status);
          if (status === "done") {
            captureCollaborationOriginSession(db, runId);
            retireShownReportWakes(db, runId);
          }
          for (const key of input.correlationKeys) {
            // Settle first: an absent projection must never skip the durable origin.
            const disposition = settleQueueCorrelation(db, key, {
              status, runId, ...(status === "failed" ? { reason: db.getRun(runId).error ?? undefined } : {}),
            }, input.claimToken);
            input.projectReceipt?.(key, disposition);
          }
          // Stop may already have retired the continuation before this Run settled.
          // The exact linked Run still owns its collaboration receipt.
          if (status === "cancelled") {
            const receipt = db.getActiveWorkstreamCollaborationForRun(runId);
            if (receipt) settleCollaborationTask(db, receipt, status, runId, db.getRun(runId).error ?? undefined);
          }
          if (!db.completePendingMsgs(lane, owned)) throw new Error("terminal settlement lost its queue claim");
          if (session && run.status === "running" && status !== "cancelled") {
            const data = { ...workstreamEventFacts(db, session, runId), runId };
            const log = new WorkstreamChangeLog(db.raw);
            if (status === "done") {
              log.append(session.cwd, { name: "workstream.run.completed", data: {
                ...data, outcome: db.getRun(runId).outcome_status ?? "unconfirmed",
              } });
              for (const artifact of input.retainedArtifacts ?? []) {
                if (artifact.runId !== runId) continue;
                log.append(session.cwd, { name: "workstream.artifact.created", data: {
                  ...data, artifactId: artifact.id, mimeType: artifact.mimeType, size: artifact.size,
                } });
              }
            } else {
              const category = capacity?.exhausted ? "capacity" : capacity?.authRequired ? "provider" : "unknown";
              log.append(session.cwd, { name: "workstream.run.failed", data: { ...data, category } });
            }
          }
          return { kind: "terminal", status };
        });
      });
      // Consume transient evidence only after the enclosing settlement commits.
      if (result.kind === "terminal" || result.kind === "deferred") clearRunTelemetry(runId);
      return result;
    } catch (error) {
      if (staged && before) Object.assign(staged, before);
      throw error;
    }
  }

  /** The lane was lost without a recovery that settled this Run. Its own owner
   * may still record that the Run ended fenced; the terminal CAS keeps any
   * settlement that another owner already made. */
  static settleFencedRun(db: BridgeDb, runId: string): void {
    const run = db.getRun(runId);
    if (run?.status === "running") {
      recordWorkstreamStateChange(db, outwardEventSession(db, run.surface_identity, run.chat_id),
        () => new EventStore(db, undefined, runId).finalizeRun(runId, { status: "cancelled", reason: "fenced" }));
    }
  }

  /**
   * Retry the terminal disposition of one already-admitted Run after its
   * provider attempt has ended. Re-read durable status and lane ownership on
   * every retry so a failed write can never replay provider execution or
   * overwrite a terminal result committed by another owner.
   */
  static async settleAcceptedRunToTerminal(
    db: BridgeDb,
    lane: ExecutionLaneHandle,
    runId: string,
    settle: () => AcceptedRunResult,
    onRetry: (attempt: number, error: unknown) => void,
    isSettled: () => boolean = () => db.getRun(runId)?.status !== "running",
  ): Promise<void> {
    for (let attempt = 1; db.raw.open; attempt += 1) {
      try {
        if (isSettled()) return;
        if (!db.ownsLock(lane)) {
          EventStore.settleFencedRun(db, runId);
          return;
        }
        const result = settle();
        if (result.kind === "fenced") {
          EventStore.settleFencedRun(db, runId);
          return;
        }
        if (result.kind === "retained") throw new Error("terminal Run settlement was not admitted");
        return;
      } catch (error) {
        onRetry(attempt, error);
        if (!db.raw.open) return;
        await new Promise((resolve) => setTimeout(resolve, TERMINAL_SETTLEMENT_RETRY_DELAY_MS));
      }
    }
  }

  private static transferToCapacityWait(
    db: BridgeDb, input: AcceptedRunSettlement, capacity: CapacityFailureDisposition, bot: string, ids: readonly number[],
  ): RunContinuation | null {
    const { lane, runId } = input;
    const retry = capacity.opportunity!;
    let wait: RunContinuation | null = null;
    let retained: readonly number[] = [];
    if (capacity.resume) {
      const { id, claimToken } = capacity.resume;
      const prior = listRunContinuations(db, lane.surface).find(item => item.id === id);
      if (!requeueContinuationAfterCapacity(db, id, claimToken, lane, {
        kind: "provider", runId, opportunity: retry, reconciliationUsed: capacity.reconciliationUsed,
        requiresInspection: capacity.requiresInspection,
      })) {
        throw new Error("continuation capacity retry lost its claim");
      }
      retained = prior?.retainedPendingMessageIds ?? [];
    } else {
      wait = requestRunContinuation(db, {
      ...capacity.newWait!(),
        originRunId: runId, surfaceIdentity: lane.surface, chatKey: lane.chatKey,
        provider: bot as RouteableBotKind,
        reconciliationUsed: capacity.reconciliationUsed,
        requiresInspection: capacity.requiresInspection,
        ...providerCapacityWaitPolicy(retry, capacity.authRequired),
      });
      retained = wait.retainedPendingMessageIds ?? [];
    }
    const retainedClaims = ids.filter(id => retained.includes(id));
    if (retainedClaims.length) db.releasePendingRunLinks(lane, retainedClaims, runId);
    if (!db.completePendingMsgs(lane, ids.filter(id => !retained.includes(id)))) throw new Error("capacity transfer lost its queue claim");
    input.projectDeferred?.(wait);
    return wait;
  }

  /** Store reducer-inert durable evidence without changing the Run terminal state. */
  private _persistNonTerminal(e: Extract<BridgeEvent, { type: "acp.event" | "run.diagnostic" }>): void {
    if (this.terminalPersisted) return;
    const needsRunInsert = !this.runInserted;
    const seq = this.seq + 1;
    this.db.raw.transaction(() => {
      if (needsRunInsert) this.db.insertRun(e.runId, this._identityFor(e.chatKey), e.bot);
      this.db.insertEvent(e.runId, seq, e.type, e.timestamp, e);
    })();
    this.seq = seq;
    if (needsRunInsert) this.runInserted = true;
  }

  private _persistAttemptFailure(e: Extract<BridgeEvent, { type: "run.failed" }>): void {
    this.lastFailed = e;
    if (this.terminalPersisted) return;
    const needsRunInsert = !this.runInserted;
    const seq = this.seq + 1;
    this.db.raw.transaction(() => {
      if (needsRunInsert) this.db.insertRun(e.runId, this._identityFor(e.chatKey), e.bot);
      this.db.insertEvent(e.runId, seq, e.type, e.timestamp, e);
    })();
    this.seq = seq;
    if (needsRunInsert) this.runInserted = true;
    this.attemptFailurePersisted = true;
  }

  private _persistFailedTerminal(e: Extract<BridgeEvent, { type: "run.failed" }>): void {
    if (this.terminalPersisted) return;
    if (this.attemptFailurePersisted) {
      const transitioned = this.db.updateRunFailed(e.runId, e.error, e.text);
      if (!transitioned) throw new Error("terminal run transition rejected");
      this.terminalPersisted = true;
      return;
    }
    this._persistTerminal(e);
  }

  // better-sqlite3 is synchronous, so a plain sequence of two .run() calls is
  // never actually atomic: a throw between insertRun() and its bridge_events
  // insert leaves a durable 'running' row with zero events, while
  // `runInserted` stays false in memory (the throw is caught before that
  // assignment) — the next attempt then re-runs insertRun(), hits the
  // run_id PRIMARY KEY, and throws again, permanently. Wrapping each pair in
  // db.raw.transaction() makes the constituent writes succeed or roll back
  // together, and in-memory flags are only ever set after the transaction
  // itself has committed, so they can never drift from durable state.
  private _persistRunStart(e: Extract<BridgeEvent, { type: "run.started" }>): void {
    if (this.runInserted) {
      const run = this.db.getRun(e.runId);
      if (run?.status === "running" && run.bot !== e.bot) {
        const updated = new RunRepository(this.db.raw).updateRunningRunBot(e.runId, e.bot);
        if (!updated) throw new Error("running Run provider attribution update rejected");
      }
      // Each spawned provider process stays attributable to this Run.
      if (e.process || this.seq === 0) {
        const nextSeq = this.seq + 1;
        this.db.insertEvent(e.runId, nextSeq, e.type, e.timestamp, e);
        this.seq = nextSeq;
      }
      return;
    }
    const seq = this.seq + 1;
    this.db.raw.transaction(() => {
      this.db.insertRun(e.runId, this._identityFor(e.chatKey), e.bot);
      this.db.insertEvent(e.runId, seq, e.type, e.timestamp, e);
    })();
    this.seq = seq;
    this.runInserted = true;
  }

  private _persistTerminal(
    e: Extract<BridgeEvent, { type: "run.completed" | "run.failed" | "run.cancelled" }>
  ): void {
    if (this.terminalPersisted) return;
    const needsRunInsert = !this.runInserted;
    const seq = this.seq + 1;
    this.db.raw.transaction(() => {
      if (needsRunInsert) this.db.insertRun(e.runId, this._identityFor(e.chatKey), e.bot);
      this.db.insertEvent(e.runId, seq, e.type, e.timestamp, e);
      let transitioned: boolean;
      if (e.type === "run.completed") {
        transitioned = this.db.updateRunCompleted(e.runId, e.text, e.sessionId);
      } else if (e.type === "run.failed") {
        transitioned = this.db.updateRunFailed(e.runId, e.error, e.text);
      } else {
        transitioned = this.db.updateRunCancelled(e.runId, e.reason);
      }
      // Terminal updates are compare-and-swapped on status='running'. A false
      // result means another terminal transition already won. Do not commit a
      // contradictory bridge_events row for a transition that did not apply.
      if (!transitioned) throw new Error("terminal run transition rejected");
    })();
    this.seq = seq;
    if (needsRunInsert) this.runInserted = true;
    this.terminalPersisted = true;
  }

  private _identityFor(chatKey: string): ConversationIdentity {
    if (this.identity && this.identity.chatKey === chatKey) return this.identity;
    // Test-only/legacy EventStore construction has no transport boundary.
    // Production ingress always supplies identity explicitly.
    return { surfaceIdentity: "telegram:interactive", chatKey };
  }
}
