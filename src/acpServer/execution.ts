/**
 * Architecture invariant (#1169): one Bridge Core execution policy for
 * Telegram, Discord, Slack, Desk/outward ACP, routines and continuations.
 * Communication adapters translate and deliver; Core admits, executes,
 * coordinates and recovers. Do not implement a second admission, capacity,
 * queue, fallback, cancellation or Run-settlement policy here.
 * Keep only ACP protocol, identity/authority, receipts and delivery plumbing.
 * A resident worker is a transport-lifetime boundary, not a policy owner.
 */
import * as acp from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { abortCliProcess, abortCliProcessAndWait, toUserMessage } from "../cli.js";
import { loadBotsConfig, resolveExecutionCapacityConfig, resolveExecutionMode } from "../config.js";
import { openExecutionCapacityCoordinator, ProviderExecutionCapacityError, withExecutionCapacity } from "../executionCapacity.js";
import { combineCapacityRetryOpportunities, providerCapacityWaitPolicy, type CapacityRetryOpportunity } from "../providers/capacityRetryTiming.js";
import { prependProviderFallbackContinuation } from "../promptWrapping.js";
import type { ExecutionCapacityClaim } from "../repositories/executionCapacityRepository.js";
import type { BridgeDb, DiscardedPendingMessage } from "../db.js";
import type { ExecutionLaneHandle } from "../db.js";
import { BridgeEngine, MAX_QUEUE_DEPTH, type PendingMessage, type SurfaceNeutralTurnInput } from "../engine.js";
import { defaultSoulPath, loadSoulContext, normalizeSoulMode } from "../soul.js";
import { EventStore } from "../events/store.js";
import { type as eventType, type BridgeEvent, type RunCompletedEvent } from "../events/types.js";
import { executionLaneCoordinator } from "../executionLaneCoordinator.js";
import { SAFE_SURFACE_CAPABILITIES, type MessagingPlatform } from "../platform.js";
import { interactiveChainKinds, parseCliChain } from "../providers/selection.js";
import { clearHandoffRequired } from "../handoffState.js";
import { lookupProviderSession, persistProviderSession } from "../providers/sessionRuntime.js";
import type { OutwardAcpSessionRecord } from "../repositories/outwardAcpSessionRepository.js";
import { OUTWARD_USER_TURN_OPERATION_PREFIX } from "../repositories/conversationRepository.js";
import { buildScheduledInteractiveTurn, deleteScheduledRoutine, latestDueScheduledOccurrence, listScheduledRoutines, nextScheduledRoutineAt, outwardRoutineOwnerKey, requestScheduledRoutineRun, updateScheduledRoutine, type ScheduledRoutine } from "../scheduledRoutines.js";
import { SCHEDULED_OCCURRENCE_PREFIX, linkScheduledOccurrenceRun, markScheduledOccurrenceFailed, parseScheduledOccurrenceEvidence, scheduledOccurrenceKey } from "../scheduledRunCorrelation.js";
import { createSurfaceNeutralProviderRouter, type SurfaceNeutralProviderRouter } from "../surfaceNeutralProviderRouter.js";
import { getCachedAvailableCliKinds } from "../interactiveCliAuth.js";
import { applyManualCliSwitchHandoff, getStoredCliPreference, setUserCliPreference, type CliKind } from "../interactiveBot.js";
import type { BotKind, BridgeConfig, CliResult, RouteableBotKind } from "../types.js";
import { QUEUED_ATTACHMENT_MARKER, readRetainedOutwardAcpAttachments, retainOutwardAcpAttachmentsForWait, releaseRetainedOutwardAcpAttachments } from "./attachments.js";
import { rememberQueuedDisplay, settleQueuedDisplay, retireQueuedDisplay } from "./queuedDisplay.js";
import { resolveLaneBusyMessageMode } from "../busyMessageMode.js";
import { discardDeskRunArtifacts, retainDeskArtifacts } from "./artifacts.js";
import { hasPendingCapacityWait, acceptedContinuationObjective, ordinaryWakeBindingAuthorised, outwardSelectionRevision, outwardSelectionRevisionKey, listRunContinuations, linkCapacityContinuationRun, linkRunContinuationRun, RUN_CONTINUATION_PREFIX, OUTWARD_RUN_ACCEPTED_TURN_PREFIX, requestRunContinuation, rolloutRecoveryProviderAuthority, cancelPendingRunContinuation, cancelPendingRunContinuationsForChat, ordinarySuccessorDisposition, deferCapacityBeforeAdmission, requeueContinuationAfterCapacity, settleRunContinuation, ordinaryContinuationAdmission, bindOrdinaryContinuationQueue, type RunContinuation } from "../runContinuation.js";


import { OUTWARD_ACP_SURFACE, outwardServiceId, recoverOutwardLanes } from "./recovery.js";
export { OUTWARD_ACP_SURFACE } from "./recovery.js";
const OUTWARD_ACP_EXECUTION_ERROR = -32001;
const OUTWARD_ACP_BUSY_ERROR = -32002;
const CANCELLATION_SWEEP_MS = 10;
const REMOTE_STOP_POLL_MS = 200;
const REMOTE_STOP_WAIT_MS = 5_000;
const QUEUE_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RETAINED_ATTACHMENT_MARKER = QUEUED_ATTACHMENT_MARKER;

/** Internal-only acknowledgement of an already committed, fenced retry.
 * The worker must never infer retry authority from this exception alone. */
export class OutwardCapacityRetry extends Error {
  constructor() { super("outward provider capacity temporarily exhausted"); this.name = "OutwardCapacityRetry"; }
}

type OutwardUpdate = acp.SessionNotification["update"];
type RunCancelledEvent = Extract<BridgeEvent, { type: "run.cancelled" }>;

type ActiveOutwardExecution = {
  readonly session: OutwardAcpSessionRecord;
  cancelRequested: boolean;
  cancelReason: "user" | "shutdown" | null;
  cancelPromise: Promise<void> | null;
  settled: boolean;
  readonly lane: ExecutionLaneHandle;
  readonly provider: RouteableBotKind;
  readonly done: Promise<void>;
  readonly finishDone: () => void;
};

export interface OutwardAcpPromptExecutionInput {
  session: OutwardAcpSessionRecord;
  prompt: string;
  attachments?: string[];
  runId?: string;
  signal: AbortSignal;
  onUpdate: (update: OutwardUpdate) => void | Promise<void>;
  /** Request-scoped opt-in for transient, safe answer previews. */
  answerPreview?: boolean;
  /** Request-scoped opt-in for explicitly classified, safe interim commentary. */
  interimCommentary?: boolean;
  /** ACP v1 caller opted into the deferred capacity extension. */
  deferCapacity?: boolean;
  /** Trusted, claimed continuation only; not supplied by an ACP client. */
  capacityResume?: { id: string; claimToken: string };
  /** Explicit extension opt-in for ordinary objective outcomes and unattended wakes. */
  ordinaryContinuations?: boolean;
  /** Claimed and bound by the existing supervised worker, never ACP client input. */
  ordinaryResume?: { id: string; claimToken: string; provider: BotKind; providerSessionId?: string; rolloutRecovery?: true };
  /** ACP v1 caller opted into busy-message admission; otherwise a busy Workstream fails fast. */
  busyMessages?: boolean;
  /** Client idempotency token; a repeated submission never creates a second queue row or Run. */
  requestId?: string;
}

/** A durably queued message claimed by the lane owner for execution. */
type QueuedExecution = {
  id: number;
  laneHandle: ExecutionLaneHandle;
  key: string;
  retainedId: string | null;
  ordinaryClaimToken?: string;
  /** Ordinary wake admission was refused before any successor Run existed. */
  admissionRefused?: string;
  settled?: boolean;
  coreOutcome?: "committed" | "deferred" | "settled";
};

/**
 * `confirmed`: no Run of the Workstream is running (it was cancelled by this
 * request or had already ended), proven from the durable Run record.
 * `pending`: Stop was requested but the owning process has not reported the
 * Run as ended. This is never success; the Run may still be executing.
 */
export type OutwardStopResult = "confirmed" | "pending";

export interface OutwardAcpPromptExecutor {
  execute(input: OutwardAcpPromptExecutionInput): Promise<acp.PromptResponse>;
  /** Standard ACP request cancellation: cancel the active request without clearing accepted queued work. */
  cancelActive(session: OutwardAcpSessionRecord): Promise<OutwardStopResult>;
  /** User-facing Bridge Stop: cancel the active Run and all accepted queued work. */
  cancel(session: OutwardAcpSessionRecord): Promise<OutwardStopResult>;
  readonly supportsDeferredCapacity?: boolean;
  readonly supportsOrdinaryContinuations?: boolean;
  readonly supportsBusyMessages?: boolean;
}

/** Truthful Workstream state, derived only from durable Run records (#1101). */
export type OutwardWorkstreamState = "running" | "waiting" | "attention" | "failed" | "cancelled" | "expired" | "idle";

export interface OutwardWorkstreamStatus {
  state: OutwardWorkstreamState;
  /** Durably accepted messages that have not started executing (busy-message queue). */
  queued: number;
  /** Durable per-Workstream selection (the chain head when none was chosen). */
  selectedProvider: BotKind;
  /** True once this Workstream has a durable provider choice. */
  hasProviderPreference: boolean;
  /** Provider the next Run starts with from its current selection. */
  nextProvider: BotKind | null;
  /** Configured chain members, with current routeability. */
  providers: Array<{ id: BotKind; available: boolean }>;
  lastRun: {
    runId: string;
    provider: string;
    status: string;
    outcome: "complete" | "continue" | "blocked" | null;
    error: string | null;
    /** Machine-readable distinction from a user-issued Stop. */
    interrupted?: boolean;
    startedAt: string;
    endedAt: string | null;
  } | null;
}

/** Bridge-owned Workstream controls offered beside standard ACP. */
export interface OutwardWorkstreamControl {
  status(session: OutwardAcpSessionRecord): OutwardWorkstreamStatus;
  /** Read shared durable continuation state once when projecting a Workstream list. */
  statusMany?(sessions: readonly OutwardAcpSessionRecord[]): OutwardWorkstreamStatus[];
  /** Existing lane-fenced mutation path, reused for safe archive cleanup. */
  withIdleLane?<T>(session: OutwardAcpSessionRecord, operation: () => T): T;
  selectProvider(session: OutwardAcpSessionRecord, provider: string): OutwardWorkstreamStatus;
  cancelDeferred?(session: OutwardAcpSessionRecord): Promise<OutwardWorkstreamStatus>;
  readonly supportsSchedules?: boolean;
  listSchedules?(sessions: readonly OutwardAcpSessionRecord[]): OutwardScheduleList;
  manageSchedule?(session: OutwardAcpSessionRecord, kind: "continuation" | "routine", id: string, action: string): Promise<void>;
}

export interface OutwardScheduleList {
  continuations: Array<{ id: string; sessionId: string; title: string | null; reason: string; dueAt: string; expiresAt: string; state: "pending" | "claimed"; capacityWait: boolean; cancellable: boolean }>;
  routines: Array<{ id: string; sessionId: string; title: string | null; name: string; schedule: ScheduledRoutine["schedule"]; timezone: string; enabled: boolean; nextAt: string | null; archived: boolean; resumable: boolean }>;
}

export type OutwardAcpExecutionEngine = Pick<BridgeEngine, "executeSurfaceNeutralTurn" | "recoverPendingQueue">;

export interface BridgeOutwardAcpPromptExecutorOptions {
  db: BridgeDb;
  /** Ordered fallback chain; [0] is the initial/head provider for a fresh session. */
  providerChain: readonly BotKind[];
  isProviderAvailable?: (provider: BotKind) => boolean;
  /** Fresh provider availability for one status projection, avoiding repeated full probes. */
  getAvailableProviders?: () => ReadonlySet<BotKind>;
  createEngine: (session: OutwardAcpSessionRecord, attemptProvider: BotKind) => OutwardAcpExecutionEngine;
  runId?: () => string;
  /** Enabled only with an independently supervised workspace continuation owner. */
  enableDeferredCapacity?: boolean;
  /** Same Core coordinator/config used by every provider execution. */
  maxConcurrentExecutions?: number;
  executionCapacityDb?: BridgeDb;
  /** Resolves a queued message's Workstream when a supervised owner drains the durable queue. */
  lookupSession?: (sessionId: string) => OutwardAcpSessionRecord | null;
  /** How long a cross-process Stop waits for the owner to report the Run ended (test override). */
  remoteStopWaitMs?: number;
  /** Fresh read-only side question for /btw; absent when not wired. */
  btw?: (session: OutwardAcpSessionRecord, provider: BotKind, prompt: string) => Promise<string>;
}

type RetainedSessionUpdate = {
  kind?: unknown;
  channel?: unknown;
  acpSessionId?: unknown;
  notification?: {
    sessionId?: unknown;
    update?: unknown;
  };
};

function executionLane(conversationId: string): string {
  return JSON.stringify([OUTWARD_ACP_SURFACE, conversationId]);
}

function isBridgeAuthoritativeTextUpdate(update: OutwardUpdate): boolean {
  return update.sessionUpdate === "agent_message_chunk"
    || update.sessionUpdate === "agent_thought_chunk"
    || update.sessionUpdate === "user_message_chunk";
}

/**
 * Forward only live structured updates from the parent provider session.
 * Bridge owns human-facing answer authority: provider message/thought chunks
 * may contain replay, commentary, provisional text, or cancelled partials, so
 * the outward client receives only Bridge's final selected answer below.
 *
 * This is protocol forwarding: non-text updates pass through unmodified and
 * provider message chunks are never rewritten. Paragraph rendering of
 * logical messages (src/acp/logicalMessages.ts) belongs to the human-readable
 * answer selected upstream, not to raw ACP chunks.
 */
function liveRootProviderUpdate(event: BridgeEvent): OutwardUpdate | null {
  if (event.type !== "acp.event" || !event.event || typeof event.event !== "object") return null;
  const retained = event.event as RetainedSessionUpdate;
  if (retained.kind !== "session_update" || retained.channel !== "live") return null;
  if (typeof retained.acpSessionId !== "string" || !retained.notification) return null;
  if (retained.notification.sessionId !== retained.acpSessionId) return null;
  if (!retained.notification.update || typeof retained.notification.update !== "object") return null;
  const update = retained.notification.update as OutwardUpdate;
  // Inward notices are diagnostics, never outward ACP answer or activity.
  // Do not forward them to clients that have not negotiated session.notices.
  return update.sessionUpdate === "notice" || isBridgeAuthoritativeTextUpdate(update) ? null : update;
}

function normalizeStopReason(value: string | undefined): acp.StopReason {
  switch (value) {
    case "end_turn":
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
    case "cancelled":
      return value;
    default:
      return "end_turn";
  }
}

function isAcpRequestCancelled(signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  if (signal.reason instanceof acp.RequestError) return signal.reason.code === -32800;
  // Preserve direct executor callers that use AbortController.abort() while
  // distinguishing the SDK's plain connection-close error from request Stop.
  return signal.reason instanceof Error && signal.reason.name === "AbortError";
}

function isAcpTransportClosed(signal: AbortSignal): boolean {
  return signal.aborted && !isAcpRequestCancelled(signal);
}

function outwardFailureMessage(error: unknown): string {
  // Use the existing bounded, credential-redacted provider error presentation.
  return toUserMessage(error instanceof Error ? error : new Error(String(error)));
}

