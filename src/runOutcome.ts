import Database from "better-sqlite3";
import { BridgeDb, type ExecutionLaneHandle } from "./db.js";
import { RunContinuationLimitError, cancelPendingRunContinuation, recordContinuationLimitNotice, requestRunContinuation, listRunContinuations, type RunContinuation } from "./runContinuation.js";
import type { RouteableBotKind } from "./types.js";
import { OutwardAcpSessionRepository } from "./repositories/outwardAcpSessionRepository.js";
import { nativeCollaborationRunEvidence } from "./workstreamCollaboration.js";
import { currentNativeActorAllowed } from "./interactiveEnv.js";

/** Original provider turn may already have executed side effects. Never replay it merely because reconciliation failed. */
export class RunOutcomeReconciliationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RunOutcomeReconciliationError";
  }
}

export class MissingRunOutcomeError extends Error {
  constructor(message: string) { super(message); this.name = "MissingRunOutcomeError"; }
}

/** This is the sole new retry limit. Zero disables reconciliation; one is the default. */
export function missingOutcomeRetries(env: Record<string, string | undefined> = process.env): 0 | 1 {
  const raw = env.AGENT_BRIDGE_MISSING_OUTCOME_RETRIES ?? "1";
  if (raw !== "0" && raw !== "1") throw new Error("AGENT_BRIDGE_MISSING_OUTCOME_RETRIES must be 0 or 1");
  return Number(raw) as 0 | 1;
}

export type RunOutcomeStatus = "complete" | "continue" | "blocked";
export interface RunOutcome { status: RunOutcomeStatus; detail: string }
type EnvLike = Record<string, string | undefined>;

