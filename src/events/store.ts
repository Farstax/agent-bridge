import type { BridgeDb, ExecutionLaneHandle } from "../db.js";
import { RunRepository } from "../repositories/runRepository.js";
import { finalizeRunTelemetry } from "../runTelemetry.js";
import type { BridgeEvent } from "./types.js";
import type { ConversationIdentity } from "../conversationIdentity.js";
import { cancelOriginatingOrdinaryContinuation } from "../runContinuation.js";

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
  admitRun(runId: string, chatKey: string, bot: string, pending?: { handle: ExecutionLaneHandle; ids: readonly number[] }): void {
    if (this.runInserted) throw new Error("Run already admitted");
    this.db.runInTransaction(() => {
      this.db.insertRun(runId, this._identityFor(chatKey), bot);
      if (pending?.ids.length) this.db.linkPendingMsgsToRun(pending.handle, pending.ids, runId);
    });
    this.runInserted = true;
  }

  collect(event: BridgeEvent): void {
    try {
      if (event.type === "run.started") {
        this._persistRunStart(event);
      } else if (event.type === "run.cancelled") {
        this._persistTerminal(event);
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

  /** Persist the queued run.completed event, or settle a recorded attempt failure. */
  finalize(): void {
    if (this.pendingCompleted) {
      const { runId, chatKey } = this.pendingCompleted;
      try {
        const telemetry = finalizeRunTelemetry(
          this.pendingCompleted.runId,
          this.pendingCompleted.bot,
          this.pendingCompleted.telemetry,
        );
        this._persistTerminal({ ...this.pendingCompleted, telemetry });
      } catch (error) {
        warnPersistenceFailure("finalize", runId, chatKey, error);
      }
      this.pendingCompleted = null;
      this.lastFailed = null;
      return;
    }
    if (!this.lastFailed || this.terminalPersisted) return;
    const { runId, chatKey } = this.lastFailed;
    try {
      this._persistFailedTerminal(this.lastFailed);
    } catch (error) {
      warnPersistenceFailure("finalize", runId, chatKey, error);
    }
    this.lastFailed = null;
  }

  /** Single final Run settlement for both messaging and ACP. Stop suppresses
   * an uncommitted completion; fallback terminal writes still use the existing
   * RunRepository CAS. Retire only the failed/cancelled Run's ordinary wake,
   * never a separately owned provider-capacity wait. */
  finalizeRun(
    runId: string, fallback?: { status: "failed" | "cancelled"; reason: string },
    suppressCompletion = false,
  ): void {
    this.db.runInTransaction(() => {
      if (suppressCompletion) {
        this.pendingCompleted = null;
        this.lastFailed = null;
      } else this.finalize();
      const run = this.db.getRun(runId);
      if (run?.status === "running" && fallback) {
        if (fallback.status === "cancelled") this.db.updateRunCancelled(runId, fallback.reason);
        else this.db.updateRunFailed(runId, fallback.reason);
      }
      const settled = this.db.getRun(runId);
      if (settled?.status === "failed" || settled?.status === "cancelled") {
        cancelOriginatingOrdinaryContinuation(this.db, runId, `originating Run ${settled.status}`);
      }
    });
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
      const transitioned = this.db.updateRunFailed(e.runId, e.error);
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
        transitioned = this.db.updateRunFailed(e.runId, e.error);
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