function failedEvent(runId: string, provider: RouteableBotKind, session: OutwardAcpSessionRecord, error: unknown): BridgeEvent {
  return eventType.runFailed({
    runId,
    bot: provider,
    chatId: session.sessionId,
    chatKey: session.conversationId,
    error: outwardFailureMessage(error),
    category: "unknown",
  });
}

function cancelledEvent(
  runId: string,
  provider: RouteableBotKind,
  session: OutwardAcpSessionRecord,
  reason: "user" | "provider" | "shutdown",
): RunCancelledEvent {
  return eventType.runCancelled({
    runId,
    bot: provider,
    chatId: session.sessionId,
    chatKey: session.conversationId,
    reason,
  });
}

function sweepDelay(done: Promise<void>): Promise<void> {
  return Promise.race([
    done,
    new Promise<void>((resolve) => setTimeout(resolve, CANCELLATION_SWEEP_MS)),
  ]);
}

export class BridgeOutwardAcpPromptExecutor implements OutwardAcpPromptExecutor, OutwardWorkstreamControl {
  private readonly active = new Map<string, ActiveOutwardExecution>();
  private pendingPrompts = 0;
  private pendingPromptsDone: (() => void) | null = null;

  constructor(private readonly options: BridgeOutwardAcpPromptExecutorOptions) {}

  get supportsDeferredCapacity(): boolean { return this.options.enableDeferredCapacity === true; }
  get supportsOrdinaryContinuations(): boolean {
    return this.supportsDeferredCapacity && Boolean(this.options.lookupSession);
  }
  get supportsSchedules(): boolean { return this.supportsOrdinaryContinuations; }
  readonly supportsBusyMessages = true;
  private closing = false;

