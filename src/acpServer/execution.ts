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
import { createHash, randomUUID } from "node:crypto";
import { persistAugmentFallback } from "../augmentFallback.js";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { abortCliProcess, abortCliProcessAndWait, toUserMessage } from "../cli.js";
import { loadBotsConfig, resolveExecutionCapacityConfig, resolveExecutionMode } from "../config.js";
import { acquireRunExecutionCapacity, openExecutionCapacityCoordinator, ProviderExecutionCapacityError, type RunExecutionCapacity } from "../executionCapacity.js";
import { combineCapacityRetryOpportunities, HOST_CAPACITY_RETRY_SECONDS, type CapacityRetryOpportunity } from "../providers/capacityRetryTiming.js";
import { prependAugmentContinuation, prependProviderFallbackContinuation } from "../promptWrapping.js";
import { refuseQueuedMessage, steerClaimedMessages, type QueueDisposition } from "../queueDisposition.js";
import { WORKSTREAM_COLLABORATION_PREFIX, type BridgeDb, type DiscardedPendingMessage } from "../db.js";
import { authorisedOutwardCollaboration, collaborationTaskExecution, collaborationBindingIdentity } from "../workstreamCollaboration.js";
import type { ExecutionLaneHandle } from "../db.js";
import { BridgeEngine, MAX_QUEUE_DEPTH, type ExecutionOutcome, type PendingMessage, type SurfaceNeutralTurnInput } from "../engine.js";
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
import { SCHEDULED_OCCURRENCE_PREFIX, linkScheduledOccurrenceRun, parseScheduledOccurrenceEvidence, scheduledOccurrenceKey } from "../scheduledRunCorrelation.js";
import { createSurfaceNeutralProviderRouter, type SurfaceNeutralProviderRouter } from "../surfaceNeutralProviderRouter.js";
import { fetchCodexCapacityResetAt } from "../codexUsage.js";
import { getCachedAvailableCliKinds } from "../interactiveCliAuth.js";
import { applyManualCliSwitchHandoff, getStoredCliPreference, setUserCliPreference, type CliKind } from "../interactiveBot.js";
import type { BotKind, BridgeConfig, RouteableBotKind } from "../types.js";
import { QUEUED_ATTACHMENT_MARKER, readRetainedOutwardAcpAttachments, retainOutwardAcpAttachmentsForWait, releaseRetainedOutwardAcpAttachments } from "./attachments.js";
import { listQueuedDisplay, rememberQueuedDisplay, settleQueuedDisplay, retireQueuedDisplay } from "./queuedDisplay.js";
import { resolveLaneBusyMessageMode } from "../busyMessageMode.js";
import { discardDeskRunArtifacts, retainDeskArtifacts } from "./artifacts.js";
import { hasPendingCapacityWait, acceptedContinuationObjective, ordinaryWakeBindingAuthorised, outwardSelectionRevision, outwardSelectionRevisionKey, listRunContinuations, linkCapacityContinuationRun, linkRunContinuationRun, RUN_CONTINUATION_PREFIX, OUTWARD_RUN_ACCEPTED_TURN_PREFIX, rolloutRecoveryProviderAuthority, cancelPendingRunContinuation, cancelPendingRunContinuationsForChat, deferCapacityBeforeAdmission, requeueClaimedOrdinaryWake, requeueContinuationAfterCapacity, settleRunContinuation, ordinaryContinuationAdmission, bindOrdinaryContinuationQueue, type RunContinuation } from "../runContinuation.js";


import { OUTWARD_ACP_SURFACE } from "./recovery.js";
export { OUTWARD_ACP_SURFACE } from "./recovery.js";
export const OUTWARD_ACP_EXECUTION_ERROR = -32001;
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
  augmentCancelled: boolean;
  cancelReason: "user" | "shutdown" | null;
  cancelPromise: Promise<void> | null;
  settled: boolean;
  readonly lane: ExecutionLaneHandle;
  readonly provider: RouteableBotKind;
  readonly prompt: string;
  readonly attachments: readonly string[];
  readonly queued: boolean;
  readonly done: Promise<void>;
  readonly finishDone: () => void;
};

export interface OutwardAcpPromptExecutionInput {
  session: OutwardAcpSessionRecord;
  prompt: string;
  augmentContext?: { activePrompt: string };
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
  capacityResume?: { id: string; claimToken: string; reconciliationUsed?: true };
  /** Explicit extension opt-in for ordinary objective outcomes and unattended wakes. */
  ordinaryContinuations?: boolean;
  /** Claimed and bound by the existing supervised worker, never ACP client input. */
  ordinaryResume?: { id: string; claimToken: string; provider: BotKind; providerSessionId?: string; rolloutRecovery?: true; reconciliationUsed?: true };
  /** ACP v1 caller opted into busy-message admission; otherwise a busy Workstream fails fast. */
  busyMessages?: boolean;
  /** Client idempotency token; a repeated submission never creates a second queue row or Run. */
  requestId?: string;
}

/** A durably queued message claimed by the lane owner for execution. */
type QueuedExecution = { id: number; key: string; retainedId: string | null };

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
  /** Changes when retained display-only history changes, even without a new Run. */
  historyRevision?: string;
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