function required(env: EnvLike, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}
function option(args: string[], key: string): string | null {
  const index = args.indexOf(key);
  if (index === -1) return null;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${key} requires a value`);
  return value;
}

const WAKE_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** RFC 3339 with an explicit offset only; local or ambiguous times and impossible dates are rejected. */
export function parseWakeTimestamp(value: string): number {
  const match = WAKE_TIMESTAMP.exec(value);
  const ms = match ? Date.parse(value) : Number.NaN;
  if (!match || Number.isNaN(ms)) throw new Error("--at requires an RFC 3339 timestamp with Z or an explicit UTC offset");
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59
    || calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
  ) throw new Error("--at is not a valid calendar time");
  return ms;
}

/** The terminal outcome is a provider claim; ACP end_turn and CI verification remain distinct. */
export function readRunOutcome(db: BridgeDb, runId: string): RunOutcome | null {
  const row = db.getRun(runId) as { outcome_status?: RunOutcomeStatus | null; outcome_detail?: string | null } | undefined;
  if (!row?.outcome_status) return null;
  return { status: row.outcome_status, detail: row.outcome_detail ?? "" };
}

/** A committed outcome prevents recovery from repeating already-accounted work.
 * A continue claim is authoritative only while its matching wake is actionable. */
export function hasAuthoritativeRunOutcome(db: BridgeDb, runId: string, outwardSessionId?: string): boolean {
  const run = db.getRun(runId);
  const outcome = readRunOutcome(db, runId);
  if (!run || !outcome) return false;
  if (outcome.status !== "continue") return true;
  const wake = listRunContinuations(db, run.surface_identity).find(item => item.id === runId);
  return Boolean(wake && wake.originRunId === runId && wake.chatKey === run.chat_id
    && wake.provider === run.bot && wake.reason === outcome.detail && !wake.capacityWait
    && (wake.state === "pending" || wake.state === "claimed")
    && Number.isFinite(Date.parse(wake.dueAt))
    && Date.parse(wake.expiresAt) > Math.max(Date.now(), Date.parse(wake.dueAt))
    && (run.surface_identity !== "acp:outward" || (outwardSessionId && wake.outwardSessionId === outwardSessionId)));
}

/** Atomic, fenced, single-disposition update against the actual persisted Run. */
export function recordRunOutcome(db: BridgeDb, input: {
  runId: string; surfaceIdentity: string; chatKey: string; provider: string;
  status: RunOutcomeStatus; detail: string;
  lock: { serviceId: string; runId: string; acquisitionId: string };
}): RunOutcome {
  const detail = input.detail.trim();
  if (!detail || detail.length > 500) throw new Error("outcome detail must contain 1 to 500 characters");
  return db.runInTransaction(() => {
    const run = db.getRun(input.runId);
    if (!run || run.status !== "running") throw new Error("originating Run is not active");
    if (run.surface_identity !== input.surfaceIdentity || run.chat_id !== input.chatKey || run.bot !== input.provider) {
      throw new Error("outcome does not belong to the active Run identity");
    }
    const owner = db.raw.prepare(
      "SELECT 1 FROM execution_locks WHERE surface = ? AND chat_key = ? AND service_id = ? AND run_id = ? AND acquisition_id = ? AND lease_expires_at > ?",
    ).get(input.surfaceIdentity, input.chatKey, input.lock.serviceId, input.lock.runId, input.lock.acquisitionId, new Date().toISOString());
    if (!owner) throw new Error("outcome rejected: execution-lane ownership has changed or expired");
    const existing = readRunOutcome(db, input.runId);
    if (existing) {
      if (existing.status === input.status && existing.detail === detail) return existing;
      throw new Error("Run outcome already recorded");
    }
    const change = db.raw.prepare(
      "UPDATE bridge_runs SET outcome_status = ?, outcome_detail = ? WHERE run_id = ? AND status = 'running' AND outcome_status IS NULL",
    ).run(input.status, detail, input.runId);
    if (change.changes !== 1) throw new Error("Run outcome raced with cancellation or another outcome");
    return { status: input.status, detail };
  });
}

/** The owning execution lane calls this only when abandoning a failed provider attempt.
 * A successor provider attempt in the same Run must not inherit its predecessor's claim.
 * Caller must hold the Bridge execution-lock fence; it also cancels prior pending wakes.
 */
export function clearRunOutcomeForProviderRetry(db: BridgeDb, runId: string): void {
  const change = db.raw.prepare(
    "UPDATE bridge_runs SET outcome_status = NULL, outcome_detail = NULL WHERE run_id = ? AND status = 'running'",
  ).run(runId);
  if (change.changes !== 1) throw new Error("cannot clear outcome of an inactive Run");
}

/** Reconcile a superseded provider attempt before the next invocation. This
 * is the existing Bridge Run outcome/continuation policy for both messaging
 * and outward ACP; callers must hold their execution-lane fence. */
export function resetAbandonedRunDisposition(
  db: BridgeDb, runId: string, reason = "provider attempt failed before terminal settlement",
): void {
  if (db.getRun(runId)?.status !== "running") return;
  cancelPendingRunContinuation(db, runId, reason);
  db.cancelCollaborationQuestions("originRunId", runId);
  clearRunOutcomeForProviderRetry(db, runId);
}

/** Separate from recording this Run's terminal outcome. The existing wake
 * cancellation owner arbitrates with admission under the same SQLite writer. */
function requestContinuationControl(dbPath: string, command: "list-continuations" | "cancel-continuation", flags: string[], authority: {
  runId: string; provider: RouteableBotKind; outwardSessionId?: string; lane: ExecutionLaneHandle;
}): string {
  const cancel = command === "cancel-continuation";
  const [id, reasonFlag, rawReason] = flags;
  const reason = rawReason?.trim() ?? "";
  if (cancel ? flags.length !== 3 || !id || id.length > 240 || reasonFlag !== "--reason" || !reason || reason.length > 500 : flags.length !== 0) {
    throw new Error(cancel ? 'expected cancel-continuation ID --reason "TEXT" (1 to 500 characters)' : "list-continuations takes no arguments");
  }
  const raw = new Database(dbPath, { fileMustExist: true });
  raw.pragma("foreign_keys = ON");
  const { runId, provider, lane, outwardSessionId } = authority;
  const db = new BridgeDb(raw, { serviceId: "run-outcome-helper", runId, leaseMs: 90_000 });
  try {
    const operation = () => {
      if (!db.hasActiveRunFence(runId, provider, lane) || db.getSetting("outward-stop-fence:" + lane.chatKey)
          || db.getSetting("outward-cancel:" + runId)) throw new Error("continuation control requires an active authorised Run");
      if (lane.surface === "acp:outward") {
        const session = new OutwardAcpSessionRepository(db.raw).get(outwardSessionId!);
        if (!session || session.archivedAt || session.conversationId !== lane.chatKey) throw new Error("continuation Workstream authority lost");
      }
      const native = lane.surface === "acp:outward" ? undefined : nativeCollaborationRunEvidence(db, lane.surface, lane.chatKey, runId);
      // Legacy private Telegram chats have a single authoritative actor; do
      // not infer an actor for a group or other legacy native surface.
      const legacyPrivate = lane.surface === "telegram:interactive" && /^[1-9]\d*$/.test(lane.chatKey)
        && currentNativeActorAllowed(lane.surface, lane.chatKey);
      if (lane.surface !== "acp:outward" && !native && !legacyPrivate) throw new Error("continuation Workstream actor authority unavailable");
      const scoped = (wake: RunContinuation): boolean => {
        if (wake.surfaceIdentity !== lane.surface || wake.chatKey !== lane.chatKey || wake.originRunId === runId
            || wake.capacityWait || wake.rolloutRecoveryOnly || wake.rolloutProvenance || wake.successorRunId) return false;
        const origin = db.getRun(wake.originRunId);
        if (!origin || origin.status !== "done" || origin.surface_identity !== wake.surfaceIdentity
            || origin.chat_id !== wake.chatKey || origin.bot !== wake.provider) return false;
        if (lane.surface === "acp:outward") return wake.outwardSessionId === outwardSessionId;
        if (wake.nativeActor) return !!native && wake.nativeActor.actorId === native.actorId && wake.nativeActor.workspace === native.workspace;
        return legacyPrivate && wake.delivery?.chatType === "private" && String(wake.delivery.chatId) === lane.chatKey;
      };
      const actionable = (wake: RunContinuation) => (wake.state === "pending" || wake.state === "claimed") && Date.parse(wake.expiresAt) > Date.now();
      const wakes = listRunContinuations(db, lane.surface).filter(scoped);
      if (!cancel) return JSON.stringify(wakes.filter(actionable).sort((a, b) => a.dueAt.localeCompare(b.dueAt)).slice(0, 50)
        .map(({ id, dueAt, reason, state }) => ({ id, dueAt, reason, state })));
      const wake = wakes.find(item => item.id === id);
      if (wake?.state === "cancelled") return "Continuation already cancelled.";
      if (!wake || !actionable(wake) || !cancelPendingRunContinuation(db, wake.id, reason)) {
        throw new Error("continuation not cancellable; select a pending wake in this Workstream (use Stop for an admitted Run)");
      }
      return "Continuation cancelled.";
    };
    return cancel ? db.runInTransaction(operation) : db.raw.transaction(operation)();
  } finally { db.close(); }
}

/** Shared owner for the new command and the legacy wait alias. */
export function requestAgentBridgeOutcome(args: string[], env: EnvLike = process.env): string {
  const [requestedStatus, ...flags] = args;
  if (requestedStatus !== "complete" && requestedStatus !== "continue" && requestedStatus !== "blocked"
    && requestedStatus !== "list-continuations" && requestedStatus !== "cancel-continuation") {
    throw new Error("expected complete, continue, blocked, list-continuations or cancel-continuation");
  }
  const dbPath = required(env, "AGENT_BRIDGE_CONTEXT_DB");
  const runId = required(env, "AGENT_BRIDGE_RUN_ID");
  const surfaceIdentity = required(env, "AGENT_BRIDGE_SURFACE_IDENTITY");
  const outwardSessionId = surfaceIdentity === "acp:outward"
    ? required(env, "AGENT_BRIDGE_OUTWARD_SESSION_ID") : undefined;
  const chatKey = required(env, "AGENT_BRIDGE_CHAT_KEY");
  const provider = required(env, "AGENT_BRIDGE_PROVIDER") as RouteableBotKind;
  const lock = {
    serviceId: required(env, "AGENT_BRIDGE_LOCK_SERVICE_ID"),
    runId: required(env, "AGENT_BRIDGE_LOCK_RUN_ID"),
    acquisitionId: required(env, "AGENT_BRIDGE_LOCK_ACQUISITION_ID"),
  };
  if (requestedStatus === "list-continuations" || requestedStatus === "cancel-continuation") {
    return requestContinuationControl(dbPath, requestedStatus, flags, {
      runId, provider, outwardSessionId, lane: { ...lock, surface: surfaceIdentity, chatKey },
    });
  }
  const status: RunOutcomeStatus = requestedStatus;
  const detail = status === "complete" ? (option(flags, "--evidence") ?? "") : (option(flags, "--reason") ?? "");
  const secondsRaw = option(flags, "--after-seconds");
  const atRaw = option(flags, "--at");
  if (status !== "continue" && (secondsRaw !== null || atRaw !== null)) throw new Error("--after-seconds and --at are only valid for continue");
  if (status === "continue" && (secondsRaw === null) === (atRaw === null)) {
    throw new Error("continue requires either --after-seconds INTEGER or --at TIMESTAMP");
  }
  if (secondsRaw !== null && !Number.isInteger(Number(secondsRaw))) throw new Error("continue requires --after-seconds INTEGER");
  const dueAtMs = atRaw === null ? undefined : parseWakeTimestamp(atRaw);

  const deliveryChatId = env.AGENT_BRIDGE_DELIVERY_CHAT_ID?.trim();
  const deliveryChatType = env.AGENT_BRIDGE_DELIVERY_CHAT_TYPE?.trim();
  const deliveryThreadId = env.AGENT_BRIDGE_DELIVERY_THREAD_ID?.trim();
  const delivery = deliveryChatId && deliveryChatType
    ? { chatId: deliveryChatId, chatType: deliveryChatType, ...(deliveryThreadId ? { threadId: deliveryThreadId } : {}) }
    : undefined;

  const raw = new Database(dbPath, { fileMustExist: true });
  raw.pragma("foreign_keys = ON");
  const db = new BridgeDb(raw, { serviceId: "run-outcome-helper", runId, leaseMs: 90_000 });
  try {
    try {
      return requestOutcomeAtomically();
    } catch (error) {
      if (!(error instanceof RunContinuationLimitError)) throw error;
      // The refused transaction rolled back, so no `continue` was recorded.
      // Stop the chain honestly: record a blocker and ask the engine to tell the owner.
      db.runInTransaction(() => {
        if (!readRunOutcome(db, runId)) {
          recordRunOutcome(db, {
            runId, surfaceIdentity, chatKey, provider, status: "blocked",
            detail: "automatic continuation limit reached; owner input required", lock,
          });
        }
        recordContinuationLimitNotice(db, runId, surfaceIdentity, chatKey);
      });
      throw error;
    }
  } finally {
    db.close();
  }

  function requestOutcomeAtomically(): string {
    return db.runInTransaction(() => {
      // A retried identical helper invocation must not refresh the existing
      // continuation's due time/expiry or create a new scheduling decision.
      const previous = readRunOutcome(db, runId);
      recordRunOutcome(db, { runId, surfaceIdentity, chatKey, provider, status, detail, lock });
      if (previous) {
        return status === "continue"
          ? "Continuation already scheduled for this Run. Finish this Run."
          : status === "complete" ? "Run outcome already recorded: complete." : "Run outcome already recorded: blocked.";
      }
      if (status === "continue") {
        const c = requestRunContinuation(db, {
          originRunId: runId, surfaceIdentity, chatKey, provider, reason: detail,
          ...(dueAtMs === undefined ? { afterSeconds: Number(secondsRaw) } : { dueAtMs }), delivery,
          ...(outwardSessionId ? { outwardSessionId } : {}),
        });
        return `Continuation scheduled for ${c.dueAt}. Finish this Run without promising the user to check manually.`;
      }
      return status === "complete" ? "Run outcome recorded: complete." : "Run outcome recorded: blocked.";
    });
  }
}


/**
 * Compatibility for pre-outcome callers. New ordinary Runs have the lane
 * credentials and record an explicit continue outcome. Older/non-outcome
 * invocations keep the original wait scheduling contract with no new
 * mandatory lock variables.
 */
export function requestAgentBridgeWait(args: string[], env: EnvLike = process.env): string {
  if (["AGENT_BRIDGE_LOCK_SERVICE_ID", "AGENT_BRIDGE_LOCK_RUN_ID", "AGENT_BRIDGE_LOCK_ACQUISITION_ID"]
    .every(key => Boolean(env[key]?.trim()))) {
    return requestAgentBridgeOutcome(["continue", ...args], env);
  }
  const dbPath = required(env, "AGENT_BRIDGE_CONTEXT_DB");
  const originRunId = required(env, "AGENT_BRIDGE_RUN_ID");
  const surfaceIdentity = required(env, "AGENT_BRIDGE_SURFACE_IDENTITY");
  const chatKey = required(env, "AGENT_BRIDGE_CHAT_KEY");
  const provider = required(env, "AGENT_BRIDGE_PROVIDER") as RouteableBotKind;
  const reason = option(args, "--reason") ?? "";
  const afterRaw = option(args, "--after-seconds");
  const afterSeconds = Number(afterRaw);
  if (afterRaw === null || !Number.isInteger(afterSeconds)) throw new Error("--after-seconds requires an integer");
  const chatId = env.AGENT_BRIDGE_DELIVERY_CHAT_ID?.trim();
  const chatType = env.AGENT_BRIDGE_DELIVERY_CHAT_TYPE?.trim();
  const threadId = env.AGENT_BRIDGE_DELIVERY_THREAD_ID?.trim();
  const delivery = chatId && chatType
    ? { chatId, chatType, ...(threadId ? { threadId } : {}) }
    : undefined;
  const raw = new Database(dbPath, { fileMustExist: true });
  raw.pragma("foreign_keys = ON");
  const db = new BridgeDb(raw, { serviceId: "run-continuation-helper", runId: originRunId, leaseMs: 90_000 });
  try {
    const continuation = requestRunContinuation(db, {
      originRunId, surfaceIdentity, chatKey, provider, reason, afterSeconds, delivery,
    });
    return `Continuation scheduled for ${continuation.dueAt}. Finish this Run without promising the user to check manually.`;
  } catch (error) {
    if (error instanceof RunContinuationLimitError) recordContinuationLimitNotice(db, originRunId, surfaceIdentity, chatKey);
    throw error;
  } finally {
    db.close();
  }
}