  private identity(session: OutwardAcpSessionRecord) {
    return { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
  }

  /** Durable per-Workstream selection when it is still in the chain, else the chain head. */
  private selectedProvider(session: OutwardAcpSessionRecord): BotKind {
    const stored = getStoredCliPreference(this.options.db, this.identity(session));
    return stored && this.options.providerChain.includes(stored as BotKind) ? stored as BotKind : this.options.providerChain[0];
  }

  private routerFor(session: OutwardAcpSessionRecord, initialProvider: BotKind): SurfaceNeutralProviderRouter {
    const { db, providerChain, createEngine, isProviderAvailable } = this.options;
    const durablySelected = getStoredCliPreference(db, this.identity(session)) === initialProvider;
    return createSurfaceNeutralProviderRouter({
      db,
      // A durably selected provider is attempted first. Local credential
      // observations cannot silently redirect a Connected Desk subscription;
      // actual execution failures still use the normal fallback router.
      isProviderAvailable: (candidate) => (durablySelected && candidate === initialProvider) || isProviderAvailable?.(candidate) !== false,
      surfaceIdentity: OUTWARD_ACP_SURFACE,
      initialProvider,
      providerChain,
      engineForProvider: (attemptProvider) => createEngine(session, attemptProvider),
    });
  }

  status(session: OutwardAcpSessionRecord): OutwardWorkstreamStatus {
    const continuations = listRunContinuations(this.options.db, OUTWARD_ACP_SURFACE)
      .filter((item) => item.chatKey === session.conversationId && (item.outward?.sessionId === session.sessionId || item.outwardSessionId === session.sessionId));
    return this.statusWithContinuations(session, continuations, this.availableProviderSnapshot(),
      this.options.db.pendingMsgQueuedCount(OUTWARD_ACP_SURFACE, session.conversationId));
  }

  statusMany(sessions: readonly OutwardAcpSessionRecord[]): OutwardWorkstreamStatus[] {
    if (sessions.length === 0) return [];
    const availableProviders = this.availableProviderSnapshot();
    const queuedCounts = this.options.db.pendingMessageCounts(OUTWARD_ACP_SURFACE);
    const byWorkstream = new Map<string, RunContinuation[]>();
    for (const item of listRunContinuations(this.options.db, OUTWARD_ACP_SURFACE)) {
      const sessionId = item.outward?.sessionId ?? item.outwardSessionId;
      if (!sessionId) continue;
      const key = `${item.chatKey}\0${sessionId}`;
      const group = byWorkstream.get(key);
      if (group) group.push(item);
      else byWorkstream.set(key, [item]);
    }
    return sessions.map((session) => this.statusWithContinuations(
      session,
      byWorkstream.get(`${session.conversationId}\0${session.sessionId}`) ?? [],
      availableProviders,
      queuedCounts.get(session.conversationId) ?? 0,
    ));
  }

  private availableProviderSnapshot(): ReadonlySet<BotKind> | null {
    return this.options.getAvailableProviders?.() ?? null;
  }

  private statusWithContinuations(
    session: OutwardAcpSessionRecord,
    continuations: readonly RunContinuation[],
    availableProviders: ReadonlySet<BotKind> | null,
    queued: number,
  ): OutwardWorkstreamStatus {
    const { db, providerChain, isProviderAvailable } = this.options;
    const providerIsAvailable = (provider: BotKind): boolean => availableProviders
      ? availableProviders.has(provider)
      : isProviderAvailable?.(provider) ?? true;
    const latest = db.getLatestRunForConversation(this.identity(session));
    const allWaits = [...continuations].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
    const lastWait = allWaits.at(-1);
    const wait = allWaits.find((item) => item.state === "pending" || item.state === "claimed");
    // A waiting deferred Run owns the Workstream even though its original
    // capacity-rejected attempt has a terminal failed event.
    const run = wait && latest?.status !== "running" ? db.getRun(wait.originRunId) : latest;
    let state: OutwardWorkstreamState = "idle";
    if (latest?.status === "running") state = "running";
    else if (wait) state = "waiting";
    else if (lastWait?.state === "cancelled" && latest?.run_id === lastWait.originRunId) state = "cancelled";
    else if (lastWait?.state === "expired" && (latest?.run_id === lastWait.originRunId || latest?.run_id === lastWait.successorRunId)) state = "expired";
    else if (lastWait?.state === "failed" && (latest?.run_id === lastWait.originRunId || latest?.run_id === lastWait.successorRunId)) state = "failed";
    else if (run?.status === "failed") state = "failed";
    else if (run?.status === "cancelled") state = "cancelled";
    // Attention comes only from an explicit recorded provider disposition.
    else if (run?.outcome_status === "blocked") state = "attention";
    const storedProvider = getStoredCliPreference(db, this.identity(session));
    const selectedProvider = storedProvider && providerChain.includes(storedProvider as BotKind)
      ? storedProvider as BotKind : providerChain[0];
    return {
      state,
      queued,
      selectedProvider,
      hasProviderPreference: storedProvider !== null,
      nextProvider: storedProvider === selectedProvider ? selectedProvider
        : [selectedProvider, ...providerChain.filter((provider) => provider !== selectedProvider)]
          .find(providerIsAvailable) ?? null,
      providers: providerChain.map((id) => ({ id, available: providerIsAvailable(id) })),
      lastRun: run ? {
        runId: run.run_id,
        provider: run.bot,
        status: run.status,
        outcome: run.outcome_status,
        error: run.error ? (run.status === "cancelled" && run.error === "user"
          ? "Run cancelled by user."
          : run.status === "cancelled" && run.error === "shutdown" ? "Run interrupted by service shutdown."
          : run.status === "cancelled" ? "Run cancelled."
            : toUserMessage(new Error(run.error))) : null,
        interrupted: run.status === "cancelled" && run.error === "shutdown",
        startedAt: run.started_at,
        endedAt: run.ended_at,
      } : null,
    };
  }

  /**
   * Durable per-Workstream provider switch. Holds the conversation lane for
   * the write, so it never retargets an in-flight Run: a busy Workstream
   * fails transparently and the caller may retry after the Run settles.
   */
  selectProvider(session: OutwardAcpSessionRecord, provider: string): OutwardWorkstreamStatus {
    const { db, providerChain } = this.options;
    const target = providerChain.find((candidate) => candidate === provider);
    if (!target) {
      throw acp.RequestError.invalidParams({ field: "provider" }, "provider is not configured for this workspace");
    }
    // Desk has already authorised a Connected provider. Runtime availability
    // remains an execution-time concern, never a second selection gate.
    this.withIdleLane(session, () => {
      const identity = this.identity(session);
      const stored = getStoredCliPreference(db, identity);
      if (stored !== target) {
        // First-use selection is not a manual handoff from another provider.
        if (!stored && !db.getLatestRunForConversation(identity)) {
          setUserCliPreference(db, identity, target as CliKind);
        } else {
          applyManualCliSwitchHandoff(db, identity, target as CliKind);
        }
        const revision = outwardSelectionRevision(db, session.conversationId);
        if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("outward selection revision exhausted");
        db.setSetting(outwardSelectionRevisionKey(session.conversationId), String(revision + 1));
      }
    });
    return this.status(session);
  }

  /** Cancel a durable capacity wait under its execution-lane fence.
   * A claimed wait without an active lane has not crossed the provider boundary
   * and is still safely cancellable. ACP v1 `session/cancel` is request-scoped
   * and leaves accepted queued work intact; user-facing Stop owns queue cancellation.
   */
  async cancelDeferred(session: OutwardAcpSessionRecord, expectedId?: string): Promise<OutwardWorkstreamStatus> {
    const { db } = this.options;
    const wait = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) =>
      item.capacityWait === true && item.chatKey === session.conversationId && item.outward?.sessionId === session.sessionId
      && (item.state === "pending" || item.state === "claimed") && (expectedId === undefined || item.id === expectedId));
    if (!wait) throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "no pending deferred Workstream task");
    const lane = db.acquireLock(OUTWARD_ACP_SURFACE, session.conversationId);
    if (!lane) throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "deferred Workstream is busy");
    try {
      const settled = db.runWithLockFence(lane, () => db.runInTransaction(() => {
        // Read the same durable row under the transaction that changes it;
        // the worker's compare-and-swap claim may have won before this point.
        const current = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) => item.id === wait.id);
        if (!current || (current.state !== "pending" && current.state !== "claimed")) return false;
        if (current.successorRunId) {
          const successor = db.getRun(current.successorRunId);
          if (!successor || successor.status === "running" || successor.surface_identity !== OUTWARD_ACP_SURFACE
              || successor.chat_id !== current.chatKey) return false;
          if (successor.status === "done") {
            settleRunContinuation(db, wait.id, "completed", undefined, Date.now(), current.claimToken);
            if (!listRunContinuations(db, OUTWARD_ACP_SURFACE).some((item) => item.id === wait.id && item.state === "completed")) return false;
            if (current.outward?.receiptKey) {
              this.writeQueueReceipt(current.outward.receiptKey, {
                outcome: "settled", status: "done", runId: successor.run_id, continuationId: wait.id,
              });
            }
            return true;
          }
        }
        const cancelled = cancelPendingRunContinuation(db, wait.id, "cancelled_by_owner");
        if (cancelled && current.outward?.receiptKey) {
          this.writeQueueReceipt(current.outward.receiptKey, { outcome: "settled", status: "cancelled", reason: "stopped", continuationId: wait.id });
        }
        return cancelled;
      }));
      if (!settled) {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "deferred capacity task was already claimed");
      }
    } finally { db.unlock(lane); }
    await releaseRetainedOutwardAcpAttachments(session.cwd, wait.id);
    return this.status(session);
  }

  /** A spent one-shot cannot be re-enabled: its occurrence is already claimed
   * or its agreed wall time has passed. Run now remains an explicit action. */
  private routineResumable(routine: ScheduledRoutine, now: number): boolean {
    if (routine.schedule.type !== "once") return true;
    const at = nextScheduledRoutineAt({ ...routine, enabled: true }, now);
    return at !== null && !this.options.db.getSetting(scheduledOccurrenceKey(routine.id, at));
  }

  listSchedules(sessions: readonly OutwardAcpSessionRecord[]): OutwardScheduleList {
    const { db } = this.options;
    const byId = new Map(sessions.map((session) => [session.sessionId, session]));
    const result: OutwardScheduleList = { continuations: [], routines: [] };
    const now = Date.now();
    for (const wake of listRunContinuations(db, OUTWARD_ACP_SURFACE)) {
      const session = byId.get(wake.capacityWait ? wake.outward?.sessionId ?? "" : wake.outwardSessionId ?? "");
      if (!session || wake.chatKey !== session.conversationId || (wake.state !== "pending" && wake.state !== "claimed")) continue;
      result.continuations.push({ id: wake.id, sessionId: session.sessionId, title: session.title ?? null,
        reason: wake.reason, dueAt: wake.dueAt, expiresAt: wake.expiresAt, state: wake.state,
        capacityWait: wake.capacityWait === true, cancellable: !wake.successorRunId });
    }
    for (const routine of listScheduledRoutines(db, OUTWARD_ACP_SURFACE)) {
      const session = byId.get(String(routine.delivery?.chatId));
      if (!session || routine.chatKey !== session.conversationId || routine.ownerKey !== outwardRoutineOwnerKey(session.sessionId)) continue;
      const due = latestDueScheduledOccurrence(routine, now);
      const dueAt = due && !due.stale && !db.getSetting(scheduledOccurrenceKey(routine.id, due.intendedAt)) ? due.intendedAt : null;
      result.routines.push({ id: routine.id, sessionId: session.sessionId, title: session.title ?? null, name: routine.name,
        schedule: routine.schedule, timezone: routine.timezone, enabled: routine.enabled,
        archived: Boolean(session.archivedAt), resumable: !session.archivedAt && !routine.enabled && this.routineResumable(routine, now),
        nextAt: session.archivedAt ? null : dueAt ?? nextScheduledRoutineAt(routine, now) });
    }
    result.continuations.sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    return result;
  }

  async manageSchedule(session: OutwardAcpSessionRecord, kind: "continuation" | "routine", id: string, action: string): Promise<void> {
    const { db, lookupSession } = this.options;
    const unknown = () => acp.RequestError.invalidParams({ field: "id" }, "unknown schedule in this Workstream");
    const capacity = db.runInImmediateTransaction(() => {
      const current = lookupSession?.(session.sessionId);
      if (!current || current.conversationId !== session.conversationId || current.cwd !== session.cwd) throw unknown();
      if (kind === "continuation") {
        if (action !== "cancel") throw acp.RequestError.invalidParams({ field: "action" }, "continuations support cancel only");
        const wake = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) => item.id === id &&
          item.chatKey === current.conversationId && (item.capacityWait ? item.outward?.sessionId : item.outwardSessionId) === current.sessionId);
        if (!wake) throw unknown();
        if (wake.state === "cancelled") return false;
        if ((wake.state !== "pending" && wake.state !== "claimed") || wake.successorRunId) {
          throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "continuation is no longer awaiting execution");
        }
        if (wake.capacityWait) return true;
        // Same transaction as the wake admission fence. A queued claim is
        // invalidated by the existing cancellation owner; an admitted Run is
        // not stopped by this individual schedule operation.
        if (!cancelPendingRunContinuation(db, id, "cancelled_by_owner")) throw unknown();
        return false;
      }
      const owner = outwardRoutineOwnerKey(current.sessionId);
      const routine = listScheduledRoutines(db, OUTWARD_ACP_SURFACE, current.conversationId, owner).find((item) => item.id === id);
      if (!routine) throw unknown();
      if (current.archivedAt && (action === "run" || action === "resume")) {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "restore the Workstream before running routines");
      }
      switch (action) {
        case "pause": case "resume":
          if (action === "resume" && !routine.enabled && !this.routineResumable(routine, Date.now())) {
            throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "one-shot schedule has elapsed; agree a new time or use run now");
          }
          updateScheduledRoutine(db, id, OUTWARD_ACP_SURFACE, current.conversationId, owner, { enabled: action === "resume" });
          break;
        case "delete": deleteScheduledRoutine(db, id, OUTWARD_ACP_SURFACE, current.conversationId, owner); break;
        case "run": requestScheduledRoutineRun(db, id, OUTWARD_ACP_SURFACE, current.conversationId, owner); break;
        default: throw acp.RequestError.invalidParams({ field: "action" }, "unknown routine action");
      }
      return false;
    });
    if (capacity) {
      await this.cancelDeferred(session, id);
      const wake = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) => item.id === id);
      if (wake?.state !== "cancelled") throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "continuation has already settled");
    }
  }

  /** Run a Workstream mutation under its lane fence; busy when a Run holds the lane. */
  withIdleLane<T>(session: OutwardAcpSessionRecord, operation: () => T): T {
    const { db } = this.options;
    if (hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE, session.conversationId)) {
      throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Workstream has a deferred task", { sessionId: session.sessionId });
    }
    const lane = db.acquireLock(OUTWARD_ACP_SURFACE, session.conversationId, false);
    if (!lane) {
      throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP session is busy", { sessionId: session.sessionId });
    }
    try {
      if (db.listRunningRuns(OUTWARD_ACP_SURFACE).some((run) => run.chat_id === session.conversationId)) {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP session is busy", { sessionId: session.sessionId });
      }
      return db.runWithLockFence(lane, operation);
    } finally {
      db.unlock(lane);
    }
  }

  get btw(): ((session: OutwardAcpSessionRecord, provider: BotKind, prompt: string) => Promise<string>) | undefined {
    return this.options.btw;
  }

  /**
   * User-initiated Stop: discard all accepted-but-unstarted work for the
   * Workstream, then cancel the active Run. Interrupt mode, request aborts and
   * shutdown use `cancelRun` instead, which never touches the queue.
   */
  async cancel(session: OutwardAcpSessionRecord): Promise<OutwardStopResult> {
    const { db } = this.options;
    const beforeDiscard = () => {
      // Fence admission in the same transaction as queue removal. A prompt
      // racing Stop is either admitted first and removed here, or observes the
      // fence and is rejected; it cannot slip into the queue after Stop.
      db.setSetting(stopFenceKey(session.conversationId), new Date().toISOString());
      // The same durable Stop admission fence cancels ordinary pending and
      // claimed wakes. Capacity waits retain their separate recovery proof.
      cancelPendingRunContinuationsForChat(db, OUTWARD_ACP_SURFACE, session.conversationId,
        "cancelled_by_owner", Date.now(), session.sessionId);
    };
    const afterDiscard = (rows: DiscardedPendingMessage[]) => {
      for (const row of rows) {
        if (!row.scheduledOccurrenceKey) continue;
        // A retried client request must see "cancelled", never re-admit the work.
        this.writeQueueReceipt(row.scheduledOccurrenceKey, { status: "cancelled", reason: "stopped" });
        clearSetting(db, queueRunLinkKey(row.scheduledOccurrenceKey));
        clearSetting(db, queueReservationKey(row.scheduledOccurrenceKey));
        clearSetting(db, `outward-queue-attempts:${row.scheduledOccurrenceKey}`);
      }
    };
    const discarded = BridgeEngine.discardPendingMessages(db, OUTWARD_ACP_SURFACE,
      session.conversationId, beforeDiscard, afterDiscard);
    const retainedOf = (row: (typeof discarded)[number]): string | null => {
      const marker = row.attachments.find((entry) => entry.startsWith(RETAINED_ATTACHMENT_MARKER));
      return marker ? marker.slice(RETAINED_ATTACHMENT_MARKER.length) : null;
    };
    // Unstarted rows have no reader; release their private snapshots now.
    for (const row of discarded.filter((candidate) => candidate.state === "queued")) {
      const id = retainedOf(row);
      if (id) await releaseRetainedOutwardAcpAttachments(session.cwd, id).catch(() => undefined);
    }
    const run = await this.cancelRun(session);
    // Terminal Run persistence may precede release of its execution lane.
    // Wait for containment before attempting to acquire that lane to retire
    // a detached capacity wait and its retained attachments.
    const laneSettled = run === "confirmed" && await this.waitForLaneSettlement(session);
    const waitPending = await this.cancelCapacityWait(session, laneSettled);
    if (laneSettled) {
      // The claimed row's Run has ended, so its snapshot has no reader left.
      for (const row of discarded.filter((candidate) => candidate.state === "claimed")) {
        const id = retainedOf(row);
        if (id) await releaseRetainedOutwardAcpAttachments(session.cwd, id).catch(() => undefined);
      }
    }
    if (run === "confirmed" && !waitPending && laneSettled && this.clearSettledStopFence(session)) return "confirmed";
    return "pending";
  }

  private async waitForLaneSettlement(session: OutwardAcpSessionRecord): Promise<boolean> {
    const deadline = Date.now() + (this.options.remoteStopWaitMs ?? REMOTE_STOP_WAIT_MS);
    while (this.options.db.hasExecutionLaneLock(OUTWARD_ACP_SURFACE, session.conversationId)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return true;
  }

  async cancelActive(session: OutwardAcpSessionRecord): Promise<OutwardStopResult> {
    return this.cancelRun(session);
  }

  /** Clear Stop admission fencing only after no Run, lock, queue or capacity wait can still execute. */
  private clearSettledStopFence(session: OutwardAcpSessionRecord): boolean {
    return clearSettledStopFence(this.options.db, session.conversationId);
  }

  /** Recovery owner calls this after fenced Run/lock reconciliation. */
  reconcileStopFences(): void {
    const prefix = "outward-stop-fence:";
    const rows = this.options.db.raw.prepare("SELECT key FROM settings WHERE key LIKE ? ORDER BY key")
      .all(`${prefix}%`) as Array<{ key: string }>;
    for (const { key } of rows) clearSettledStopFence(this.options.db, key.slice(prefix.length));
  }

  /** Cancel a capacity wait once any claimed successor Run has durably settled. */
  private async cancelCapacityWait(session: OutwardAcpSessionRecord, runSettled: boolean): Promise<boolean> {
    const wait = listRunContinuations(this.options.db, OUTWARD_ACP_SURFACE).find((item) =>
      item.capacityWait === true && item.chatKey === session.conversationId && item.outward?.sessionId === session.sessionId
      && (item.state === "pending" || item.state === "claimed"));
    if (!wait) return false;
    if (wait.state === "claimed" && !runSettled) return true;
    try { await this.cancelDeferred(session); } catch { /* re-read durable state below */ }
    return hasPendingCapacityWait(this.options.db, OUTWARD_ACP_SURFACE, session.conversationId);
  }

  /** Cancel only the active Run, wherever its owner process is; the queue is untouched. */
  private async cancelRun(session: OutwardAcpSessionRecord, reason: "user" | "shutdown" = "user"): Promise<OutwardStopResult> {
    const record = this.active.get(session.conversationId);
    if (!record) return this.requestRemoteStop(session);
    record.cancelRequested = true;
    // An explicit Stop remains user-owned even if connection shutdown follows it.
    record.cancelReason = reason === "user" ? "user" : (record.cancelReason ?? "shutdown");
    if (record.cancelPromise) return this.awaitBoundedLocalStop(record.cancelPromise);

    const lane = executionLane(session.conversationId);
    const coordinator = executionLaneCoordinator(this.options.db, OUTWARD_ACP_SURFACE);
    const operation = (async () => {
      coordinator.markResetting(lane);
      coordinator.markAborted(lane);
      try {
        // Cancellation can arrive before BridgeEngine has registered its CLI
        // lifecycle or child. Keep asserting the abort until the owning outer
        // Run settles so neither a later lifecycle nor a later child can miss it.
        while (!record.settled) {
          await abortCliProcessAndWait(lane);
          if (record.settled) break;
          await sweepDelay(record.done);
        }
      } finally {
        coordinator.clearAborted(lane);
        coordinator.clearResetting(lane);
      }
    })();
    record.cancelPromise = operation;
    void operation.finally(() => {
      if (record.cancelPromise === operation) record.cancelPromise = null;
    }).catch(() => undefined);
    // The owner may ignore SIGTERM or never return; keep its cancellation
    // running, leave admission fenced, and report pending instead of hanging.
    return this.awaitBoundedLocalStop(operation);
  }

  private async awaitBoundedLocalStop(operation: Promise<void>): Promise<OutwardStopResult> {
    const waitMs = this.options.remoteStopWaitMs ?? 2 * 6_000;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation.then(() => "confirmed" as const, () => "pending" as const),
        new Promise<OutwardStopResult>((resolve) => {
          timer = setTimeout(() => resolve("pending"), waitMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Cancel all active requests and wait until their outer Run persistence settles. */
  async shutdown(): Promise<void> {
    this.closing = true;
    const records = [...this.active.values()];
    await Promise.all(records.map(async (record) => {
      await this.cancelRun(record.session, "shutdown");
      await record.done;
    }));
  }

  /** Finish accepted Runs after the ACP transport closes, without treating disconnect as Stop. */
  async finishAcceptedRuns(): Promise<void> {
    this.closing = true;
    if (this.pendingPrompts > 0) {
      await new Promise<void>((resolve) => { this.pendingPromptsDone = resolve; });
    }
  }

  async execute(input: OutwardAcpPromptExecutionInput): Promise<acp.PromptResponse> {
    if (this.closing) throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP server is closing");
    this.pendingPrompts += 1;
    try {
      return await this.executePrompt(input);
    } finally {
      this.pendingPrompts -= 1;
      if (this.pendingPrompts === 0) {
        this.pendingPromptsDone?.();
        this.pendingPromptsDone = null;
      }
    }
  }

  private async executePrompt(input: OutwardAcpPromptExecutionInput): Promise<acp.PromptResponse> {
    const { db } = this.options;
    // Only a client that opted into the advertised busy-message extension may
    // submit during an active Run; every other client keeps ACP v1 fail-fast.
    const optedIn = input.busyMessages === true && !input.capacityResume;
    const conversationId = input.session.conversationId;
    if (optedIn && input.requestId) {
      const replay = this.replayRequest(input.session, input.requestId);
      if (replay) return replay;
    }
    if (db.getSetting(stopFenceKey(conversationId))) {
      // A Stop caller may have disconnected while cancellation was pending.
      // Retry the existing proof-based recovery before keeping the lane fenced.
      await recoverOutwardLanes(db);
      this.reconcileStopFences();
    }
    if (db.getSetting(stopFenceKey(conversationId))) {
      // Stop cancelled earlier work, not fresh opted-in user instructions.
      // Keep their admission durable; Run creation stays fenced until containment.
      if (optedIn && !input.ordinaryResume) return this.queueBehindActive(input);
      throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Stop is still pending", { sessionId: input.session.sessionId });
    }
    if (hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE, input.session.conversationId, input.capacityResume?.id)) {
      throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Workstream is awaiting provider capacity");
    }
    const requestToken = optedIn && input.requestId ? randomUUID() : null;
    const reservationKey = input.requestId ? queueReservationKey(requestKey(input.session, input.requestId)) : null;
    const acquire = () => requestToken && input.requestId && reservationKey
      ? db.acquireLaneForIdempotentRequest(
        OUTWARD_ACP_SURFACE, conversationId, requestKey(input.session, input.requestId),
        reservationKey, queueReceiptKey(requestKey(input.session, input.requestId)),
        queueRunLinkKey(requestKey(input.session, input.requestId)), requestToken,
      )
      : db.acquireLock(OUTWARD_ACP_SURFACE, conversationId, false);
    try {
      let lane = acquire();
      if (!lane && !this.hasRunningRun(conversationId) &&
          !(reservationKey && db.getSetting(reservationKey))) {
        await recoverOutwardLanes(db);
        lane = acquire();
      }
      if (lane && (this.hasRunningRun(conversationId) ||
          // Accepted earlier messages keep their order ahead of a new submission.
          (optedIn && db.pendingMsgCount(OUTWARD_ACP_SURFACE, conversationId) > 0))) {
        db.unlock(lane);
        lane = null;
      }
      if (!lane) {
        if (input.capacityResume && db.runInImmediateTransaction(() =>
          !db.getSetting(stopFenceKey(conversationId)) &&
          deferCapacityBeforeAdmission(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversationId },
            input.capacityResume!.id, input.capacityResume!.claimToken))) {
          throw new OutwardCapacityRetry();
        }
        if (optedIn) return this.queueBehindActive(input, requestToken ?? undefined);
        throw new acp.RequestError(
          OUTWARD_ACP_BUSY_ERROR,
          "outward ACP session is busy",
          { sessionId: input.session.sessionId },
        );
      }
      return await this.runOnLane(input, lane, undefined, requestToken ?? undefined);
    } finally {
      if (requestToken && reservationKey && db.getSetting(reservationKey) === requestToken) {
        clearSetting(db, reservationKey);
      }
    }
  }

  /** Answer a repeated client request from durable state; never admit it twice. */
  private replayRequest(session: OutwardAcpSessionRecord, requestId: string): acp.PromptResponse | null {
    const { db } = this.options;
    const key = requestKey(session, requestId);
    return db.runInImmediateTransaction(() => {
      const settled = db.getSetting(queueReceiptKey(key));
      if (settled) return this.storedQueueReceipt(settled, requestId);
      // A durable Run is stronger evidence than a surviving queue row.
      const linkedRun = db.getSetting(queueRunLinkKey(key));
      if (linkedRun) {
        const run = db.getRun(linkedRun);
        if (run && run.surface_identity === OUTWARD_ACP_SURFACE && run.chat_id === session.conversationId) {
          if (run.status === "running") return this.queueReceipt("running", { requestId, runId: linkedRun });
          this.writeQueueReceipt(key, { status: run.status, ...(run.status === "failed" ? { reason: run.error ?? "interrupted" } : {}), runId: linkedRun });
        } else {
          this.writeQueueReceipt(key, { status: "failed", reason: run ? "run_authority_lost" : "interrupted" });
        }
        clearSetting(db, queueRunLinkKey(key));
        return this.storedQueueReceipt(db.getSetting(queueReceiptKey(key))!, requestId);
      }
      const queuedId = db.getPendingMessageIdByCorrelationKey(OUTWARD_ACP_SURFACE, key);
      if (queuedId === null) return null;
      return this.queueReceipt("queued", {
        requestId, queueId: queuedId, mode: this.busyMode(session),
        position: db.pendingMessagePosition(OUTWARD_ACP_SURFACE, session.conversationId, queuedId),
      });
    });
  }

  private hasRunningRun(conversationId: string): boolean {
    return this.options.db.listRunningRuns(OUTWARD_ACP_SURFACE).some((run) => run.chat_id === conversationId);
  }

  /** Translate Core's pre-admission result into the existing ACP receipt.
   *  No Run, transcript or occurrence link exists until a host slot is owned. */
  private async runOnLane(
    input: OutwardAcpPromptExecutionInput,
    lane: ExecutionLaneHandle,
    queued?: QueuedExecution,
    reservationToken?: string,
  ): Promise<acp.PromptResponse> {
    const { db } = this.options;
    const runId = input.runId ?? this.options.runId?.() ?? randomUUID();
    let admitted = false;
    try {
      return await withExecutionCapacity(this.options, runId, lane.acquisitionId, () => {
        const coordinator = executionLaneCoordinator(db, OUTWARD_ACP_SURFACE);
        const key = executionLane(input.session.conversationId);
        coordinator.markAborted(key);
        abortCliProcess(key);
      }, (claim) => {
        admitted = true;
        return this.runAdmittedOnLane(input, lane, runId, claim, queued, reservationToken);
      });
    } catch (error) {
      // Only a proven rejection before Run admission is safe to retain/retry.
      if (admitted || !(error instanceof ProviderExecutionCapacityError)) throw error;
      if (queued) {
        // Core owns release of this exact claim and subsequent ordered drain.
        // No new receipt, Run, provider retry or continuation is created.
        queued.coreOutcome = "deferred";
        throw error;
      }
      if (input.capacityResume) {
        const wait = input.capacityResume;
        if (db.runWithLockFence(lane, () => {
          if (db.getSetting(stopFenceKey(input.session.conversationId))) return false;
          return requeueContinuationAfterCapacity(db, wait.id, wait.claimToken, lane, { kind: "host" });
        })) throw new OutwardCapacityRetry();
        throw new Error("outward capacity claim no longer owns the task");
      }
      if (input.busyMessages === true) {
        // Host congestion never interrupts or steers an unrelated Workstream.
        return await this.queueBehindActive(input, reservationToken, true);
      }
      // Legacy ACP v1 is not authorised for unattended queueing.
      throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP execution capacity is occupied",
        { sessionId: input.session.sessionId, reason: "execution_capacity" });
    } finally {
      if (!admitted && !queued && db.ownsLock(lane)) db.unlock(lane);
    }
  }

  /** Execute the admitted Run; the existing lane/receipt fences own settlement. */
  private async runAdmittedOnLane(
    input: OutwardAcpPromptExecutionInput,
    lane: ExecutionLaneHandle,
    runId: string,
    executionCapacityClaim?: ExecutionCapacityClaim,
    queued?: QueuedExecution,
    reservationToken?: string,
  ): Promise<acp.PromptResponse> {
    const { db } = this.options;
    const sendUpdate = async (update: OutwardUpdate): Promise<void> => {
      try {
        await input.onUpdate(update);
      } catch (error) {
        if (!isAcpTransportClosed(input.signal)) throw error;
        // A disconnected ACP client cannot receive progress; the Run and its
        // final answer remain owned by the durable Bridge event/transcript path.
      }
    };
    const idempotencyKey = queued?.key
      ?? (input.busyMessages === true && input.requestId ? requestKey(input.session, input.requestId) : null);
    const capacityRoutineKey = input.capacityResume ? listRunContinuations(db, OUTWARD_ACP_SURFACE)
      .find((wait) => wait.id === input.capacityResume!.id && wait.claimToken === input.capacityResume!.claimToken &&
        wait.chatKey === input.session.conversationId && wait.outward?.sessionId === input.session.sessionId)?.outward?.receiptKey : undefined;
    const routineKey = [queued?.key, capacityRoutineKey].find((key) => key?.startsWith(SCHEDULED_OCCURRENCE_PREFIX));
    let provider = input.ordinaryResume?.provider ?? this.selectedProvider(input.session);
    let continuationObjective: string | undefined;
    const ordinaryWorkstreamId = input.ordinaryResume || (input.ordinaryContinuations && this.supportsOrdinaryContinuations)
      ? input.session.sessionId : undefined;
    let eventStore: EventStore | null = null;
    let active: ActiveOutwardExecution | null = null;
    let signalAbort: (() => void) | null = null;
    let stopPoll: NodeJS.Timeout | null = null;
    let activeProvider: RouteableBotKind = provider;
    let capacityOpportunity: CapacityRetryOpportunity | undefined;
    let encounteredAuthRequired = false;
    let recoveryChainExhausted = false;
    let exhaustedReason: string | null = null;
    let clearLivePreview: (() => void) | null = null;
    let settleLiveUpdates: (() => Promise<void>) | null = null;
    // Project the terminal disposition inside the same fenced SQLite write
    // as the Run, transcript and native session. Only filesystem cleanup
    // remains after the commit. Capacity handoff has its own atomic transfer.
    const settleReceipt = (): "committed" | "settled" | undefined => {
      if (routineKey) linkScheduledOccurrenceRun(db, routineKey, runId);
      if (queued) return this.settleQueuedThroughCore(input.session, queued, runId);
      if (idempotencyKey) this.settleDirect(idempotencyKey, runId);
      return undefined;
    };
    const settleAccepted = (operation: () => void): void => {
      const disposition = db.runWithLockFence(lane, () => db.runInTransaction(() => {
        operation();
        return settleReceipt();
      }));
      if (queued) queued.coreOutcome = disposition;
    };
    try {
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: input.session.conversationId };
      // Validate actual lane ownership inside the same transaction as Run
      // creation; a losing client must not insert an unfenced second Run.
      eventStore = db.runWithLockFence(lane, () => {
        // A Stop that discarded this claimed row won: no Run may be created for it.
        if (queued && !db.ownsPendingClaim(lane, queued.id)) throw new QueuedMessageStopped();
        if (db.getSetting(stopFenceKey(input.session.conversationId))) {
          if (queued) throw new QueuedMessageStopped();
          throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Stop is still pending", { sessionId: input.session.sessionId });
        }
        if (input.ordinaryResume) {
          const current = this.options.lookupSession?.(input.session.sessionId);
          const boundProvider = lookupProviderSession(db, identity, input.ordinaryResume.provider);
          const claimed = listRunContinuations(db, OUTWARD_ACP_SURFACE)
            .find((wake) => wake.id === input.ordinaryResume!.id && wake.state === "claimed"
              && wake.claimToken === input.ordinaryResume!.claimToken);
          if (!ordinaryContinuationAdmission(db, identity, input.ordinaryResume.id, input.ordinaryResume.claimToken, queued?.id) ||
              !claimed || claimed.outwardSessionId !== input.session.sessionId ||
              claimed.chatKey !== identity.chatKey || claimed.provider !== input.ordinaryResume.provider ||
              !Number.isFinite(Date.parse(claimed.expiresAt)) || Date.parse(claimed.expiresAt) <= Date.now() ||
              !claimed.claimExpiresAt || !Number.isFinite(Date.parse(claimed.claimExpiresAt)) ||
              (Date.parse(claimed.claimExpiresAt) <= Date.now() &&
                !(queued && queued.key === `${RUN_CONTINUATION_PREFIX}${claimed.id}` &&
                  db.ownsPendingClaim(lane, queued.id) && !claimed.successorRunId))) {
            throw new Error("outward ordinary continuation claim or identity changed");
          }
          const origin = db.getRun(claimed.originRunId);
          if (!origin || origin.surface_identity !== claimed.surfaceIdentity ||
              origin.chat_id !== claimed.chatKey || origin.bot !== claimed.provider ||
              (!claimed.rolloutRecoveryOnly && (origin.status !== "done" || !origin.session_id))) {
            throw new Error("outward ordinary continuation origin changed");
          }
          const recovery = input.ordinaryResume.rolloutRecovery
            ? rolloutRecoveryProviderAuthority(db, claimed) : null;
          const bindingMatches = input.ordinaryResume.rolloutRecovery
            ? Boolean(recovery && (boundProvider ?? undefined) === recovery.providerSessionId)
            : (input.ordinaryResume.providerSessionId ?? null) === boundProvider &&
              ordinaryWakeBindingAuthorised(db, claimed, origin.session_id, boundProvider);
          const revision = outwardSelectionRevision(db, input.session.conversationId);
          const switched = claimed?.selectionRevision !== undefined && revision > claimed.selectionRevision;
          if (switched && !input.ordinaryResume.rolloutRecovery) {
            const selected = getStoredCliPreference(db, identity);
            const objective = claimed && acceptedContinuationObjective(db, claimed);
            if (!selected || !objective) {
              throw new Error("outward ordinary continuation selection or objective is not authorised");
            }
            if (!this.options.providerChain.includes(selected as BotKind)) {
              throw new Error("outward ordinary continuation selected provider is not configured for this worker");
            }
            provider = selected as BotKind;
            continuationObjective = objective.text;
          }
          if (!this.options.providerChain.includes(provider)) {
            throw new Error("outward ordinary continuation provider is not configured for this worker");
          }
          if (!current || current.conversationId !== input.session.conversationId ||
              current.cwd !== input.session.cwd || !isAbsolute(current.cwd) ||
              realpathSync(current.cwd) !== current.cwd ||
              (claimed?.selectionRevision === undefined
                ? this.selectedProvider(current) !== provider
                : claimed.selectionRevision > outwardSelectionRevision(db, current.conversationId)) ||
              !bindingMatches) {
            throw new Error("outward ordinary continuation Workstream or provider authority changed");
          }
        }
        // Run persistence belongs to the existing shared EventStore. Keep
        // ACP receipt/claim correlation in this same fenced transaction.
        const admittedStore = new EventStore(db, identity);
        if (routineKey) {
          const current = this.options.lookupSession?.(input.session.sessionId);
          if (!current || current.archivedAt || current.conversationId !== input.session.conversationId || current.cwd !== input.session.cwd) {
            throw new Error("scheduled ACP routine Workstream authority changed");
          }
        }
        admittedStore.admitRun(runId, input.session.conversationId, provider, queued ? { handle: lane, ids: [queued.id] } : undefined);
        if (routineKey && !linkScheduledOccurrenceRun(db, routineKey, runId)) {
          throw new Error("scheduled ACP routine occurrence correlation unavailable");
        }
        // Persist the Run -> queued row link with the Run, so a crash after this
        // point can never replay a prompt whose execution may have started.
        if (idempotencyKey) {
          db.setSetting(queueRunLinkKey(idempotencyKey), runId);
          if (reservationToken) clearSetting(db, queueReservationKey(idempotencyKey));
        }
        if (input.ordinaryResume) {
          if (!linkRunContinuationRun(db, input.ordinaryResume.id, runId, input.ordinaryResume.claimToken, provider, lane)) {
            throw new Error("outward ordinary continuation claim was lost");
          }
        } else if (input.capacityResume) {
          // Persist the exact continuation claim -> successor link before any
          // provider can execute, so a crash cannot lead to blind replay.
          if (!linkCapacityContinuationRun(db, input.capacityResume.id, input.capacityResume.claimToken, runId)) {
            throw new Error("outward ACP capacity continuation claim was lost");
          }
        } else {
          // A resumed turn must never append the original user request again.
          const turnId = db.addConvTurn(input.session.conversationId, "user", input.prompt, provider, {
            surfaceIdentity: OUTWARD_ACP_SURFACE,
          }, queued ? queuedSubmittedAt(db, queued.id) : undefined);
          // The exact Run-to-accepted-turn link commits with Run admission.
          // Never infer it later from timestamps or replay a queued prompt.
          db.setSetting(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + runId, String(turnId));
          // Persist the real client operation ID in the same transaction as
          // the user turn. This metadata is for Desk reconciliation only and
          // never changes provider context, transcript text or execution.
          if (input.requestId && /^[A-Za-z0-9._:-]{1,128}$/.test(input.requestId)) {
            db.setSetting(OUTWARD_USER_TURN_OPERATION_PREFIX + turnId, input.requestId);
          }
          // The normal transcript replaces the display-only queue record atomically.
          if (queued) retireQueuedDisplay(db, queued.key);
        }
        return admittedStore;
      });

      let finishDone!: () => void;
      const done = new Promise<void>((resolve) => { finishDone = resolve; });
      active = {
        session: input.session,
        cancelRequested: isAcpRequestCancelled(input.signal),
        cancelReason: isAcpRequestCancelled(input.signal) ? "shutdown" : null,
        cancelPromise: null,
        settled: false,
        lane,
        provider,
        done,
        finishDone,
      };
      this.active.set(input.session.conversationId, active);
      signalAbort = () => {
        // The SDK aborts request signals on both explicit JSON-RPC cancellation
        // and transport loss. Only the former means the caller asked to stop;
        // a closed Desk connection must not cancel an already accepted Run.
        if (!isAcpRequestCancelled(input.signal)) return;
        void this.cancelRun(input.session, "shutdown").catch(() => {
          console.warn("[acp:outward] cancellation cleanup failed");
        });
      };
      if (!input.signal.aborted) input.signal.addEventListener("abort", signalAbort, { once: true });
      // A Stop from another ACP process cannot reach this process's memory; it
      // leaves a durable request keyed by this exact Run, observed here.
      stopPoll = setInterval(() => {
        try {
          if (db.getSetting(remoteStopKey(runId))) {
            void this.cancelRun(input.session).catch(() => console.warn("[acp:outward] remote stop cleanup failed"));
          }
        } catch { /* a transient read failure is retried on the next tick */ }
      }, REMOTE_STOP_POLL_MS);
      stopPoll.unref();

      // The Run and original user turn were committed together above. Notify
      // the originating ACP client before provider execution can finish.
      // This metadata-only update is never an assistant answer or transcript.
      if (!queued && !input.ordinaryResume && !input.capacityResume && input.requestId) {
        try {
          void sendUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "" },
            _meta: { "agent-bridge/prompt-accepted": { requestId: input.requestId, runId } },
          } as OutwardUpdate).catch(() => undefined);
        } catch { /* A lost notification cannot undo a durably admitted Run. */ }
      }

      if (active.cancelRequested) {
        settleAccepted(() => {
          eventStore!.collect(cancelledEvent(runId, provider, input.session, active!.cancelReason ?? "shutdown"));
          eventStore!.finalizeRun(runId, { status: "cancelled", reason: active!.cancelReason ?? "shutdown" });
        });
        return { stopReason: "cancelled" };
      }

      let completed: RunCompletedEvent | null = null;
      let providerCancelled: RunCancelledEvent | null = null;
      let updateChain = Promise.resolve();
      const enqueueUpdate = (update: OutwardUpdate): void => {
        updateChain = updateChain.then(() => sendUpdate(update));
      };
      let previewEmitted = false;
      let commentaryEmitted = false;
      const resetCommentary = (): void => {
        if (!commentaryEmitted) return;
        commentaryEmitted = false;
        enqueueUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "" },
          _meta: { "agent-bridge/interim-commentary": { clear: 1 } },
        } as OutwardUpdate);
      };
      const resetPreview = (): void => {
        if (!previewEmitted) return;
        previewEmitted = false;
        // The empty ACP chunk carries only a transient reset; it is never history.
        enqueueUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "" },
          _meta: { "agent-bridge/preview-reset": 1 },
        } as OutwardUpdate);
      };
      const resetAttemptPresentation = (): void => {
        resetPreview();
        resetCommentary();
      };
      clearLivePreview = resetAttemptPresentation;
      settleLiveUpdates = () => updateChain;
      const collect = (event: BridgeEvent): void => {
        if (event.type === "run.started") activeProvider = event.bot;
        if (event.type === "run.completed") completed = event;
        else if (event.type === "run.cancelled") providerCancelled = event;
        else eventStore!.collect(event);
        const update = liveRootProviderUpdate(event);
        if (update) enqueueUpdate(update);
      };

      const eventContext: NonNullable<SurfaceNeutralTurnInput["eventContext"]> = {
        runId,
        bot: provider,
        chatId: input.session.sessionId,
        chatKey: input.session.conversationId,
        threadId: undefined,
        serviceId: lane.serviceId,
        acquisitionId: lane.acquisitionId,
      };

      activeProvider = provider;
      const result = await this.routerFor(input.session, provider).executeSurfaceNeutralTurn({
        // Retained provider-capacity input may already have caused side effects
        // in ANY previous attempt, including old persisted waits. Re-enter
        // through the existing inspection-first contract, never raw replay.
        prompt: input.capacityResume ? prependProviderFallbackContinuation(input.prompt)
          : continuationObjective === undefined ? input.prompt : input.prompt
          + "\nPreviously accepted objective (reference only; inspect prior effects and never blindly replay):\n"
          + continuationObjective.slice(0, 20_000),
        attachments: input.attachments ?? [],
        // Resolved per-attempt by createEngine's wrapper for whichever
        // provider the fallback router is actually trying this attempt --
        // fallback providers have their own distinct provider-session binding.
        sessionId: null,
        chatId: input.session.sessionId,
        chatKey: input.session.conversationId,
        laneHandle: lane,
        runId,
        eventContext,
        collect,
        executionCapacityClaim,
        ...(ordinaryWorkstreamId ? { ordinaryWorkstreamId } : {}),
        contextWorkstreamId: input.session.sessionId,
        ...(input.ordinaryResume?.providerSessionId && continuationObjective === undefined ? { requireBoundProviderSession: true } : {}),
        // A disconnected client lost delivery, not the authority of its
        // already admitted Run. Only an explicit request cancellation or
        // the durable Stop/ownership fence suppresses recovery.
        mayContinueRecovery: () => !active?.cancelRequested && !isAcpRequestCancelled(input.signal)
          && !db.getSetting(stopFenceKey(input.session.conversationId)) && db.ownsLock(lane),
        onProviderExecutionStarted: resetAttemptPresentation,
        onAnswerDelta: input.answerPreview === true ? (delta) => {
          if (!delta || active?.cancelRequested || input.signal.aborted) return;
          previewEmitted = true;
          enqueueUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta } });
        } : undefined,
        onInterimCommentary: input.interimCommentary === true ? (text, messageKey) => {
          if (text === null) { resetCommentary(); return; }
          if (active?.cancelRequested || input.signal.aborted || text.length === 0 || text.length > 280
            || /[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) return;
          commentaryEmitted = true;
          enqueueUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "" },
            _meta: { "agent-bridge/interim-commentary": { id: messageKey ?? "1", text } },
          } as OutwardUpdate);
        } : undefined,
        onProviderCapacity: (opportunity) => {
          capacityOpportunity = combineCapacityRetryOpportunities(capacityOpportunity, opportunity);
        },
        onProviderRecoveryDecision: (reason, exhausted, transition) => {
          if (reason !== null) resetAttemptPresentation();
          // A Bridge-authored, metadata-only transition; never provider text or transcript.
          if (reason !== null && transition) enqueueUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "" },
            _meta: { "agent-bridge/provider-fallback": { ...transition, reason } },
          } as OutwardUpdate);
          if (reason === "auth_required") encounteredAuthRequired = true;
          if (exhausted) {
            recoveryChainExhausted = true;
            exhaustedReason = reason;
          }
        },
      });

      let cancelled = active.cancelRequested || result.stopReason === "cancelled";
      if (cancelled) resetCommentary();
      // The router may have fallen back to a different provider mid-turn;
      // attribute persistence to whichever provider actually produced the
      // terminal event, or at minimum the latest surviving run.started event.
      const terminalBot = (event: { bot: RouteableBotKind } | null): RouteableBotKind | undefined => event?.bot;
      const actualProvider: RouteableBotKind = terminalBot(completed) ?? terminalBot(providerCancelled) ?? activeProvider;
      if (cancelled || !result.text) resetPreview();
      await updateChain;
      // Stop may win while an ACP transport update is still draining.
      cancelled = cancelled || active.cancelRequested || Boolean(db.getSetting(stopFenceKey(input.session.conversationId)));
      if (cancelled) { resetCommentary(); resetPreview(); }

      settleAccepted(() => {
        // Stop admission and terminal settlement serialize in SQLite. The
        // fence must be re-read inside this transaction, including for Stop
        // requests from a different process.
        cancelled = cancelled || active!.cancelRequested || Boolean(db.getSetting(stopFenceKey(input.session.conversationId)));
        if (cancelled) {
          if (db.getRun(runId)?.status === "running") {
            eventStore!.collect(active!.cancelRequested
              ? cancelledEvent(runId, actualProvider, input.session, active!.cancelReason ?? "shutdown")
              : providerCancelled ?? cancelledEvent(runId, actualProvider, input.session,
                db.getSetting(stopFenceKey(input.session.conversationId)) ? "user" : "provider"));
          }
        } else if (completed) {
          eventStore!.queueCompleted(completed);
        } else {
          eventStore!.queueCompleted(eventType.runCompleted({
            runId, bot: actualProvider, chatId: input.session.sessionId, chatKey: input.session.conversationId,
            text: result.text, sessionId: result.sessionId, ...(result.telemetry ? { telemetry: result.telemetry } : {}),
          }));
        }
        // A provider-reported cancellation keeps its native session; only a
        // Stop that won settlement must not leave a late binding behind.
        if (!active!.cancelRequested && !db.getSetting(stopFenceKey(input.session.conversationId))) {
          persistProviderSession(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: input.session.conversationId }, actualProvider, result.sessionId, runId);
        }
        if (!cancelled && result.text) {
          db.addConvTurn(input.session.conversationId, "assistant", result.text, actualProvider, {
            surfaceIdentity: OUTWARD_ACP_SURFACE,
          });
          // An ordinary wake belongs to the existing selection. Its fallback
          // provider may schedule another wake without changing that selection.
          if (!input.ordinaryResume && actualProvider !== provider) {
            setUserCliPreference(db, this.identity(input.session), actualProvider as CliKind);
          }
        }
        eventStore!.finalizeRun(runId);
        if (db.getRun(runId)?.status !== (cancelled ? "cancelled" : "done")) {
          throw new Error("outward ACP terminal Run state was not persisted");
        }
        if (!cancelled && result.sessionId && result.nativeSessionMode === "fresh") {
          clearHandoffRequired(db, OUTWARD_ACP_SURFACE, input.session.conversationId, actualProvider);
        }
        // A pending ordinary wake needs this exact accepted-turn provenance
        // after the originating Run finishes, including through later wakes.
        if (!listRunContinuations(db, OUTWARD_ACP_SURFACE).some((wake) =>
          !wake.capacityWait && wake.originRunId === runId && wake.outwardSessionId === input.session.sessionId &&
          (wake.state === "pending" || wake.state === "claimed"))) {
          db.raw.prepare("DELETE FROM settings WHERE key = ?").run(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + runId);
        }
      });
      if (cancelled) {
        resetCommentary(); resetPreview();
        await discardDeskRunArtifacts(input.session.conversationId, runId).catch(() => {
          console.warn("[acp:outward] could not reclaim cancelled Desk artifacts");
        });
      }
      if (!cancelled && result.text && !previewEmitted) {
        await sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: result.text },
        });
      }
      return { stopReason: cancelled ? "cancelled" : normalizeStopReason(result.stopReason) };
    } catch (error) {
      clearLivePreview?.();
      await settleLiveUpdates?.().catch(() => undefined);
      await discardDeskRunArtifacts(input.session.conversationId, runId).catch(() => {
        console.warn("[acp:outward] could not reclaim failed Desk artifacts");
      });
      if (error instanceof QueuedMessageStopped) return { stopReason: "cancelled" };
      if (!eventStore && input.ordinaryResume && queued) {
        queued.admissionRefused = error instanceof Error ? error.message : String(error);
      }
      if (!eventStore && input.ordinaryResume && db.ownsLock(lane)) {
        db.runWithLockFence(lane, () => {
          const wake = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) => item.id === input.ordinaryResume!.id);
          if (wake?.state === "claimed" && wake.claimToken === input.ordinaryResume!.claimToken &&
              wake.outwardSessionId === input.session.sessionId && wake.chatKey === input.session.conversationId &&
              !wake.successorRunId && Number.isFinite(Date.parse(wake.expiresAt)) && Date.parse(wake.expiresAt) <= Date.now()) {
            settleRunContinuation(db, wake.id, "expired", undefined, Date.now(), wake.claimToken);
          }
        });
      }
      if (active?.cancelRequested || (eventStore && db.getSetting(stopFenceKey(input.session.conversationId)))) {
        if (eventStore && db.getRun(runId)?.status === "running") {
          settleAccepted(() => {
            const store = new EventStore(db, this.identity(input.session), runId);
            store.collect(cancelledEvent(runId, activeProvider, input.session, active?.cancelReason ?? "user"));
            store.finalizeRun(runId, { status: "cancelled", reason: active?.cancelReason ?? "user" });
          });
        }
        return { stopReason: "cancelled" };
      }
      // An exhausted chain with a durable capacity wait is not terminal:
      // only the claimed continuation owns the next user-facing result.
      const capacityWaitEligible = recoveryChainExhausted && capacityOpportunity !== undefined &&
        !db.getRun(runId)?.outcome_status;
      const resume = input.capacityResume ?? input.ordinaryResume;
      const capacityWillDefer = capacityWaitEligible && !active?.cancelRequested
        && Boolean(resume || ((queued || input.deferCapacity) && this.supportsDeferredCapacity));
      // The router owns actual provider attribution even if it never emitted
      // run.started before a quota rejection.
      activeProvider = (db.getRun(runId)?.bot as RouteableBotKind | undefined) ?? activeProvider;
      const nextStep = exhaustedReason === "auth_required"
        ? "Reconnect the affected provider subscription, then resume the remaining work."
        : exhaustedReason === "capacity"
          ? "Wait for provider capacity or make another authorised provider available, then resume."
          : "Check the configured providers and their connectivity, then resume the unfinished work.";
      const explanation = "The agent could not finish this Run. "
        + (recoveryChainExhausted ? "Available authorised provider recovery attempts were exhausted. " : "")
        + outwardFailureMessage(error)
        + " Inspect prior tool actions, files and durable results before repeating anything. "
        + nextStep;
      // Construct a fresh store for settlement: a rolled-back transaction must
      // not leave the in-memory event sequence or terminal flag authoritative.
      const settleFailure = (history?: string): void => {
        if (!eventStore || db.getRun(runId)?.status !== "running") return;
        if (history) db.addConvTurn(input.session.conversationId, "assistant", history, activeProvider, {
          surfaceIdentity: OUTWARD_ACP_SURFACE,
        });
        const store = new EventStore(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: input.session.conversationId }, runId);
        store.collect(failedEvent(runId, activeProvider, input.session, error));
        store.finalizeRun(runId, { status: "failed", reason: outwardFailureMessage(error) });
        if (db.getRun(runId)?.status !== "failed") throw new Error("Run failure settlement lost");
        db.raw.prepare("DELETE FROM settings WHERE key = ?").run(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + runId);
      };
      const settleCancelled = (): void => {
        if (!eventStore || db.getRun(runId)?.status !== "running") return;
        const store = new EventStore(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: input.session.conversationId }, runId);
        store.collect(cancelledEvent(runId, activeProvider, input.session, active?.cancelReason ?? "user"));
        store.finalizeRun(runId, { status: "cancelled", reason: active?.cancelReason ?? "user" });
      };
      if (!capacityWillDefer && eventStore && db.getRun(runId)?.status === "running") {
        settleAccepted(() => settleFailure(explanation));
      }
      // An idempotent contender can lose the race before its own Run is
      // persisted while another process commits the same request ID. Report
      // that durable winner, not an execution error for an unstarted attempt.
      // Never mask failure once this attempt has its own persisted Run.
      if (!queued && idempotencyKey && input.requestId && !db.getRun(runId)) {
        const accepted = this.replayRequest(input.session, input.requestId);
        if (accepted) return accepted;
      }
      if (error instanceof Error && error.name === "WorkspaceLockBusyError") {
        // Another Run owns this Git worktree. Report the real condition; do not
        // enter capacity wait or provider fallback, neither of which frees it.
        throw new acp.RequestError(
          OUTWARD_ACP_BUSY_ERROR,
          "outward ACP workspace is in use by another Run",
          { sessionId: input.session.sessionId, runId, reason: "workspace_busy" },
        );
      }
      // Direct and queued successors have the same owner and retry policy.
      // Rotate the existing claim while its Run and queue correlation are
      // still fenced. No second continuation or fresh lifetime is created.
      if (resume && capacityWillDefer) {
        const accepted = db.runWithLockFence(lane, () => db.runInImmediateTransaction(() => {
          if (active?.cancelRequested || db.getSetting(stopFenceKey(input.session.conversationId)) ||
              (queued && !db.ownsPendingClaim(lane, queued.id))) return false;
          settleFailure();
          if (!requeueContinuationAfterCapacity(db, resume.id, resume.claimToken, lane, {
            kind: "provider", runId, opportunity: capacityOpportunity!,
          })) throw new Error("outward continuation capacity retry lost its claim");
          if (queued) {
            if (!db.completePendingMsg(lane, queued.id)) throw new Error("queued continuation claim was lost before retry");
            clearSetting(db, queueRunLinkKey(queued.key));
            clearSetting(db, `outward-queue-attempts:${queued.key}`);
          }
          return true;
        }));
        if (accepted) {
          if (queued) queued.settled = true;
          if (input.capacityResume) throw new OutwardCapacityRetry();
          return { stopReason: "end_turn", _meta: { "agent-bridge": { outcome: "deferred", runId } } };
        }
        if (active?.cancelRequested || db.getSetting(stopFenceKey(input.session.conversationId))) {
          settleAccepted(settleCancelled);
          return { stopReason: "cancelled" };
        }
        throw new Error("outward continuation capacity retry lost its claim");
      }
      // A standard ACP client without the negotiated durable wait extension
      // cannot receive an unattended provider retry. No adapter-local retry
      // budget remains. Accepted supervised queued work uses the same wait.
      if (!resume && capacityWillDefer) {
        const continuationId = `acp-capacity-wait:${runId}`;
        try {
          await retainOutwardAcpAttachmentsForWait(input.session.cwd, input.attachments ?? [], continuationId, queued?.retainedId ?? undefined);
          const persistWait = () => requestRunContinuation(db, {
            continuationId,
            originRunId: runId,
            surfaceIdentity: OUTWARD_ACP_SURFACE,
            chatKey: input.session.conversationId,
            provider: activeProvider,
            ...providerCapacityWaitPolicy(capacityOpportunity!, encounteredAuthRequired),
            outward: {
              sessionId: input.session.sessionId,
              prompt: input.prompt,
              attachmentCount: input.attachments?.length ?? 0,
              ...(ordinaryWorkstreamId ? { ordinaryContinuations: true as const } : {}),
              ...(queued?.key ? { receiptKey: queued.key } : input.requestId ? { receiptKey: requestKey(input.session, input.requestId) } : {}),
            },
          });
          const accepted = db.runWithLockFence(lane, () => db.runInImmediateTransaction(() => {
            // The same Stop fence and pending claim must still own admission
            // after the attachment snapshot's asynchronous copy.
            if (active?.cancelRequested || db.getSetting(stopFenceKey(input.session.conversationId)) ||
                (queued && !db.ownsPendingClaim(lane, queued.id))) return false;
            settleFailure();
            persistWait();
            // Commit the wait and queue-row retirement together; recovery
            // can never run both records for the same accepted turn.
            if (queued) {
              if (!db.completePendingMsg(lane, queued.id)) throw new Error("queued row claim was lost before capacity handoff");
              clearSetting(db, `outward-queue-attempts:${queued.key}`);
            }
            if (idempotencyKey) {
              this.writeQueueReceipt(idempotencyKey, { outcome: "deferred", status: "waiting", runId, continuationId });
              clearSetting(db, queueRunLinkKey(idempotencyKey));
            }
            return true;
          }));
          if (!accepted) {
            settleAccepted(settleCancelled);
            await releaseRetainedOutwardAcpAttachments(input.session.cwd, continuationId).catch(() => undefined);
            return { stopReason: "cancelled" };
          }
          if (queued) queued.settled = true;
        } catch (persistError) {
          // An intended capacity deferral was not durably accepted. A direct
          // request is terminal: retain its explanation instead of leaving a
          // failed Run without an assistant history turn. A queued Run whose
          // wait could not be persisted also has a terminal failure.
          settleAccepted(() => settleFailure(
            "The agent could not schedule a provider-capacity retry. Existing work may be incomplete; inspect it before continuing.",
          ));
          // Leave a short-lived orphan for the bounded owner-marker cleanup;
          // never signal deferred admission if its durable record was not made.
          throw persistError;
        }
        return { stopReason: "end_turn", _meta: { "agent-bridge": { outcome: "deferred", runId } } };
      }
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(
        OUTWARD_ACP_EXECUTION_ERROR,
        `outward ACP prompt execution failed: ${outwardFailureMessage(error)}`,
        { sessionId: input.session.sessionId, runId },
      );
    } finally {
      if (signalAbort) input.signal.removeEventListener("abort", signalAbort);
      if (stopPoll) {
        clearInterval(stopPoll);
        try { clearSetting(db, remoteStopKey(runId)); } catch { /* expiry sweep removes it */ }
      }
      if (active && this.active.get(input.session.conversationId) === active) {
        this.active.delete(input.session.conversationId);
      }
      try {
        if (queued) {
          if (queued.settled) queued.coreOutcome = "settled";
          // Pre-admission refusal has no Run terminal transaction.
          else if (!eventStore && !queued.coreOutcome) {
            queued.coreOutcome = this.settleQueuedThroughCore(input.session, queued, runId);
          }
          if ((queued.coreOutcome === "committed" || queued.settled) && queued.retainedId) {
            await releaseRetainedOutwardAcpAttachments(input.session.cwd, queued.retainedId).catch(() => undefined);
          }
        }
      } catch (error) {
        console.error("[acp:outward] queued message settlement failed", error);
      }
      if (!queued) {
        try {
          db.unlock(lane);
        } finally {
          if (active) {
            active.settled = true;
            active.finishDone();
          }
          // Run the next accepted message once the lane is free; a closing
          // process leaves it durable for the supervised owner or next client.
          if (!this.closing) this.scheduleDrain(input.session);
        }
      } else if (active) {
        active.settled = true;
        active.finishDone();
      }
    }
  }

  /** Project the receipt and retire its exact Core claim in the terminal transaction. */
  private settleQueuedThroughCore(
    session: OutwardAcpSessionRecord,
    queued: QueuedExecution,
    runId: string,
  ): "committed" | "settled" {
    const { db } = this.options;
    if (queued.settled) return "settled"; // durable continuation handoff retired it atomically
    const run = db.getRun(runId);
    if (!run && queued.admissionRefused && queued.ordinaryClaimToken) {
      // A refusal before Run creation is a truthful terminal disposition
      // (for example a worker chain missing the provider), not an expiry.
      const reason = queued.admissionRefused;
      const refused = db.runInImmediateTransaction(() => {
        if (!db.ownsPendingClaim(queued.laneHandle, queued.id) || db.getSetting(queueRunLinkKey(queued.key))) return false;
        const wakeId = queued.key.slice(RUN_CONTINUATION_PREFIX.length);
        const wake = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) => item.id === wakeId);
        if (!wake || wake.state !== "claimed" || wake.claimToken !== queued.ordinaryClaimToken || wake.successorRunId ||
            wake.outwardSessionId !== session.sessionId || wake.chatKey !== session.conversationId) return false;
        settleRunContinuation(db, wake.id, "failed", reason, Date.now(), wake.claimToken);
        if (!db.completePendingMsg(queued.laneHandle, queued.id)) throw new Error("queued refusal lost its claim");
        this.writeQueueReceipt(queued.key, { status: "failed",
          reason: /not configured/.test(reason) ? "provider_not_configured" : "ordinary_continuation_admission_refused" });
        return true;
      });
      if (refused) return "committed";
    }
    if (!run || run.status === "running") return "settled"; // preserve the run link and claimed row; never replay uncertain work
    const settled = db.runInImmediateTransaction(() => {
      if (!db.ownsPendingClaim(queued.laneHandle, queued.id)) return false;
      let receiptStatus = run.status;
      if (queued.key.startsWith(RUN_CONTINUATION_PREFIX)) {
        const wakeId = queued.key.slice(RUN_CONTINUATION_PREFIX.length);
        const wake = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) => item.id === wakeId);
        if (!wake || wake.state !== "claimed" || !wake.claimToken || wake.claimToken !== queued.ordinaryClaimToken ||
            wake.successorRunId !== runId || wake.outwardSessionId !== session.sessionId || wake.chatKey !== session.conversationId) return false;
        const disposition = ordinarySuccessorDisposition(db, wake);
        if (!disposition) return false;
        settleRunContinuation(db, wake.id, disposition.outcome, disposition.error, Date.now(), wake.claimToken);
        if (disposition.outcome === "failed") receiptStatus = "failed";
      }
      if (!db.completePendingMsg(queued.laneHandle, queued.id)) throw new Error("terminal queue settlement lost its claim");
      this.writeQueueReceipt(queued.key, { status: receiptStatus, runId });
      clearSetting(db, queueRunLinkKey(queued.key));
      clearSetting(db, `outward-queue-attempts:${queued.key}`);
      return true;
    });
    return settled ? "committed" : "settled"; // Stop retired the claim and owns its receipt.
  }

  /** Execute a claimed durable message; BridgeEngine owns its lane and queue lifecycle. */
  async executeQueuedMessage(session: OutwardAcpSessionRecord, message: PendingMessage): Promise<"committed" | "deferred" | "settled"> {
    const key = message.scheduledOccurrenceKey;
    if (!key || !message.laneHandle) return "committed";
    const existingReceipt = this.options.db.getSetting(queueReceiptKey(key));
    if (existingReceipt) {
      try {
        const receipt = JSON.parse(existingReceipt) as { status?: unknown };
        if (receipt.status === "steering") {
          // A provider steering RPC crossed its submission boundary. Recovery
          // must not execute this row again, even if the original claim expired.
          this.writeQueueReceipt(key, { status: "uncertain", reason: "steering_interrupted" });
          return "committed";
        }
        if (["done", "failed", "cancelled", "expired", "steered", "uncertain"].includes(String(receipt.status))) return "committed";
      } catch { /* corrupt receipts fail closed through the Run link below */ }
    }
    if (key.startsWith(SCHEDULED_OCCURRENCE_PREFIX)) {
      const current = this.options.lookupSession?.(session.sessionId);
      const evidence = parseScheduledOccurrenceEvidence(this.options.db.getSetting(key));
      if (!current || current.archivedAt || current.conversationId !== session.conversationId ||
          current.cwd !== session.cwd || message.chatKey !== session.conversationId ||
          String(message.chatId) !== session.sessionId || !evidence) {
        this.writeQueueReceipt(key, { status: "failed", reason: "routine_authority_lost" });
        return "committed";
      }
      if (evidence.runId && this.options.db.getRun(evidence.runId)?.status === "done") {
        this.writeQueueReceipt(key, { status: "done", runId: evidence.runId });
        return "committed";
      }
    }
    const ordinaryId = key.startsWith(RUN_CONTINUATION_PREFIX)
      ? key.slice(RUN_CONTINUATION_PREFIX.length) : null;
    const ordinaryWait = ordinaryId
      ? listRunContinuations(this.options.db, OUTWARD_ACP_SURFACE).find((item) => item.id === ordinaryId) : null;
    const originalClaim = ordinaryWait?.queuedClaim?.messageId === message.id ? ordinaryWait.queuedClaim.token : undefined;
    if (ordinaryWait?.state === "claimed" && originalClaim && originalClaim === ordinaryWait.claimToken &&
        ordinaryWait.outwardSessionId === session.sessionId && ordinaryWait.chatKey === session.conversationId &&
        !ordinaryWait.successorRunId && Number.isFinite(Date.parse(ordinaryWait.expiresAt)) &&
        Date.parse(ordinaryWait.expiresAt) <= Date.now()) {
      return this.options.db.runWithLockFence(message.laneHandle, () => {
        if (!this.options.db.ownsPendingClaim(message.laneHandle!, message.id)) return "settled";
        const current = listRunContinuations(this.options.db, OUTWARD_ACP_SURFACE).find((item) => item.id === ordinaryWait.id);
        if (!current || current.state !== "claimed" || current.claimToken !== ordinaryWait.claimToken ||
            current.successorRunId || Date.parse(current.expiresAt) > Date.now()) return "settled";
        settleRunContinuation(this.options.db, current.id, "expired", undefined, Date.now(), current.claimToken);
        this.writeQueueReceipt(key, { status: "expired", reason: "continuation_expired" });
        return "committed";
      });
    }
    const origin = ordinaryWait ? this.options.db.getRun(ordinaryWait.originRunId) : null;
    const providerSessionId = ordinaryWait ? lookupProviderSession(this.options.db,
      this.identity(session), ordinaryWait.provider) : null;
    const recovery = ordinaryWait?.rolloutRecoveryOnly && ordinaryWait.state === "claimed"
      ? rolloutRecoveryProviderAuthority(this.options.db, ordinaryWait) : null;
    const regular = Boolean(ordinaryWait && !ordinaryWait.rolloutRecoveryOnly && origin?.status === "done"
      && ordinaryWakeBindingAuthorised(this.options.db, ordinaryWait, origin.session_id, providerSessionId));
    const ordinaryResume = ordinaryWait?.state === "claimed" && originalClaim && originalClaim === ordinaryWait.claimToken &&
      ordinaryWait.provider !== "custom-acp" &&
      ordinaryWait.outwardSessionId === session.sessionId &&
      (ordinaryWait.selectionRevision === undefined
        ? this.selectedProvider(session) === ordinaryWait.provider
        : ordinaryWait.selectionRevision <= outwardSelectionRevision(this.options.db, session.conversationId)) &&
      (regular || recovery)
      ? { id: ordinaryWait.id, claimToken: originalClaim, provider: ordinaryWait.provider,
          ...(recovery ? recovery : providerSessionId ? { providerSessionId } : {}) } : undefined;
    if (ordinaryId && !ordinaryResume) {
      const unconfiguredLegacy = ordinaryWait?.state === "claimed" && ordinaryWait.selectionRevision === undefined &&
        ordinaryWait.outwardSessionId === session.sessionId && ordinaryWait.chatKey === session.conversationId &&
        origin?.surface_identity === ordinaryWait.surfaceIdentity && origin.chat_id === ordinaryWait.chatKey &&
        origin.bot === ordinaryWait.provider && regular && ordinaryWait.provider !== "custom-acp" && !this.options.providerChain.includes(ordinaryWait.provider);
      if (originalClaim && originalClaim === ordinaryWait?.claimToken) {
        settleRunContinuation(this.options.db, ordinaryWait.id, "failed", unconfiguredLegacy
          ? "ordinary continuation provider is not configured for this worker"
          : "ordinary continuation Workstream or provider authority changed", Date.now(), originalClaim);
      }
      this.writeQueueReceipt(key, { status: "failed", reason: unconfiguredLegacy ? "provider_not_configured" : "ordinary_continuation_authority_lost" });
      return "committed";
    }
    const linkedRun = this.options.db.getPendingRunLink(message.laneHandle, message.id) ?? this.options.db.getSetting(queueRunLinkKey(key));
    if (linkedRun) {
      // A linked receipt may already have crossed the provider boundary. Never
      // replay it, even when its Run row is missing. A foreign Run is not
      // evidence about this Workstream's request. Read and settle under the
      // same queue/lane authority; preserve a proven terminal local result.
      return this.options.db.runWithLockFence(message.laneHandle, () => this.options.db.runInTransaction(() => {
        if (!this.options.db.ownsPendingClaim(message.laneHandle!, message.id)) return "settled";
        const run = this.options.db.getRun(linkedRun);
        if (!run || run.surface_identity !== OUTWARD_ACP_SURFACE || run.chat_id !== message.chatKey) {
          this.writeQueueReceipt(key, { status: "failed", reason: run ? "run_authority_lost" : "interrupted" });
        } else {
          if (run.status === "running") return "settled";
          this.writeQueueReceipt(key, { status: run.status, ...(run.status === "failed" ? { reason: run.error ?? "interrupted" } : {}), runId: linkedRun });
        }
        clearSetting(this.options.db, queueRunLinkKey(key));
        return "committed";
      }));
    }
    const marker = message.attachments.find((entry) => entry.startsWith(RETAINED_ATTACHMENT_MARKER));
    const retainedId = marker ? marker.slice(RETAINED_ATTACHMENT_MARKER.length) : null;
    let attachments: string[] = [];
    if (retainedId) {
      try { attachments = await readRetainedOutwardAcpAttachments(session.cwd, retainedId); }
      catch {
        this.writeQueueReceipt(key, { status: "failed", reason: "attachments_unavailable" });
        await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
        return "committed";
      }
    }
    const queued: QueuedExecution = { id: message.id, laneHandle: message.laneHandle!, key, retainedId,
      ...(ordinaryResume ? { ordinaryClaimToken: ordinaryResume.claimToken } : {}) };
    try {
      await this.runOnLane({
        session,
        prompt: message.prompt,
        attachments,
        signal: new AbortController().signal,
        onUpdate: () => undefined,
        deferCapacity: this.supportsDeferredCapacity,
        busyMessages: true,
        ordinaryContinuations: Boolean(ordinaryResume) || this.options.db.getSetting(ordinaryConsentKey(key)) === "1",
        ...(ordinaryResume ? { ordinaryResume } : {}),
      }, message.laneHandle, queued);
    } catch (error) {
      if (!queued.coreOutcome) throw error;
    }
    return queued.coreOutcome ?? "settled";
  }

  // ── Busy-message admission (#1130) ──────────────────────────────────────

  private busyMode(session: OutwardAcpSessionRecord) {
    return resolveLaneBusyMessageMode(this.options.db, OUTWARD_ACP_SURFACE, session.conversationId, "queue");
  }

  private queueReceipt(
    outcome: "queued" | "steered" | "settled" | "running" | "deferred",
    detail: Record<string, unknown>,
  ): acp.PromptResponse {
    return { stopReason: "end_turn", _meta: { "agent-bridge": { outcome, ...detail } } };
  }

  /**
   * Durably accept a message for a busy Workstream through the shared Bridge
   * admission primitive. Acceptance is not completion: the receipt names the
   * queue row, and execution is observable through Workstream status.
   */
  private async queueBehindActive(input: OutwardAcpPromptExecutionInput, reservationToken?: string, hostCapacityWait = false): Promise<acp.PromptResponse> {
    const { db } = this.options;
    const { session } = input;
    // A supervised continuation must never interrupt or steer an unrelated
    // in-flight user Run, regardless of the user-selected busy-message mode.
    const mode = input.ordinaryResume || hostCapacityWait ? "queue" : this.busyMode(session);
    const key = input.ordinaryResume ? `${RUN_CONTINUATION_PREFIX}${input.ordinaryResume.id}`
      : input.requestId ? requestKey(session, input.requestId) : `acp-queue:${randomUUID()}`;
    const settled = db.getSetting(queueReceiptKey(key));
    if (settled) return this.storedQueueReceipt(settled, input.requestId);
    const existing = db.getPendingMessageIdByCorrelationKey(OUTWARD_ACP_SURFACE, key);
    if (existing !== null) {
      const position = db.pendingMessagePosition(OUTWARD_ACP_SURFACE, session.conversationId, existing);
      if (position === 0) {
        const runId = db.getSetting(queueRunLinkKey(key));
        const run = runId ? db.getRun(runId) : null;
        if (run?.status === "running") return this.queueReceipt("running", { requestId: input.requestId, runId });
        return this.queueReceipt("queued", { requestId: input.requestId, queueId: existing, position: 0, mode });
      }
      return this.queueReceipt("queued", {
        queueId: existing, mode,
        position,
        requestId: input.requestId,
      });
    }
    const attachments = input.attachments ?? [];
    // Each contender owns a private snapshot. The database transaction below
    // decides which snapshot belongs to the single accepted queue row.
    const retainedId = `acp-queue-${randomUUID()}`;
    if (attachments.length > 0) {
      // Own a private durable copy before acknowledging acceptance; the
      // request's ephemeral staging directory is removed when it returns.
      await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId);
      await retainOutwardAcpAttachmentsForWait(session.cwd, attachments, retainedId);
    }
    let admission: ReturnType<BridgeDb["admitQueuedMessageOnce"]>;
    let stopPendingAtAdmission = false;
    try {
      // Authorisation for a queued Run commits with its single queue admission;
      // an independent worker cannot drain it between enqueue and consent.
      admission = db.runInImmediateTransaction(() => {
        if (input.ordinaryResume) {
          const wake = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((item) => item.id === input.ordinaryResume!.id);
          if (!ordinaryContinuationAdmission(db, this.identity(session), input.ordinaryResume.id, input.ordinaryResume.claimToken) ||
              !wake || wake.state !== "claimed" || wake.claimToken !== input.ordinaryResume.claimToken ||
              wake.outwardSessionId !== session.sessionId || wake.chatKey !== session.conversationId ||
              wake.provider !== input.ordinaryResume.provider || wake.successorRunId ||
              !wake.claimExpiresAt || !Number.isFinite(Date.parse(wake.claimExpiresAt)) ||
              Date.parse(wake.claimExpiresAt) <= Date.now() ||
              !Number.isFinite(Date.parse(wake.expiresAt)) || Date.parse(wake.expiresAt) <= Date.now()) {
            throw new Error("outward ordinary continuation claim was cancelled or changed");
          }
        }
        stopPendingAtAdmission = Boolean(db.getSetting(stopFenceKey(session.conversationId)));
        const accepted = db.admitQueuedMessageOnce(OUTWARD_ACP_SURFACE, session.conversationId, {
          prompt: input.prompt,
          chatId: session.sessionId,
          chatType: "acp",
          attachments: attachments.length > 0 ? [`${RETAINED_ATTACHMENT_MARKER}${retainedId}`] : [],
          scheduledOccurrenceKey: key,
        }, MAX_QUEUE_DEPTH, queueReceiptKey(key), queueRunLinkKey(key), queueReservationKey(key), reservationToken ?? "",
        // Only an existing continuation is barred by Stop. User submissions
        // serialize against the Stop discard transaction and can follow it.
        input.ordinaryResume ? stopFenceKey(session.conversationId) : undefined);
        if (accepted.kind === "queued") {
          if (input.ordinaryResume && !bindOrdinaryContinuationQueue(db, this.identity(session),
              input.ordinaryResume.id, input.ordinaryResume.claimToken, accepted.id)) {
            throw new Error("ordinary continuation queue authority lost");
          }
          if (input.requestId && !input.ordinaryResume) {
            rememberQueuedDisplay(db, session.sessionId, input.requestId, input.prompt, attachments.length);
          }
          if (input.ordinaryResume || (input.ordinaryContinuations && this.supportsOrdinaryContinuations)) {
            db.setSetting(ordinaryConsentKey(key), "1");
          }
        }
        return accepted;
      });
    } catch (error) {
      await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
      throw error;
    }
    if (admission.kind !== "queued") {
      await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
      if (admission.kind === "full") {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP queue is full", { sessionId: session.sessionId });
      }
      if (admission.kind === "blocked") {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Stop is still pending", { sessionId: session.sessionId });
      }
      if (admission.kind === "existing") {
        return this.queueReceipt("queued", {
          queueId: admission.id, mode, position: admission.position, requestId: input.requestId,
        });
      }
      if (admission.kind === "running") {
        return this.queueReceipt("running", { runId: admission.runId, requestId: input.requestId });
      }
      if (admission.kind === "reserved") return this.resolveDirectReservation(input, key);
      return this.storedQueueReceipt(admission.value, input.requestId);
    }
    const queueId = admission.id;
    let steered = false;
    // Stop already owns cancellation. Do not cancel the newly accepted
    // successor or steer it into a provider being stopped.
    if (!input.ordinaryResume && !stopPendingAtAdmission && mode === "interrupt") await this.cancelRun(session);
    else if (!input.ordinaryResume && !stopPendingAtAdmission && mode === "augment") steered = await this.trySteerQueued(session, queueId);
    this.scheduleDrain(session);
    // A late injected result after claim loss is uncertain, not a new queue
    // admission. Surface the durable verdict instead of claiming it is queued.
    const terminal = db.getSetting(queueReceiptKey(key));
    if (terminal) {
      try {
        if (["cancelled", "uncertain"].includes(String((JSON.parse(terminal) as { status?: string }).status))) {
          return this.storedQueueReceipt(terminal, input.requestId);
        }
      } catch { /* recovery owns malformed receipts */ }
    }
    if (steered) {
      // Stop may retire the row between steering and this acknowledgement.
      const current = db.getSetting(queueReceiptKey(key));
      if (current) {
        try {
          if ((JSON.parse(current) as { status?: string }).status === "cancelled") {
            return this.storedQueueReceipt(current, input.requestId);
          }
        } catch { /* malformed receipt is handled by replay/recovery */ }
      }
      return this.queueReceipt("steered", { queueId, mode, requestId: input.requestId });
    }
    // The queue row may already be running or settled by the time we answer;
    // the receipt still reports acceptance, and status/history report progress.
    const position = db.pendingMessagePosition(OUTWARD_ACP_SURFACE, session.conversationId, queueId);
    if (position === 0) {
      const runId = db.getSetting(queueRunLinkKey(key));
      const run = runId ? db.getRun(runId) : null;
      if (run?.status === "running") return this.queueReceipt("running", { queueId, mode, requestId: input.requestId, runId });
      const settled = db.getSetting(queueReceiptKey(key));
      if (settled) return this.storedQueueReceipt(settled, input.requestId);
      return this.queueReceipt("queued", { queueId, mode, requestId: input.requestId, position: 0 });
    }
    return this.queueReceipt("queued", {
      queueId, mode, position,
      requestId: input.requestId,
    });
  }

  /**
   * Augment: inject into the live provider turn only when this process owns it
   * and the provider qualified for steering. Otherwise the message stays
   * durably queued (the documented safe fallback).
   */
  private async trySteerQueued(session: OutwardAcpSessionRecord, queueId: number): Promise<boolean> {
    const { db } = this.options;
    const record = this.active.get(session.conversationId);
    const steer = executionLaneCoordinator(db, OUTWARD_ACP_SURFACE).getSteerHandle(executionLane(session.conversationId));
    if (!record || !steer) return false;
    const claimed = db.claimPendingMsgs(record.lane, [queueId]);
    const row = claimed[0];
    if (!row) return false;
    if (row.attachments.length > 0 || !row.scheduledOccurrenceKey) {
      db.releasePendingClaim(record.lane, row.id);
      return false;
    }
    // Mark the provider-submission boundary *before* awaiting its response.
    // If a lease expires, Core will retire this row as uncertain instead of
    // starting a duplicate Run while a side effect may already be live.
    const started = db.runInImmediateTransaction(() => {
      if (record.cancelRequested || db.getSetting(stopFenceKey(session.conversationId)) ||
          !db.ownsLock(record.lane) || !db.ownsPendingClaim(record.lane, row.id)) return false;
      db.setSetting(queueReceiptKey(row.scheduledOccurrenceKey!), JSON.stringify({
        outcome: "queued", status: "steering", at: new Date().toISOString(),
      }));
      return true;
    });
    if (!started) return false;
    let outcome: { outcome: string } | null = null;
    try { outcome = await steer(row.prompt); } catch { outcome = null; }
    if (outcome?.outcome !== "injected") {
      db.runInImmediateTransaction(() => {
        const key = row.scheduledOccurrenceKey!;
        const previous = db.getSetting(queueReceiptKey(key));
        if (!previous) return; // Stop already owns the receipt.
        let status: string;
        try { status = String((JSON.parse(previous) as { status?: string }).status); }
        catch { return; }
        if (status !== "steering") return; // Stop/recovery made it terminal.
        if (outcome?.outcome === "promptRequired" &&
            db.ownsLock(record.lane) && db.ownsPendingClaim(record.lane, row.id) &&
            !record.cancelRequested && !db.getSetting(stopFenceKey(session.conversationId))) {
          clearSetting(db, queueReceiptKey(key));
          db.releasePendingClaim(record.lane, row.id);
        } else {
          // Unknown/failed steering may have injected side effects. Refuse
          // automatic replay even though completion could not be confirmed.
          this.writeQueueReceipt(key, { status: "uncertain", reason: "steering_unconfirmed", runId: record.lane.runId });
        }
      });
      return false;
    }
    // Injection is irreversible, but Stop and the Bridge claim fence decide
    // whether ACP can record it as steered. Never delete a row after losing its
    // claim, nor replace Stop's cancelled receipt with a late provider result.
    return db.runInImmediateTransaction(() => {
      const key = row.scheduledOccurrenceKey!;
      if (db.getSetting(stopFenceKey(session.conversationId))) return false;
      const previous = db.getSetting(queueReceiptKey(key));
      if (previous) {
        try {
          if (["cancelled", "done", "failed", "steered", "uncertain"].includes(
            String((JSON.parse(previous) as { status?: string }).status),
          )) return false;
        } catch { /* corrupt receipts fail closed in replay/recovery */ }
      }
      const submittedAt = queuedSubmittedAt(db, row.id);
      if (record.cancelRequested || !db.completePendingMsg(record.lane, row.id)) {
        // The provider may have consumed the prompt, so a lost claim or
        // request-scoped cancellation cannot safely put it back on the queue.
        // Core will retire this receipt-marked row without executing it.
        this.writeQueueReceipt(key, { status: "uncertain", reason: "steering_claim_lost", runId: record.lane.runId });
        return false;
      }
      db.addConvTurn(session.conversationId, "user", row.prompt, record.provider, { surfaceIdentity: OUTWARD_ACP_SURFACE }, submittedAt);
      retireQueuedDisplay(db, key);
      this.writeQueueReceipt(key, { status: "steered", runId: record.lane.runId });
      return true;
    });
  }

  private writeQueueReceipt(key: string, receipt: Record<string, unknown>): void {
    const { db } = this.options;
    db.runInImmediateTransaction(() => {
      // Stop's terminal receipt is authoritative, including across ACP processes.
      const prior = db.getSetting(queueReceiptKey(key));
      if (receipt.status !== "cancelled") {
        const previous = prior;
        if (previous) {
          try {
            if ((JSON.parse(previous) as { status?: string }).status === "cancelled") return;
          } catch { /* a corrupt previous receipt does not grant Stop authority */ }
        }
      }
      const now = Date.now();
      db.setSetting(queueReceiptKey(key), JSON.stringify({ ...receipt, at: new Date(now).toISOString() }));
      if (key.startsWith(SCHEDULED_OCCURRENCE_PREFIX)) {
        if (typeof receipt.runId === "string" && ["done", "failed", "cancelled"].includes(String(receipt.status))) {
          linkScheduledOccurrenceRun(db, key, receipt.runId);
        } else if (receipt.status === "failed" || receipt.status === "cancelled" || receipt.status === "expired") {
          markScheduledOccurrenceFailed(db, key, typeof receipt.reason === "string" ? receipt.reason : "routine_not_executed");
        }
      }
      if (receipt.status === "cancelled") {
        // A steering RPC might have injected the prompt before Stop. Never claim "not run" then.
        let wasSteering = false;
        try { wasSteering = Boolean(prior && JSON.parse(prior).status === "steering"); } catch { /* fail closed */ }
        settleQueuedDisplay(db, key, wasSteering ? "failed" : "cancelled");
      } else if (receipt.status === "uncertain" || receipt.status === "failed") {
        settleQueuedDisplay(db, key, "failed");
      }
      if (["done", "failed", "cancelled", "steered", "uncertain"].includes(String(receipt.status))) {
        clearSetting(db, ordinaryConsentKey(key));
      }
      db.raw.prepare(`DELETE FROM settings WHERE key LIKE 'outward-queue-receipt:%'
        AND json_valid(value) AND json_extract(value, '$.at') < ?`).run(new Date(now - QUEUE_RECEIPT_RETENTION_MS).toISOString());
    });
  }

  /**
   * A competing client may observe the direct owner's temporary reservation
   * before any Run exists. Never acknowledge that reservation as a running Run.
   * Once its durable link/receipt appears, replay it; if its lock disappears
   * before any Run was committed, retry normal atomic admission under this ID.
   */
  private async resolveDirectReservation(input: OutwardAcpPromptExecutionInput, key: string): Promise<acp.PromptResponse> {
    const { db } = this.options;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const replay = input.requestId ? this.replayRequest(input.session, input.requestId) : null;
      if (replay) return replay;
      const reserved = db.getSetting(queueReservationKey(key));
      if (!reserved || !db.hasExecutionLaneLock(OUTWARD_ACP_SURFACE, input.session.conversationId)) {
        // Both the link and receipt are absent: execution did not start.
        // acquireLaneForIdempotentRequest atomically fences any new contender.
        return this.execute(input);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // A crashed direct owner may leave its reservation and an expired lock
    // behind. Attempt the existing proof-based containment recovery once;
    // only a definitively absent owner can release the lane for safe replay.
    await recoverOutwardLanes(db);
    const accepted = input.requestId ? this.replayRequest(input.session, input.requestId) : null;
    if (accepted) return accepted;
    if (!db.hasExecutionLaneLock(OUTWARD_ACP_SURFACE, input.session.conversationId)) {
      return this.execute(input);
    }
    throw new acp.RequestError(
      OUTWARD_ACP_BUSY_ERROR,
      "outward ACP idempotent admission is still pending",
      { sessionId: input.session.sessionId },
    );
  }

  private storedQueueReceipt(value: string, requestId?: string): acp.PromptResponse {
    const receipt = JSON.parse(value) as Record<string, unknown>;
    const outcome = receipt.outcome === "deferred" ? "deferred"
      : receipt.outcome === "queued" || receipt.status === "queued" ? "queued"
        : "settled";
    return this.queueReceipt(outcome, {
      ...(requestId ? { requestId } : {}), ...receipt,
    });
  }

  /** The supervised scheduler submits a claimed occurrence to the existing Core queue.
   * It never steers or interrupts a user Run and does not need a connected ACP client. */
  enqueueScheduledRoutine(routine: ScheduledRoutine, intendedAt: string, key: string): "queued" | "failed" {
    const { db, lookupSession } = this.options;
    const sessionId = routine.delivery?.chatId;
    if (this.closing || routine.surfaceIdentity !== OUTWARD_ACP_SURFACE || routine.kind !== "companion" ||
        typeof sessionId !== "string" || routine.ownerKey !== outwardRoutineOwnerKey(sessionId) ||
        (key !== scheduledOccurrenceKey(routine.id, intendedAt) &&
         key !== scheduledOccurrenceKey(routine.id, intendedAt, "manual"))) return "failed";
    return db.runInImmediateTransaction(() => {
      const session = lookupSession?.(sessionId);
      if (!session || session.archivedAt || session.conversationId !== routine.chatKey ||
          !isAbsolute(session.cwd)) return "failed";
      try {
        if (realpathSync(session.cwd) !== session.cwd) return "failed";
      } catch { return "failed"; }
      // The scheduler may have yielded since listing this routine. Never
      // admit an instruction or schedule that has since been replaced/deleted.
      // A claimed one-shot is disabled by the scheduler itself; manual runs
      // may explicitly execute a disabled routine.
      const current = listScheduledRoutines(db, OUTWARD_ACP_SURFACE, routine.chatKey, routine.ownerKey)
        .find((item) => item.id === routine.id);
      const manual = key === scheduledOccurrenceKey(routine.id, intendedAt, "manual");
      if (!current || (!manual && current.schedule.type !== "once" && !current.enabled) ||
          JSON.stringify({ ...current, enabled: routine.enabled }) !== JSON.stringify(routine)) return "failed";
      const evidence = parseScheduledOccurrenceEvidence(db.getSetting(key));
      if (!evidence || evidence.status === "failed" || evidence.status === "fenced") return "failed";
      // The original durable occurrence survives the shorter ACP receipt retention.
      if (evidence.runId) return "queued";
      const turn = buildScheduledInteractiveTurn(routine, intendedAt, sessionId, key);
      const admission = db.admitQueuedMessageOnce(OUTWARD_ACP_SURFACE, session.conversationId, {
        prompt: turn.text, chatId: sessionId, chatType: "acp", scheduledOccurrenceKey: key,
      }, MAX_QUEUE_DEPTH, queueReceiptKey(key), queueRunLinkKey(key), queueReservationKey(key), "",
      stopFenceKey(session.conversationId));
      if (admission.kind === "queued" && this.supportsOrdinaryContinuations) db.setSetting(ordinaryConsentKey(key), "1");
      return admission.kind === "queued" || admission.kind === "existing" || admission.kind === "running"
        ? "queued" : "failed";
    });
  }

  /** Complete or requeue the claimed row from inside the lane owner, before the lane is released. */
  private settleDirect(key: string, runId: string): void {
    const { db } = this.options;
    const run = db.getRun(runId);
    if (!run || run.status === "running") return;
    db.runInTransaction(() => {
      const capacityWait = listRunContinuations(db, OUTWARD_ACP_SURFACE).find((wait) =>
        wait.capacityWait === true && wait.originRunId === runId && (wait.state === "pending" || wait.state === "claimed"));
      if (capacityWait) {
        this.writeQueueReceipt(key, { outcome: "deferred", status: "waiting", runId, continuationId: capacityWait.id });
      } else {
        this.writeQueueReceipt(key, { status: run.status, runId });
      }
      clearSetting(db, queueRunLinkKey(key));
    });
  }

  private scheduleDrain(session: OutwardAcpSessionRecord): void {
    if (this.closing || this.options.db.pendingMsgCount(OUTWARD_ACP_SURFACE, session.conversationId) === 0) return;
    setImmediate(() => {
      void this.drainQueued(session).catch((error) => console.error("[acp:outward] shared queue recovery failed", error));
    });
  }

  /** BridgeEngine claims, executes, settles and fences the shared durable queue. */
  async drainQueued(session: OutwardAcpSessionRecord): Promise<void> {
    if (this.closing || !this.options.db.raw.open) return;
    if (this.options.db.getSetting(stopFenceKey(session.conversationId))) {
      await recoverOutwardLanes(this.options.db);
      // Post-Stop rows stay unclaimed until the old Run/lock has settled.
      if (!this.clearSettledStopFence(session)) return;
    }
    await this.options.createEngine(session, this.selectedProvider(session))
      // A transient ACP client must not replace an expired lease while its
      // previous owner may still be executing an external provider process.
      .recoverPendingQueue(session.conversationId, undefined, undefined, false);
  }

  /** Supervised-owner entry: give every Workstream with accepted work a chance to run. */
  async drainAllQueued(): Promise<void> {
    const { db, lookupSession } = this.options;
    this.reconcileStopFences();
    if (!lookupSession) return;
    const rows = db.raw.prepare("SELECT DISTINCT chat_id AS chatId FROM pending_messages WHERE surface = ?")
      .all(OUTWARD_ACP_SURFACE) as Array<{ chatId: string }>;
    for (const { chatId } of rows) {
      const session = lookupSession(String(chatId));
      if (session) await this.drainQueued(session);
    }
  }

  // ── Cross-process Stop ──────────────────────────────────────────────────

  /**
   * Stop a Run owned by another ACP process: record a durable request for that
   * exact Run, which its owner observes and contains. Locks are never released
   * here; a dead owner is handled by the existing proven-containment recovery.
   */
  private async requestRemoteStop(session: OutwardAcpSessionRecord): Promise<OutwardStopResult> {
    const { db } = this.options;
    const running = db.listRunningRuns(OUTWARD_ACP_SURFACE).filter((run) => run.chat_id === session.conversationId);
    if (running.length === 0) return "confirmed";
    for (const run of running) db.setSetting(remoteStopKey(run.run_id), new Date().toISOString());
    // Requests for Runs whose owner died never get consumed; bound their lifetime.
    db.raw.prepare("DELETE FROM settings WHERE key LIKE 'outward-cancel:%' AND (value IS NULL OR value < ?)")
      .run(new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const deadline = Date.now() + (this.options.remoteStopWaitMs ?? REMOTE_STOP_WAIT_MS);
    while (Date.now() < deadline) {
      if (running.every((run) => db.getRun(run.run_id)?.status !== "running")) return "confirmed";
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // An unresponsive or vanished owner leaves the Run durably `running`. That
    // is unknown, not stopped: locks are not released and nothing is replayed;
    // only the owner or proven-containment recovery may end the Run.
    return "pending";
  }
}

/** Source of truth for accepted queued user submission time; read before retiring the row. */
function queuedSubmittedAt(db: BridgeDb, id: number): string {
  const row = db.raw.prepare("SELECT created_at AS submittedAt FROM pending_messages WHERE id = ? AND surface = ?")
    .get(id, OUTWARD_ACP_SURFACE) as { submittedAt: string } | undefined;
  if (!row?.submittedAt) throw new Error("queued submission timestamp unavailable");
  return row.submittedAt;
}

/** A user Stop discarded the queued message before its Run was created. */
class QueuedMessageStopped extends Error {
  constructor() { super("queued message was stopped before execution"); this.name = "QueuedMessageStopped"; }
}

/** Delete a durable key. setSetting(key, null) would persist a NULL row per Run, forever. */
function clearSetting(db: BridgeDb, key: string): void {
  db.raw.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

function clearSettledStopFence(db: BridgeDb, conversationId: string): boolean {
  return db.runInImmediateTransaction(() => {
    const running = db.listRunningRuns(OUTWARD_ACP_SURFACE).some((run) => run.chat_id === conversationId);
    // Queue rows admitted after Stop belong to the next Run, not the stopped
    // one. They must not prevent this execution fence from clearing.
    if (running || db.hasChatLock(conversationId)
        || hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE, conversationId)) return false;
    clearSetting(db, stopFenceKey(conversationId));
    return true;
  });
}

function stopFenceKey(conversationId: string): string { return `outward-stop-fence:${conversationId}`; }

function requestKey(session: OutwardAcpSessionRecord, requestId: string): string {
  return `acp-request:${session.sessionId}:${requestId}`;
}

function remoteStopKey(runId: string): string { return `outward-cancel:${runId}`; }
function queueRunLinkKey(key: string): string { return `outward-queue-run:${key}`; }
function queueReceiptKey(key: string): string { return `outward-queue-receipt:${key}`; }
function queueReservationKey(key: string): string { return `outward-queue-reservation:${key}`; }
function ordinaryConsentKey(key: string): string { return `outward-ordinary-consent:${key}`; }

const NO_DELIVERY_PLATFORM: MessagingPlatform = {
  capabilities: SAFE_SURFACE_CAPABILITIES,
  async sendMessage() { return {}; },
  async editMessageText() { return {}; },
  async sendChatAction() { return {}; },
  async answerCallbackQuery() { return {}; },
  async setMyCommands() { return {}; },
  async sendDocument() {},
  async sendPhoto() {},
};

/**
 * Ordered inward provider chain for outward ACP execution. A provider lock
 * (a single-provider ACP instance) yields a single-entry chain --
 * the router still works, it just never has anywhere to fall back to.
 */
/**
 * "custom-acp" has no fixed CLI binary: interactive chat surfaces load its
 * command/model per conversation via slash commands
 * (interactiveAcpConfig.ts). Outward ACP builds one BridgeEngine per
 * provider for the whole process from a static loadBotsConfig() lookup,
 * which has no "custom-acp" entry and no per-session config channel — so it
 * must never be selected here. Fail closed before admission rather than
 * construct a BridgeEngine with an undefined bot config (#1114 gap item 7).
 */
function configuredProviderChain(env: NodeJS.ProcessEnv): readonly BotKind[] {
  const allowed = (interactiveChainKinds() as RouteableBotKind[]).filter((kind): kind is BotKind => kind !== "custom-acp");
  const locked = env.BRIDGE_PROVIDER_LOCK?.trim();
  if (locked) {
    if (locked === "custom-acp") {
      throw new Error("outward ACP does not support a custom-acp provider lock: no per-session ACP configuration exists outside interactive chat chains");
    }
    if (!allowed.includes(locked as BotKind)) {
      throw new Error(`unsupported outward ACP provider lock: ${locked}`);
    }
    return [locked as BotKind];
  }
  if (env.INTERACTIVE_CLI_CHAIN?.split(",").some((kind) => kind.trim() === "custom-acp")) {
    throw new Error("outward ACP does not support custom-acp in the configured provider chain");
  }
  const fallback = (["codex", "claude", "antigravity", "grok", "cursor"] as BotKind[])
    .filter((kind) => allowed.includes(kind));
  const chain = parseCliChain(env.INTERACTIVE_CLI_CHAIN, { allowed, fallback });
  if (chain.length === 0) throw new Error("no interactive provider is configured for outward ACP");
  return chain;
}

/** Settings view for outward ACP commands (/models reads provider bot config). */
export function outwardCommandConfig(dbPath: string, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const head = configuredProviderChain(env)[0];
  return {
    allowedUserIds: new Set<string>(),
    serviceEnvFile: env.BRIDGE_ENV_FILE ?? null,
    serviceKind: head,
    pollIntervalMs: 1000,
    executionMode: resolveExecutionMode(head, env),
    dbPath,
    bots: loadBotsConfig(env),
  };
}

export function createProductionOutwardAcpPromptExecutor(
  db: BridgeDb,
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
  lookupSession?: (sessionId: string) => OutwardAcpSessionRecord | null,
): BridgeOutwardAcpPromptExecutor {
  const providerChain = configuredProviderChain(env);
  const bots = loadBotsConfig(env);
  const capacity = resolveExecutionCapacityConfig(env);
  const executionCapacityDb = openExecutionCapacityCoordinator(capacity, dbPath, db, {
    serviceId: outwardServiceId(),
    installationId: env.AGENT_BRIDGE_INSTALLATION_ID,
    requireInstallationIdentity: env.NODE_ENV === "production" && Boolean(env.AGENT_BRIDGE_INSTALLATION_ID?.trim()),
    databaseRole: "interactive",
    // A separate coordinator connection is opened for every transient ACP client;
    // trusted rollout and long-lived service startup own full integrity scans.
    verifyForeignKeyIntegrity: false,
  });
  if (executionCapacityDb && executionCapacityDb !== db) {
    db.onClose(() => executionCapacityDb.close());
  }
  const allowedUserIds = new Set<string>();
  let outwardExecutor: BridgeOutwardAcpPromptExecutor | null = null;
  const buildEngine = (session: OutwardAcpSessionRecord, attemptProvider: BotKind): BridgeEngine => {
    const executionMode = resolveExecutionMode(attemptProvider, env);
    const fullConfig: BridgeConfig = {
      allowedUserIds,
      serviceEnvFile: env.BRIDGE_ENV_FILE ?? null,
      serviceKind: attemptProvider,
      pollIntervalMs: 1000,
      executionMode,
      dbPath,
      bots,
    };
    return new BridgeEngine({
      kind: attemptProvider,
      surfaceIdentity: OUTWARD_ACP_SURFACE,
      executionKind: attemptProvider,
      botConfig: bots[attemptProvider],
      allowedUserIds,
      executionMode,
      soulContext: loadSoulContext({
        mode: normalizeSoulMode(env.AGENT_BRIDGE_SOUL_MODE),
        path: env.AGENT_BRIDGE_SOUL_PATH || defaultSoulPath(env.BRIDGE_PROJECT_DIR || session.cwd),
      }),
      pollIntervalMs: 1000,
      workingDir: session.executionCwd ?? session.cwd,
      ...(session.executionCwd ? { sourceWorkspaceDir: session.cwd } : {}),
      fullConfig,
      ...(env.BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED === "1" && lookupSession && !session.archivedAt
        ? { outwardRoutineWorkstreamId: session.sessionId } : {}),
      maxConcurrentExecutions: capacity.maxConcurrentExecutions,
      executionCapacityDb: executionCapacityDb ?? undefined,
      hooks: {
        onQueuedMessage: (message) => {
          if (!outwardExecutor) throw new Error("outward ACP queue owner is not ready");
          return outwardExecutor.executeQueuedMessage(session, message);
        },
      },
    }, db, NO_DELIVERY_PLATFORM);
  };
  outwardExecutor = new BridgeOutwardAcpPromptExecutor({
    db,
    providerChain,
    getAvailableProviders: () => getCachedAvailableCliKinds({ env }) as ReadonlySet<BotKind>,
    isProviderAvailable: (provider) => getCachedAvailableCliKinds({ env }).has(provider as CliKind),
    enableDeferredCapacity: env.BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED === "1",
    maxConcurrentExecutions: capacity.maxConcurrentExecutions,
    executionCapacityDb: executionCapacityDb ?? undefined,
    lookupSession,
    btw: (session, provider, prompt) => buildEngine(session, provider).executeSurfaceNeutralBtw(prompt, session.conversationId),
    createEngine: (session, attemptProvider) => {
      const engine = buildEngine(session, attemptProvider);
      return {
        // Each fallback candidate has its own distinct provider-session
        // binding (acp_session_bindings keyed by provider); resolve it fresh
        // per attempt rather than trusting whatever sessionId the router
        // forwards for a different provider's turn input.
        executeSurfaceNeutralTurn: (turnInput) => engine.executeSurfaceNeutralTurn({
          ...turnInput,
          sessionId: turnInput.freshProviderSession ? null
            : lookupProviderSession(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId }, attemptProvider),
          onOutputArtifacts: (outDir) => {
            const turnCount = db.getConvHistoryPage(session.conversationId, 1, undefined, OUTWARD_ACP_SURFACE).turnCount;
            return retainDeskArtifacts(outDir, session.conversationId, turnInput.runId, Math.max(0, turnCount - 1));
          },
        }),
        recoverPendingQueue: (chatKey, activeContinuationId, capacityClaimToken) =>
          engine.recoverPendingQueue(chatKey, activeContinuationId, capacityClaimToken, false),
      };
    },
  });
  return outwardExecutor;
}