export type OutwardAcpExecutionEngine = Pick<BridgeEngine, "executeSurfaceNeutralTurn" | "recoverPendingQueue" | "resumeAmendedObjective">;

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
  /** Authorised Codex usage telemetry for quota waits; the same reader messaging uses. */
  fetchCodexCapacityResetAt?: () => Promise<string | null>;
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

  private routerFor(session: OutwardAcpSessionRecord, initialProvider: BotKind, boundContinuation = false): SurfaceNeutralProviderRouter {
    const { db, providerChain, createEngine, isProviderAvailable } = this.options;
    const durablySelected = getStoredCliPreference(db, this.identity(session)) === initialProvider;
    return createSurfaceNeutralProviderRouter({
      db,
      // The selected provider and an explicitly bound continuation are both
      // authorized first attempts. Cached readiness cannot substitute a new
      // native session; genuine execution failure still uses normal fallback.
      isProviderAvailable: (candidate) => ((durablySelected || boundContinuation) && candidate === initialProvider)
        || isProviderAvailable?.(candidate) !== false,
      surfaceIdentity: OUTWARD_ACP_SURFACE,
      initialProvider,
      providerChain,
      engineForProvider: (attemptProvider) => ({
        executeSurfaceNeutralTurn: (turn) => createEngine(session, attemptProvider).executeSurfaceNeutralTurn({
          ...turn,
          sessionId: turn.freshProviderSession ? null : lookupProviderSession(db, {
            surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: turn.taskSelection?.sessionChatKey ?? session.conversationId,
          }, attemptProvider),
        }),
      }),
      fetchCodexCapacityResetAt: this.options.fetchCodexCapacityResetAt,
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
      historyRevision: createHash("sha256").update(JSON.stringify(listQueuedDisplay(db, session.sessionId))).digest("hex"),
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
    const capacity = db.runInTransaction(() => {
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
    const lane = db.acquireLock(OUTWARD_ACP_SURFACE, session.conversationId);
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
        // A submitted steer might have been read before Stop: never claim "not run".
        if (row.steeredRunId) settleQueuedDisplay(db, row.scheduledOccurrenceKey, "failed");
        clearSetting(db, queueRunLinkKey(row.scheduledOccurrenceKey));
        clearSetting(db, queueReservationKey(row.scheduledOccurrenceKey));
      }
    };
    const discarded = BridgeEngine.discardPendingMessages(db, OUTWARD_ACP_SURFACE,
      session.conversationId, beforeDiscard, afterDiscard);
    const retainedOf = (row: (typeof discarded)[number]): string | null => {
      const marker = row.attachments.find((entry) => entry.startsWith(RETAINED_ATTACHMENT_MARKER));
      return marker ? marker.slice(RETAINED_ATTACHMENT_MARKER.length) : null;
    };
    // Containment starts before any file cleanup is awaited.
    const stopping = this.cancelRun(session);
    stopping.catch(() => undefined);
    // Unstarted rows have no reader; release their private snapshots now.
    for (const row of discarded.filter((candidate) => candidate.state === "queued")) {
      const id = retainedOf(row);
      if (id) await releaseRetainedOutwardAcpAttachments(session.cwd, id).catch(() => undefined);
    }
    const run = await stopping;
    // Terminal Run persistence may precede release of its execution lane.
    // Wait for the exact admission fence before retiring a capacity wait and
    // its retained attachments.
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
    void operation.catch(() => undefined).then(() => {
      if (record.cancelPromise === operation) record.cancelPromise = null;
    });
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
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      this.reconcileStopFences();
    }
    if (db.getSetting(stopFenceKey(conversationId))) {
      // Stop cancelled earlier work, not fresh opted-in user instructions.
      // Keep their admission durable; Run creation stays fenced until cancellation settles.
      if (optedIn && !input.ordinaryResume) return this.queueBehindActive(input);
      throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Stop is still pending", { sessionId: input.session.sessionId });
    }
    if (hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE, input.session.conversationId, input.capacityResume?.id)) {
      if (input.ordinaryResume && requeueClaimedOrdinaryWake(db, input.ordinaryResume.id,
          input.ordinaryResume.claimToken, Date.now(), HOST_CAPACITY_RETRY_SECONDS)) throw new OutwardCapacityRetry();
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
      : db.acquireLock(OUTWARD_ACP_SURFACE, conversationId);
    const locallyOwned = () => this.active.has(conversationId);
    const authorisedCapacitySuccessor = input.capacityResume && listRunContinuations(db, OUTWARD_ACP_SURFACE).some((wait) =>
      wait.id === input.capacityResume!.id && wait.claimToken === input.capacityResume!.claimToken &&
      wait.state === "claimed" && wait.capacityWait && wait.chatKey === conversationId &&
      wait.outward?.sessionId === input.session.sessionId);
    try {
      // This process may still be containing the previous Run past its lane lease.
      let lane = locallyOwned() ? null : acquire();
      if (!lane && !locallyOwned() && !this.hasRunningRun(conversationId) &&
          !(reservationKey && db.getSetting(reservationKey))) {
        db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
        lane = acquire();
      }
      if (lane && (this.hasRunningRun(conversationId) ||
          // Accepted earlier messages keep their order ahead of every new
          // submission, including legacy clients that still fail fast. Only
          // the exact claimed capacity successor may resume ahead of them.
          (db.pendingMsgCount(OUTWARD_ACP_SURFACE, conversationId) > 0 && !authorisedCapacitySuccessor))) {
        db.unlock(lane);
        lane = null;
      }
      if (!lane) {
        if (input.capacityResume && db.runInTransaction(() =>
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
    return db.runInTransaction(() => {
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
    let capacity: RunExecutionCapacity;
    try {
      capacity = acquireRunExecutionCapacity(this.options, runId, lane.acquisitionId, () => {
        const key = executionLane(input.session.conversationId);
        executionLaneCoordinator(db, OUTWARD_ACP_SURFACE).markAborted(key);
        abortCliProcess(key);
      });
    } catch (error) {
      try {
        // Core's drainer keeps the exact claimed row and retries it in order.
        if (queued || !(error instanceof ProviderExecutionCapacityError)) throw error;
        if (input.capacityResume) {
          const wait = input.capacityResume;
          if (db.runWithLockFence(lane, () => !db.getSetting(stopFenceKey(input.session.conversationId))
            && requeueContinuationAfterCapacity(db, wait.id, wait.claimToken, lane, { kind: "host" }))) throw new OutwardCapacityRetry();
          throw new Error("outward capacity claim no longer owns the task");
        }
        // Host congestion never interrupts or steers an unrelated Workstream.
        if (input.busyMessages === true) return await this.queueBehindActive(input, reservationToken, true);
        // Legacy ACP v1 is not authorised for unattended queueing.
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP execution capacity is occupied",
          { sessionId: input.session.sessionId, reason: "execution_capacity" });
      } finally {
        if (!queued && db.ownsLock(lane)) db.unlock(lane);
      }
    }
    return this.runAdmittedOnLane(input, lane, runId, capacity, queued, reservationToken);
  }

  /** Execute the admitted Run; the existing lane/receipt fences own settlement. */
  private async runAdmittedOnLane(
    input: OutwardAcpPromptExecutionInput,
    lane: ExecutionLaneHandle,
    runId: string,
    executionCapacity: RunExecutionCapacity,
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
    let capacityReceiptKey: string | undefined;
    let routineKey: string | undefined;
    let provider: BotKind;
    let collaborationKey: string | undefined;
    let taskExecution: ReturnType<typeof collaborationTaskExecution>;
    try {
      capacityReceiptKey = input.capacityResume ? listRunContinuations(db, OUTWARD_ACP_SURFACE)
        .find((wait) => wait.id === input.capacityResume!.id && wait.claimToken === input.capacityResume!.claimToken &&
          wait.chatKey === input.session.conversationId && wait.outward?.sessionId === input.session.sessionId)?.outward?.receiptKey : undefined;
      routineKey = [queued?.key, capacityReceiptKey].find((key) => key?.startsWith(SCHEDULED_OCCURRENCE_PREFIX));
      collaborationKey = [idempotencyKey, capacityReceiptKey].find((key): key is string => Boolean(key?.startsWith(WORKSTREAM_COLLABORATION_PREFIX)));
      if (input.ordinaryResume) {
        const wake = listRunContinuations(db, OUTWARD_ACP_SURFACE).find(item => item.id === input.ordinaryResume!.id && item.claimToken === input.ordinaryResume!.claimToken);
        const receipt = wake && db.getActiveWorkstreamCollaborationForRun(wake.originRunId);
        if (receipt) collaborationKey = WORKSTREAM_COLLABORATION_PREFIX + receipt.id;
      }
      if (collaborationKey) taskExecution = collaborationTaskExecution(db, collaborationKey);
      provider = input.ordinaryResume?.provider ?? taskExecution?.provider ?? this.selectedProvider(input.session);
    } catch (error) {
      executionCapacity.release();
      if (!queued && db.ownsLock(lane)) db.unlock(lane);
      throw error;
    }
    const augmentContext = input.augmentContext;
    const effectivePrompt = augmentContext
      ? prependAugmentContinuation(augmentContext.activePrompt, input.prompt)
      : input.prompt;
    let continuationObjective: string | undefined;
    const ordinaryWorkstreamId = input.ordinaryResume || (input.ordinaryContinuations && this.supportsOrdinaryContinuations)
      ? input.session.sessionId : undefined;
    let eventStore: EventStore | null = null;
    let active: ActiveOutwardExecution | null = null;
    let signalAbort: (() => void) | null = null;
    let stopPoll: NodeJS.Timeout | null = null;
    let activeProvider: RouteableBotKind = provider;
    let laneReleased = false;
    let capacityOpportunity: CapacityRetryOpportunity | undefined;
    let capacityRequiresInspection = false;
    const reconciliation = { used: input.capacityResume?.reconciliationUsed === true
      || input.ordinaryResume?.reconciliationUsed === true };
    let encounteredAuthRequired = false;
    let recoveryChainExhausted = false;
    let exhaustedReason: string | null = null;
    let clearLivePreview: (() => void) | null = null;
    const disarmCancellation = () => {
      if (signalAbort) input.signal.removeEventListener("abort", signalAbort);
      signalAbort = null;
      if (stopPoll) clearInterval(stopPoll);
      stopPoll = null;
      try { clearSetting(db, remoteStopKey(runId)); } catch { /* expiry sweep removes it */ }
    };
    const correlationKeys = [...new Set([idempotencyKey, capacityReceiptKey,
      input.ordinaryResume ? `${RUN_CONTINUATION_PREFIX}${input.ordinaryResume.id}` : undefined].filter((key): key is string => Boolean(key)))];
    const stopped = () => active?.augmentCancelled ? "user" : active?.cancelRequested ? active.cancelReason ?? "shutdown"
      : db.getSetting(stopFenceKey(input.session.conversationId)) ? "user"
        : executionLaneCoordinator(db, OUTWARD_ACP_SURFACE).getCancellation(executionLane(input.session.conversationId))?.mode === "augment" ? "user" : null;
    const settle = (
      terminal: Parameters<typeof EventStore.settleAcceptedRun>[1]["terminal"],
      project: NonNullable<Parameters<typeof EventStore.settleAcceptedRun>[1]["project"]>,
      projectDeferred?: (wait: RunContinuation | null) => void,
    ) => EventStore.settleAcceptedRun(db, {
      lane, runId, pendingIds: queued ? [queued.id] : [],
      correlationKeys,
      claimToken: input.ordinaryResume?.claimToken, terminal, stopped,
      project, projectDeferred,
      // A capacity wait keeps its original deferred receipt; a direct wake has none.
      projectReceipt: (key, disposition) => { if (key === idempotencyKey) this.projectQueueDisposition(key, disposition); },
    });
    try {
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: input.session.conversationId };
      // Validate actual lane ownership inside the same transaction as Run
      // creation; a losing client must not insert an unfenced second Run.
      const admittedStore = db.runWithLockFence(lane, () => {
        if (this.closing) throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP server is closing");
        // A Stop that discarded this claimed row won: no Run may be created for it.
        if (queued && !db.ownsPendingClaim(lane, queued.id)) throw new QueuedMessageStopped();
        if (db.getSetting(stopFenceKey(input.session.conversationId))) {
          if (queued) throw new QueuedMessageStopped();
          throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Stop is still pending", { sessionId: input.session.sessionId });
        }
        // Another process may have committed a capacity wait after the early
        // busy check but before this lane acquisition. Re-read it under the
        // lane fence so an ordinary continuation cannot overtake its owner.
        if (input.ordinaryResume && hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE,
            input.session.conversationId, input.capacityResume?.id)) {
          const requeued = requeueClaimedOrdinaryWake(db, input.ordinaryResume.id,
            input.ordinaryResume.claimToken, Date.now(), HOST_CAPACITY_RETRY_SECONDS);
          const linkedQueue = db.hasPendingMessageForCorrelationKey(OUTWARD_ACP_SURFACE,
            `${RUN_CONTINUATION_PREFIX}${input.ordinaryResume.id}`);
          if (!requeued && !linkedQueue) {
            throw new OrdinaryWakeRefused("outward ordinary continuation lost capacity deferral authority");
          }
          // A linked row remains Core-owned and queued; only an unqueued wake
          // needs its claim rotated back to pending here.
          return null;
        }
        if (input.ordinaryResume) {
          const current = this.options.lookupSession?.(input.session.sessionId);
          const bindingIdentity = { ...identity, chatKey: taskExecution?.sessionChatKey ?? identity.chatKey };
          const boundProvider = lookupProviderSession(db, bindingIdentity, input.ordinaryResume.provider);
          const claimed = ordinaryContinuationAdmission(db, identity, input.ordinaryResume.id, input.ordinaryResume.claimToken, queued?.id);
          if (!claimed || claimed.outwardSessionId !== input.session.sessionId ||
              claimed.provider !== input.ordinaryResume.provider ||
              (queued && !db.ownsPendingClaim(lane, queued.id))) {
            throw new OrdinaryWakeRefused("outward ordinary continuation claim or identity changed");
          }
          const origin = db.getRun(claimed.originRunId)!;
          if (!claimed.rolloutRecoveryOnly && (origin.status !== "done" || !origin.session_id)) {
            throw new OrdinaryWakeRefused("outward ordinary continuation origin changed");
          }
          const recovery = input.ordinaryResume.rolloutRecovery
            ? rolloutRecoveryProviderAuthority(db, claimed) : null;
          const bindingMatches = input.ordinaryResume.rolloutRecovery
            ? Boolean(recovery && (boundProvider ?? undefined) === recovery.providerSessionId)
            : (input.ordinaryResume.providerSessionId ?? null) === boundProvider &&
              ordinaryWakeBindingAuthorised(db, claimed, origin.session_id, boundProvider);
          const revision = outwardSelectionRevision(db, input.session.conversationId);
          const switched = !collaborationKey && claimed?.selectionRevision !== undefined && revision > claimed.selectionRevision;
          if (switched && !input.ordinaryResume.rolloutRecovery) {
            const selected = getStoredCliPreference(db, identity);
            const objective = claimed && acceptedContinuationObjective(db, claimed);
            if (!selected || !objective) {
              throw new OrdinaryWakeRefused("outward ordinary continuation selection or objective is not authorised");
            }
            if (!this.options.providerChain.includes(selected as BotKind)) {
              throw new OrdinaryWakeRefused("outward ordinary continuation selected provider is not configured for this worker");
            }
            provider = selected as BotKind;
            continuationObjective = objective.text;
          }
          if (!this.options.providerChain.includes(provider)) {
            throw new OrdinaryWakeRefused("outward ordinary continuation provider is not configured for this worker");
          }
          if (!current || current.conversationId !== input.session.conversationId ||
              current.cwd !== input.session.cwd || !isAbsolute(current.cwd) ||
              realpathSync(current.cwd) !== current.cwd ||
              (!collaborationKey && claimed?.selectionRevision === undefined
                ? this.selectedProvider(current) !== provider
                : !collaborationKey && claimed.selectionRevision !== undefined && claimed.selectionRevision > outwardSelectionRevision(db, current.conversationId)) ||
              !bindingMatches) {
            throw new OrdinaryWakeRefused("outward ordinary continuation Workstream or provider authority changed");
          }
        }
        // Run persistence belongs to the existing shared EventStore. Keep
        // ACP receipt/claim correlation in this same fenced transaction.
        if (collaborationKey && (!this.options.providerChain.includes(provider) || !authorisedOutwardCollaboration(db, collaborationKey, input.session, queued && !input.ordinaryResume ? input.prompt : undefined))) {
          if (queued) {
            refuseQueuedMessage(db, lane, { id: queued.id, chatKey: lane.chatKey, scheduledOccurrenceKey: queued.key },
              { status: "failed", reason: "collaboration_authority_lost" });
            return null;
          }
          throw new Error("collaboration Workstream authority changed");
        }
        const admittedStore = new EventStore(db, identity);
        if (routineKey) {
          const current = this.options.lookupSession?.(input.session.sessionId);
          if (!current || current.archivedAt || current.conversationId !== input.session.conversationId || current.cwd !== input.session.cwd) {
            throw new Error("scheduled ACP routine Workstream authority changed");
          }
        }
        admittedStore.admitRun(runId, input.session.conversationId, provider, { handle: lane, ids: queued ? [queued.id] : [] });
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
      if (!admittedStore) throw new OutwardCapacityRetry();
      eventStore = admittedStore;

      let finishDone!: () => void;
      const done = new Promise<void>((resolve) => { finishDone = resolve; });
      active = {
        session: input.session,
        cancelRequested: isAcpRequestCancelled(input.signal),
        augmentCancelled: false,
        cancelReason: isAcpRequestCancelled(input.signal) ? "shutdown" : null,
        cancelPromise: null,
        settled: false,
        lane,
        provider,
        prompt: augmentContext ? `${augmentContext.activePrompt}\n\n${input.prompt}` : input.prompt,
        attachments: [...(input.attachments ?? [])],
        queued: Boolean(queued),
        done,
        finishDone,
      };
      this.active.set(input.session.conversationId, active);
      const owner = active;
      signalAbort = () => {
        // The SDK aborts request signals on both explicit JSON-RPC cancellation
        // and transport loss. Only the former means the caller asked to stop;
        // a closed Desk connection must not cancel an already accepted Run.
        if (!isAcpRequestCancelled(input.signal) || !owner || this.active.get(input.session.conversationId) !== owner) return;
        void this.cancelRun(input.session, "shutdown").catch(() => {
          console.warn("[acp:outward] cancellation cleanup failed");
        });
      };
      if (!input.signal.aborted) input.signal.addEventListener("abort", signalAbort, { once: true });
      // A Stop from another ACP process cannot reach this process's memory; it
      // leaves a durable request keyed by this exact Run, observed here.
      stopPoll = setInterval(() => {
        try {
          if (owner && this.active.get(input.session.conversationId) === owner && db.getSetting(remoteStopKey(runId))) {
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
        settle({ status: "cancelled", reason: active.cancelReason ?? "shutdown" }, (_status, store) =>
          store.collect(cancelledEvent(runId, provider, input.session, active!.cancelReason ?? "shutdown")));
        return { stopReason: "cancelled" };
      }

      let completed: RunCompletedEvent | null = null;
      let providerCancelled: RunCancelledEvent | null = null;
      let updateChain = Promise.resolve();
      const enqueueUpdate = (update: OutwardUpdate): void => {
        updateChain = updateChain.then(() => db.getLatestRunForConversation({
          surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: input.session.conversationId,
        })?.run_id === runId
          ? sendUpdate(update) : undefined).catch(() => undefined);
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
      const result = await this.routerFor(input.session, provider, Boolean(input.ordinaryResume || taskExecution?.provider)).executeSurfaceNeutralTurn({
        // Retained provider-capacity input may already have caused side effects
        // in ANY previous attempt, including old persisted waits. Re-enter
        // through the existing inspection-first contract, never raw replay.
        prompt: input.capacityResume ? prependProviderFallbackContinuation(effectivePrompt)
          : continuationObjective === undefined ? effectivePrompt : effectivePrompt
          + "\nPreviously accepted objective (reference only; inspect prior effects and never blindly replay):\n"
          + continuationObjective.slice(0, 20_000),
        attachments: input.attachments ?? [],
        reconciliation,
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
        executionCapacityClaim: executionCapacity.claim,
        onProviderExecutionSettled: executionCapacity.release,
        ...(ordinaryWorkstreamId ? { ordinaryWorkstreamId } : {}),
        contextWorkstreamId: input.session.sessionId,
        ...(taskExecution ? { taskSelection: { ...taskExecution, provider: taskExecution.provider ?? provider } } : {}),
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
        onProviderCapacity: (opportunity, recovery) => {
          capacityOpportunity = combineCapacityRetryOpportunities(capacityOpportunity, opportunity);
          capacityRequiresInspection ||= recovery?.requiresInspection === true;
        },
        deferCapacity: (queued || input.deferCapacity) && this.supportsDeferredCapacity,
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
      // Stop may win while an ACP transport update is still draining.
      cancelled = cancelled || stopped() !== null;
      if (cancelled) { resetCommentary(); resetPreview(); }

      eventStore.queueCompleted(completed ?? eventType.runCompleted({
        runId, bot: actualProvider, chatId: input.session.sessionId, chatKey: input.session.conversationId,
        text: result.text, sessionId: result.sessionId, ...(result.telemetry ? { telemetry: result.telemetry } : {}),
      }));
      // Stop admission and settlement serialize in SQLite: Core re-reads Stop
      // evidence inside this transaction, including from another process.
      const settled = settle(result.stopReason === "cancelled" ? { status: "cancelled", reason: "provider" } : { status: "done", store: eventStore }, (status, store) => {
        const stopReason = stopped();
        if (status === "cancelled") {
          store.collect(stopReason ? cancelledEvent(runId, actualProvider, input.session, stopReason === "user" ? "user" : "shutdown")
            : providerCancelled ?? cancelledEvent(runId, actualProvider, input.session, "provider"));
        }
        // A provider-reported cancellation keeps its native session; only a
        // Stop that won settlement must not leave a late binding behind.
        if (!stopReason) persistProviderSession(db, { ...this.identity(input.session), chatKey: taskExecution?.sessionChatKey ?? input.session.conversationId }, actualProvider, result.sessionId, runId);
        if (status === "done" && result.text) {
          db.addConvTurn(input.session.conversationId, "assistant", result.text, actualProvider, { surfaceIdentity: OUTWARD_ACP_SURFACE });
          // An ordinary wake belongs to the existing selection. Its fallback
          // provider may schedule another wake without changing that selection.
          if (!input.ordinaryResume && !collaborationKey && actualProvider !== provider) {
            setUserCliPreference(db, this.identity(input.session), actualProvider as CliKind);
          }
        }
        if (status === "done" && result.sessionId && result.nativeSessionMode === "fresh") {
          clearHandoffRequired(db, OUTWARD_ACP_SURFACE, taskExecution?.sessionChatKey ?? input.session.conversationId, actualProvider);
        }
        // A pending ordinary wake needs this exact accepted-turn provenance
        // after the originating Run finishes, including through later wakes.
        if (!listRunContinuations(db, OUTWARD_ACP_SURFACE).some((wake) =>
          !wake.capacityWait && wake.originRunId === runId && wake.outwardSessionId === input.session.sessionId &&
          (wake.state === "pending" || wake.state === "claimed"))) {
          clearSetting(db, OUTWARD_RUN_ACCEPTED_TURN_PREFIX + runId);
        }
      });
      if (settled.kind !== "terminal") throw new Error("outward ACP terminal Run state was not persisted");
      cancelled = settled.status === "cancelled";
      if (cancelled) {
        resetCommentary(); resetPreview();
        await discardDeskRunArtifacts(input.session.conversationId, runId).catch(() => {
          console.warn("[acp:outward] could not reclaim cancelled Desk artifacts");
        });
      }
      if (active) {
        disarmCancellation();
        await db.settleLaneRun(lane, runId);
        active.settled = true;
        while (active.cancelPromise) await active.cancelPromise.catch(() => undefined);
        if (this.active.get(input.session.conversationId) === active) this.active.delete(input.session.conversationId);
        if (!queued) {
          db.unlock(lane);
        }
        laneReleased = true;
        // The admitted Run is settled and its lane is released. A slow client
        // update must not hold joined ingress or queued successor work.
        active.finishDone();
        if (!cancelled && !this.closing && !executionLaneCoordinator(db, OUTWARD_ACP_SURFACE).hasCancellation(executionLane(input.session.conversationId))) {
          this.scheduleDrain(input.session);
        }
      }
      if (!cancelled && result.text && !previewEmitted) {
        enqueueUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: result.text },
        });
      }
      await updateChain.catch(() => undefined);
      return { stopReason: cancelled ? "cancelled" : normalizeStopReason(result.stopReason) };
    } catch (error) {
      // Provider execution has ended for this attempt. Free the host slot
      // before slow presentation, artifact cleanup or transport errors.
      executionCapacity.release();
      clearLivePreview?.();
      await discardDeskRunArtifacts(input.session.conversationId, runId).catch(() => {
        console.warn("[acp:outward] could not reclaim failed Desk artifacts");
      });
      if (error instanceof QueuedMessageStopped) return { stopReason: "cancelled" };
      if (error instanceof OutwardCapacityRetry) throw error;
      if (!eventStore && queued && error instanceof OrdinaryWakeRefused && db.ownsLock(lane)) {
        // Core validated the claim; the Workstream's own authority refused it.
        refuseQueuedMessage(db, lane, { id: queued.id, chatKey: lane.chatKey, scheduledOccurrenceKey: queued.key }, {
          status: "failed", reason: /not configured/.test(error.message) ? "provider_not_configured" : "ordinary_continuation_admission_refused",
        }, (key, disposition) => this.projectQueueDisposition(key, disposition), input.ordinaryResume?.claimToken, error.message);
      }
      // An exhausted chain with a durable capacity wait is not terminal:
      // only the claimed continuation owns the next user-facing result.
      const resume = input.capacityResume ?? input.ordinaryResume;
      const continuationId = `acp-capacity-wait:${runId}`;
      const capacity = {
        exhausted: recoveryChainExhausted,
        opportunity: capacityOpportunity,
        authRequired: encounteredAuthRequired,
        ...(reconciliation.used ? { reconciliationUsed: true as const } : {}),
        resume,
        newWait: (queued || input.deferCapacity) && this.supportsDeferredCapacity ? () => ({
          continuationId,
          outward: {
            sessionId: input.session.sessionId,
            prompt: capacityRequiresInspection && !augmentContext ? prependProviderFallbackContinuation(effectivePrompt) : effectivePrompt,
            attachmentCount: input.attachments?.length ?? 0,
            ...(ordinaryWorkstreamId ? { ordinaryContinuations: true as const } : {}),
            ...(queued?.key ? { receiptKey: queued.key } : input.requestId ? { receiptKey: requestKey(input.session, input.requestId) } : {}),
          },
          ...(reconciliation.used ? { reconciliationUsed: true as const } : {}),
        }) : undefined,
      };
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
      const settleFailure = (permitWait: boolean, history = explanation) => settle({
        status: "failed", reason: outwardFailureMessage(error), capacity: permitWait ? capacity : undefined,
      }, (status, store) => {
        if (status === "cancelled") {
          store.collect(cancelledEvent(runId, activeProvider, input.session, stopped() === "user" ? "user" : "shutdown"));
          return;
        }
        if (status === "failed") db.addConvTurn(input.session.conversationId, "assistant", history, activeProvider, { surfaceIdentity: OUTWARD_ACP_SURFACE });
        store.collect(failedEvent(runId, activeProvider, input.session, error));
        clearSetting(db, OUTWARD_RUN_ACCEPTED_TURN_PREFIX + runId);
      }, (wait) => {
        if (!idempotencyKey) return;
        if (wait) this.writeQueueReceipt(idempotencyKey, { outcome: "deferred", status: "waiting", runId, continuationId });
        clearSetting(db, queueRunLinkKey(idempotencyKey));
      });
      if (eventStore) {
        let disposition: ReturnType<typeof settle>;
        try {
          if (!resume && EventStore.mayDeferCapacity(db, runId, capacity) && !stopped()) {
            await retainOutwardAcpAttachmentsForWait(input.session.cwd, input.attachments ?? [], continuationId, queued?.retainedId ?? undefined);
          }
          disposition = settleFailure(true);
        } catch (persistError) {
          settleFailure(false, EventStore.mayDeferCapacity(db, runId, capacity)
            ? "The agent could not schedule a provider-capacity retry. Inspect prior results before continuing."
            : "The agent could not durably settle this Run. Existing work may be incomplete; inspect it before continuing.");
          throw persistError;
        }
        if (disposition.kind === "deferred") {
          if (input.capacityResume) throw new OutwardCapacityRetry();
          return { stopReason: "end_turn", _meta: { "agent-bridge": { outcome: "deferred", runId } } };
        }
        if (disposition.kind === "terminal" && disposition.status === "cancelled") {
          await releaseRetainedOutwardAcpAttachments(input.session.cwd, continuationId).catch(() => undefined);
          return { stopReason: "cancelled" };
        }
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
      if (error instanceof acp.RequestError) throw error;
      throw new acp.RequestError(
        OUTWARD_ACP_EXECUTION_ERROR,
        `outward ACP prompt execution failed: ${outwardFailureMessage(error)}`,
        { sessionId: input.session.sessionId, runId },
      );
    } finally {
      executionCapacity.release();
      // A failed terminal transaction cannot release an admitted Run's lane.
      // Keep its exact owner alive and retry until durable settlement succeeds.
      if (eventStore) await EventStore.settleAcceptedRunToTerminal(
        db, lane, runId,
        () => settle({ status: "failed", reason: "Run settlement could not be completed" }, (status, store) => {
            if (status === "cancelled") store.collect(cancelledEvent(runId, activeProvider, input.session, stopped() === "user" ? "user" : "shutdown"));
            else store.collect(failedEvent(runId, activeProvider, input.session, new Error("Run settlement could not be completed")));
          }),
        (attempt, error) => console.error(`[acp:outward] final Run settlement failed runId=${runId} attempt=${attempt}`, error),
      );
      disarmCancellation();
      if (active && !laneReleased) {
        // The lane is not free for a replacement until the supervised provider
        // and any cancellation have settled and its exact fence is cleared.
        await db.settleLaneRun(lane, runId);
        active.settled = true;
        while (active.cancelPromise) await active.cancelPromise.catch(() => undefined);
      }
      if (active && this.active.get(input.session.conversationId) === active) {
        this.active.delete(input.session.conversationId);
      }
      if (queued?.retainedId && !db.ownsPendingClaim(lane, queued.id)) {
        await releaseRetainedOutwardAcpAttachments(input.session.cwd, queued.retainedId).catch(() => undefined);
      }
      if (!queued && !laneReleased) {
        try { db.unlock(lane); } catch { /* the durable lane owner determines recovery */ }
      }
      active?.finishDone();
      // Signal joined callers only after terminal Run settlement and lane cleanup.
      if (!queued && !this.closing && (active?.augmentCancelled ||
          !executionLaneCoordinator(db, OUTWARD_ACP_SURFACE).hasCancellation(executionLane(input.session.conversationId)))) {
        this.scheduleDrain(input.session);
      }
    }
  }

  /** Core decided this row's disposition; record it on the ACP wire receipt. */
  projectQueueDisposition(key: string, disposition: QueueDisposition): void {
    const { db } = this.options;
    const prior = db.getSetting(queueReceiptKey(key));
    // The first terminal receipt is the client's answer, whoever wrote it.
    if (!prior || !isTerminalReceipt(prior)) this.writeQueueReceipt(key, { ...disposition });
    clearSetting(db, queueRunLinkKey(key));
  }

  /**
   * Validate Workstream authority and inputs for a row that Core claimed, then
   * run it. Core's drainer reads the durable row to decide what happens next;
   * this adapter never reports a lifecycle outcome of its own.
   */
  async executeQueuedMessage(session: OutwardAcpSessionRecord, message: PendingMessage): Promise<ExecutionOutcome> {
    const { db } = this.options;
    const key = message.scheduledOccurrenceKey;
    const lane = message.laneHandle;
    if (!key || !lane || this.closing) return "deferred";
    const refuse = (disposition: QueueDisposition, claimToken?: string, detail?: string): ExecutionOutcome => {
      refuseQueuedMessage(db, lane, message, disposition, (refused, result) => this.projectQueueDisposition(refused, result), claimToken, detail);
      return "deferred";
    };
    if (key.startsWith(WORKSTREAM_COLLABORATION_PREFIX) &&
        !authorisedOutwardCollaboration(db, key, session, message.prompt)) {
      return refuse({ status: "failed", reason: "collaboration_authority_lost" });
    }
    if (key.startsWith(SCHEDULED_OCCURRENCE_PREFIX)) {
      const current = this.options.lookupSession?.(session.sessionId);
      const evidence = parseScheduledOccurrenceEvidence(db.getSetting(key));
      if (!current || current.archivedAt || current.conversationId !== session.conversationId ||
          current.cwd !== session.cwd || message.chatKey !== session.conversationId ||
          String(message.chatId) !== session.sessionId || !evidence) {
        return refuse({ status: "failed", reason: "routine_authority_lost" });
      }
      if (evidence.runId && db.getRun(evidence.runId)?.status === "done") return refuse({ status: "done", runId: evidence.runId });
    }
    let ordinaryResume: OutwardAcpPromptExecutionInput["ordinaryResume"];
    if (message.ordinaryWake) {
      const { wake, claimToken } = message.ordinaryWake;
      const origin = db.getRun(wake.originRunId);
      const providerSessionId = lookupProviderSession(db, collaborationBindingIdentity(db, this.identity(session), wake.originRunId), wake.provider);
      const recovery = wake.rolloutRecoveryOnly ? rolloutRecoveryProviderAuthority(db, wake) : null;
      const regular = !wake.rolloutRecoveryOnly && origin?.status === "done"
        && ordinaryWakeBindingAuthorised(db, wake, origin.session_id, providerSessionId);
      const selected = db.getActiveWorkstreamCollaborationForRun(wake.originRunId)
        ? this.options.providerChain.includes(wake.provider as BotKind)
        : wake.selectionRevision === undefined
        ? this.selectedProvider(session) === wake.provider
        : wake.selectionRevision <= outwardSelectionRevision(db, session.conversationId);
      if (wake.provider === "custom-acp" || wake.outwardSessionId !== session.sessionId || !selected || !(regular || recovery)) {
        const unconfigured = wake.selectionRevision === undefined && wake.outwardSessionId === session.sessionId && regular
          && wake.provider !== "custom-acp" && !this.options.providerChain.includes(wake.provider);
        return refuse({ status: "failed", reason: unconfigured ? "provider_not_configured" : "ordinary_continuation_authority_lost" },
          claimToken, unconfigured ? "ordinary continuation provider is not configured for this worker"
            : "ordinary continuation Workstream or provider authority changed");
      }
      ordinaryResume = { id: wake.id, claimToken, provider: wake.provider,
        ...(recovery ? recovery : providerSessionId ? { providerSessionId } : {}) };
    }
    const marker = message.attachments.find((entry) => entry.startsWith(RETAINED_ATTACHMENT_MARKER));
    const retainedId = marker ? marker.slice(RETAINED_ATTACHMENT_MARKER.length) : null;
    let attachments: string[] = [];
    if (retainedId) {
      try { attachments = await readRetainedOutwardAcpAttachments(session.cwd, retainedId); }
      catch {
        if (this.closing) return "deferred";
        await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
        return refuse({ status: "failed", reason: "attachments_unavailable" });
      }
    }
    if (this.closing) return "deferred";
    const augmentContext = db.getAugmentContext(message.id);
    try {
      await this.runOnLane({
        session,
        prompt: message.prompt,
        augmentContext: augmentContext ?? undefined,
        attachments,
        signal: new AbortController().signal,
        onUpdate: () => undefined,
        deferCapacity: this.supportsDeferredCapacity,
        busyMessages: true,
        ordinaryContinuations: Boolean(ordinaryResume) || key.startsWith(WORKSTREAM_COLLABORATION_PREFIX) ||
          db.getSetting(ordinaryConsentKey(key)) === "1",
        ...(ordinaryResume ? { ordinaryResume } : {}),
      }, lane, { id: message.id, key, retainedId });
    } catch (error) {
      // The error was for a wire client that is not here. A row that is still
      // claimed was never settled, so Core must see the real failure.
      if (!(error instanceof ProviderExecutionCapacityError) && db.ownsPendingClaim(lane, message.id)) throw error;
    }
    // The Run has signalled settlement. Let Core finish containing the old
    // provider before the drainer reuses the lane for the next queued Run.
    const cancellation = executionLaneCoordinator(db, OUTWARD_ACP_SURFACE)
      .getCancellation(executionLane(session.conversationId));
    if (cancellation?.mode === "augment") await cancellation.promise.catch(() => undefined);
    return "deferred";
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
      admission = db.runInTransaction(() => {
        if (input.ordinaryResume) {
          const wake = ordinaryContinuationAdmission(db, this.identity(session), input.ordinaryResume.id, input.ordinaryResume.claimToken);
          if (!wake || wake.outwardSessionId !== session.sessionId || wake.provider !== input.ordinaryResume.provider) {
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
    else if (!input.ordinaryResume && !stopPendingAtAdmission && mode === "augment") {
      try {
        steered = await this.trySteerQueued(session, queueId);
      } catch (error) {
        console.warn("[acp:outward] augment preparation failed after queue admission", error);
      }
    }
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

  /** ACP-owned receipt and attachment handling around Core's augment policy. */
  private trySteerQueued(session: OutwardAcpSessionRecord, queueId: number): Promise<boolean> {
    const coordinator = executionLaneCoordinator(this.options.db, OUTWARD_ACP_SURFACE);
    return coordinator
      .steerInOrder(executionLane(session.conversationId), async () => {
        const steered = await this.steerQueuedRow(session, queueId);
        if (steered) return true;
        const record = this.active.get(session.conversationId);
        const lane = executionLane(session.conversationId);
        const row = this.options.db.dequeueMsgs(OUTWARD_ACP_SURFACE, session.conversationId).find(item => item.id === queueId);
        const receipt = row?.scheduledOccurrenceKey
          ? this.options.db.getSetting(queueReceiptKey(row.scheduledOccurrenceKey)) : null;
        let receiptStatus: string | null = null;
        try { receiptStatus = receipt ? String((JSON.parse(receipt) as { status?: unknown }).status ?? "") : null; } catch {}
        const activeRun = this.options.db.listRunningRuns(OUTWARD_ACP_SURFACE).some(run => run.chat_id === session.conversationId);
        if (!record || record.settled || !activeRun
            || coordinator.getFinalDelivery(lane)
            || receiptStatus === "uncertain" || receiptStatus === "cancelled") return false;
        if (!record.augmentCancelled) {
          const accepted = row;
          if (!accepted || !this.options.db.ownsLock(record.lane)) return false;
          const oldMarker = accepted.attachments.find(item => item.startsWith(RETAINED_ATTACHMENT_MARKER));
          const oldRetainedId = oldMarker ? oldMarker.slice(RETAINED_ATTACHMENT_MARKER.length) : null;
          let queuedAttachments: string[] = [];
          if (oldRetainedId) {
            try { queuedAttachments = await readRetainedOutwardAcpAttachments(session.cwd, oldRetainedId); }
            catch { return false; }
          }
          let retainedId: string | null = null;
          let updated = false;
          try {
            const amendedAttachments = [...record.attachments, ...queuedAttachments];
            if (amendedAttachments.length) {
              retainedId = `acp-queue-augment-${randomUUID()}`;
              await retainOutwardAcpAttachmentsForWait(session.cwd, amendedAttachments, retainedId, oldRetainedId ?? undefined, record.attachments.length);
            }
            updated = persistAugmentFallback(this.options.db, record.lane, record.prompt, accepted,
              retainedId ? [`${RETAINED_ATTACHMENT_MARKER}${retainedId}`] : []);
          } finally {
            if (!updated && retainedId) await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
          }
          if (!updated) return false;
          record.augmentCancelled = true;
          if (oldRetainedId) await releaseRetainedOutwardAcpAttachments(session.cwd, oldRetainedId).catch(() => undefined);
        }
        return { resume: record } as const;
      })
      .then(async (result) => {
        if (result === true) return true;
        if (result && typeof result === "object" && "resume" in result) {
          // Do not await lane cancellation from inside steerInOrder: the active
          // provider's lifecycle waits for that steering operation to settle.
          try {
            await this.options.createEngine(session, result.resume.provider as BotKind)
              .resumeAmendedObjective?.(session.conversationId, result.resume.done);
          } catch (error) {
            console.warn("[acp:outward] augment cancellation containment failed; queued follow-up retained", error);
          }
        }
        return false;
      });
  }

  private async steerQueuedRow(session: OutwardAcpSessionRecord, queueId: number): Promise<boolean> {
    const { db } = this.options;
    const record = this.active.get(session.conversationId);
    const steer = executionLaneCoordinator(db, OUTWARD_ACP_SURFACE).getSteering(executionLane(session.conversationId))?.steer;
    if (!record || record.augmentCancelled || !steer) return false;
    const claimed = db.claimPendingMsgs(record.lane, [queueId]);
    const row = claimed[0];
    if (!row) return false;
    const key = row.scheduledOccurrenceKey;
    if (row.attachments.length > 0 || !key) {
      db.releasePendingClaim(record.lane, row.id);
      return false;
    }
    const stopRequested = () => record.cancelRequested || Boolean(db.getSetting(stopFenceKey(session.conversationId)));
    let steered = false;
    const { detachedTurn } = await steerClaimedMessages(db, {
      lane: record.lane, rows: [row], steer, mayBegin: () => !stopRequested(),
      project: (verdict, owned) => {
        // Stop's cancelled receipt stays authoritative over a late provider reply.
        if (verdict === "not_injected" || db.getSetting(queueReceiptKey(key))) return;
        if (verdict !== "injected" || !owned || stopRequested()) {
          this.writeQueueReceipt(key, { status: "uncertain", runId: record.lane.runId,
            reason: verdict === "injected" ? "steering_claim_lost" : "steering_unconfirmed", prompt: row.prompt });
          return;
        }
        db.recordInjectedTurns(record.lane, [row], record.provider, { surfaceIdentity: OUTWARD_ACP_SURFACE });
        retireQueuedDisplay(db, key);
        this.writeQueueReceipt(key, { status: "steered", runId: record.lane.runId });
        steered = true;
      },
    });
    // A protocol-violating detached turn is contained with its provider process.
    if (detachedTurn) void this.cancelRun(session).catch(() => console.warn("[acp:outward] detached steering cancellation failed"));
    return steered;
  }

  private writeQueueReceipt(key: string, receipt: Record<string, unknown>): void {
    const { db } = this.options;
    db.runInTransaction(() => {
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
      if (receipt.status === "cancelled") {
        settleQueuedDisplay(db, key, "cancelled");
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
    // behind. Attempt the existing exact-owner recovery once; only an absent
    // owner with a settled Run can release the lane for safe replay.
    db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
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
  enqueueScheduledRoutine(routine: ScheduledRoutine, intendedAt: string, key: string): "queued" | "failed" | "deferred" {
    const { db, lookupSession } = this.options;
    const sessionId = routine.delivery?.chatId;
    if (this.closing) return "deferred";
    if (routine.surfaceIdentity !== OUTWARD_ACP_SURFACE || routine.kind !== "companion" ||
        typeof sessionId !== "string" || routine.ownerKey !== outwardRoutineOwnerKey(sessionId) ||
        (key !== scheduledOccurrenceKey(routine.id, intendedAt) &&
         key !== scheduledOccurrenceKey(routine.id, intendedAt, "manual"))) return "failed";
    return db.runInTransaction(() => {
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
      this.options.db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      // Post-Stop rows stay unclaimed until the old Run/lock has settled.
      if (!this.clearSettledStopFence(session)) return;
    }
    await this.options.createEngine(session, this.selectedProvider(session))
      .recoverPendingQueue(session.conversationId);
  }

  /** Supervised-owner entry: give every Workstream with accepted work a chance to run. */
  async drainAllQueued(): Promise<void> {
    const { db, lookupSession } = this.options;
    if (this.closing) return;
    this.reconcileStopFences();
    if (!lookupSession) return;
    const rows = db.raw.prepare("SELECT DISTINCT chat_id AS chatId FROM pending_messages WHERE surface = ?")
      .all(OUTWARD_ACP_SURFACE) as Array<{ chatId: string }>;
    await Promise.all(rows.map(async ({ chatId }) => {
      try {
        const session = lookupSession(String(chatId));
        if (session) await this.drainQueued(session);
      } catch (error) {
        console.error("[acp:outward] shared queue recovery failed", error);
      }
    }));
  }

  // ── Cross-process Stop ──────────────────────────────────────────────────

  /**
   * Stop a Run owned by another ACP process: record a durable request for that
   * exact Run, which its owner observes and cancels. Locks are never released
   * here; a dead owner is handled by exact-incarnation lane recovery.
   */
  private async requestRemoteStop(session: OutwardAcpSessionRecord): Promise<OutwardStopResult> {
    const { db } = this.options;
    const running = db.listRunningRuns(OUTWARD_ACP_SURFACE).filter((run) => run.chat_id === session.conversationId);
    // A terminal Run row is not enough: its owner must clear the exact lane admission.
    const contained = () => running.every((run) => db.getRun(run.run_id)?.status !== "running")
      && !db.hasExecutionLaneLock(OUTWARD_ACP_SURFACE, session.conversationId);
    if (contained()) return "confirmed";
    for (const run of running) db.setSetting(remoteStopKey(run.run_id), new Date().toISOString());
    // Requests for Runs whose owner died never get consumed; bound their lifetime.
    db.raw.prepare("DELETE FROM settings WHERE key LIKE 'outward-cancel:%' AND (value IS NULL OR value < ?)")
      .run(new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const deadline = Date.now() + (this.options.remoteStopWaitMs ?? REMOTE_STOP_WAIT_MS);
    while (Date.now() < deadline) {
      if (contained()) return "confirmed";
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // An unresponsive or vanished owner leaves the Run durably `running`. That
    // is unknown, not stopped: locks are not released and nothing is replayed;
    // only the owner or exact-owner recovery may end the Run.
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

/** This Workstream's authority refused a claimed wake; a transient failure never is this. */
class OrdinaryWakeRefused extends Error {}

function isTerminalReceipt(value: string): boolean {
  try { return ["done", "failed", "cancelled", "expired", "steered", "uncertain"].includes(String((JSON.parse(value) as { status?: unknown }).status)); }
  catch { return false; }
}

/** Delete a durable key. setSetting(key, null) would persist a NULL row per Run, forever. */
function clearSetting(db: BridgeDb, key: string): void {
  db.raw.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

function clearSettledStopFence(db: BridgeDb, conversationId: string): boolean {
  return db.runInTransaction(() => {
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
    serviceId: OUTWARD_ACP_SURFACE,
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
        onQueueDisposition: (key, disposition) => outwardExecutor?.projectQueueDisposition(key, disposition),
      },
    }, db, NO_DELIVERY_PLATFORM);
  };
  outwardExecutor = new BridgeOutwardAcpPromptExecutor({
    db,
    providerChain,
    getAvailableProviders: () => getCachedAvailableCliKinds({ env }) as ReadonlySet<BotKind>,
    isProviderAvailable: (provider) => getCachedAvailableCliKinds({ env }).has(provider as CliKind),
    fetchCodexCapacityResetAt: () => fetchCodexCapacityResetAt(),
    enableDeferredCapacity: env.BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED === "1",
    maxConcurrentExecutions: capacity.maxConcurrentExecutions,
    executionCapacityDb: executionCapacityDb ?? undefined,
    lookupSession,
    btw: (session, provider, prompt) => buildEngine(session, provider).executeSurfaceNeutralBtw(prompt, session.conversationId),
    createEngine: (session, attemptProvider) => {
      const engine = buildEngine(session, attemptProvider);
      return {
        executeSurfaceNeutralTurn: (turnInput) => engine.executeSurfaceNeutralTurn({
          ...turnInput,
          onOutputArtifacts: (outDir) => {
            const turnCount = db.getConvHistoryPage(session.conversationId, 1, undefined, OUTWARD_ACP_SURFACE).turnCount;
            return retainDeskArtifacts(outDir, session.conversationId, turnInput.runId, Math.max(0, turnCount - 1));
          },
        }),
        recoverPendingQueue: (chatKey, activeContinuationId, capacityClaimToken) =>
          engine.recoverPendingQueue(chatKey, activeContinuationId, capacityClaimToken),
        resumeAmendedObjective: (chatKey, settlement) => engine.resumeAmendedObjective(chatKey, settlement),
      };
    },
  });
  return outwardExecutor;
}
