import { isRolloutAdmissionRefusal, RolloutAdmissionError } from "../rolloutAdmissionGate.js";
import type { RunContextOccupancy } from "../repositories/runRepository.js";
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
import { abortCliProcess, toUserMessage } from "../cli.js";
import { loadBotsConfig, resolveExecutionCapacityConfig, resolveExecutionMode } from "../config.js";
import { acquireRunExecutionCapacity, openExecutionCapacityCoordinator, ProviderExecutionCapacityError, type RunExecutionCapacity } from "../executionCapacity.js";
import { combineCapacityRetryOpportunities, HOST_CAPACITY_RETRY_SECONDS, type CapacityRetryOpportunity } from "../providers/capacityRetryTiming.js";
import { prependAugmentContinuation, prependProviderFallbackContinuation } from "../promptWrapping.js";
import { messageAdmissionPolicy, refuseQueuedMessage, augmentQueuedMessages, type QueueDisposition } from "../queueDisposition.js";
import { WORKSTREAM_COLLABORATION_PREFIX, type BridgeDb, type DiscardedPendingMessage } from "../db.js";
import { admitCollaborationResumptions, authorisedOutwardCollaboration, collaborationTaskExecution, collaborationBindingIdentity, recordOutwardCollaborationTurn } from "../workstreamCollaboration.js";
import type { ExecutionLaneHandle } from "../db.js";
import { BridgeEngine, MAX_QUEUE_DEPTH, type ExecutionOutcome, type OutwardProviderFailure, type PendingMessage, type SurfaceNeutralTurnInput } from "../engine.js";
import { defaultSoulPath, loadSoulContext, normalizeSoulMode } from "../soul.js";
import { EventStore } from "../events/store.js";
import { type as eventType, type BridgeEvent, type RunCompletedEvent } from "../events/types.js";
import {
  executionLaneCoordinator, clearSettledStopFence, reconcileStopFences,
  remoteStopKey, stopFenceKey, requestRemoteCancellation, waitForLaneSettlement, watchRemoteCancellation,
} from "../executionLaneCoordinator.js";
import { SAFE_SURFACE_CAPABILITIES, type MessagingPlatform } from "../platform.js";
import { configuredOutwardProviderChain } from "../providers/selection.js";
import { clearHandoffRequired } from "../handoffState.js";
import { lookupProviderSession, persistProviderSession } from "../providers/sessionRuntime.js";
import type { OutwardAcpSessionRecord, OutwardAcpSessionRepository } from "../repositories/outwardAcpSessionRepository.js";
import { withIdleOutwardWorkstreamLane, selectedOutwardWorkstreamProvider, selectOutwardWorkstreamProvider, updateOutwardWorkstream, cleanupArchivedWorkstream, autoRotateOutwardProviderSession } from "./workstreamLifecycle.js";
import { parseReplyTarget, withReplyReference, type OutwardReplyReference } from "../outwardReplyReference.js";
import { OUTWARD_USER_TURN_OPERATION_PREFIX, OUTWARD_USER_TURN_ATTACHMENTS_PREFIX } from "../repositories/conversationRepository.js";
import { projectOutwardAttachmentMetadata, type OutwardAttachmentMetadata } from "../outwardAttachmentMetadata.js";
import { buildScheduledInteractiveTurn, deleteScheduledRoutine, latestDueScheduledOccurrence, listScheduledRoutines, nextScheduledRoutineAt, outwardRoutineOwnerKey, requestScheduledRoutineRun, updateScheduledRoutine, type ScheduledRoutine } from "../scheduledRoutines.js";
import { SCHEDULED_OCCURRENCE_PREFIX, encodeScheduledOccurrenceEvidence, linkScheduledOccurrenceRun, parseScheduledOccurrenceEvidence, scheduledOccurrenceKey } from "../scheduledRunCorrelation.js";
import { createSurfaceNeutralProviderRouter, type SurfaceNeutralProviderRouter } from "../surfaceNeutralProviderRouter.js";
import { fetchCodexCapacityResetAt } from "../codexUsage.js";
import { sanitizeProviderFailureText } from "../providers/providerFailureDetail.js";
import { getCachedAvailableCliKinds } from "../interactiveCliAuth.js";
import { getStoredCliPreference, setUserCliPreference, type CliKind } from "../interactiveBot.js";
import type { BotKind, BridgeConfig, RouteableBotKind } from "../types.js";
import { QUEUED_ATTACHMENT_MARKER, readRetainedOutwardAcpAttachments, retainOutwardAcpAttachmentsForWait, releaseRetainedOutwardAcpAttachments } from "./attachments.js";
import { recordWorkstreamStateChange, workstreamRunState, type WorkstreamState } from "../workstreamChangeProjection.js";
import { queuedHistoryRevisions } from "../repositories/workstreamHistoryRevision.js";
import { rememberQueuedDisplay, settleQueuedDisplay, retireQueuedDisplay, readQueuedPromptMetadata, recordOutwardPromptOrigin, recordOutwardReply, queueReplyTargetKey, bindOutwardReplyRequest, pruneOutwardReplyBindings } from "./queuedDisplay.js";
import { resolveLaneBusyMessageMode } from "../busyMessageMode.js";
import { cleanupExpiredDeskArtifacts, discardDeskRunArtifacts, stagedDeskRunArtifacts, retainDeskArtifacts } from "./artifacts.js";
import { hasPendingCapacityWait, acceptedContinuationObjective, ordinaryWakeBindingAuthorised, outwardSelectionRevision, listRunContinuations, linkCapacityContinuationRun, linkRunContinuationRun, RUN_CONTINUATION_PREFIX, OUTWARD_RUN_ACCEPTED_TURN_PREFIX, rolloutRecoveryProviderAuthority, cancelPendingRunContinuation, deferCapacityBeforeAdmission, requeueClaimedOrdinaryWake, requeueContinuationAfterCapacity, settleRunContinuation, ordinaryContinuationAdmission, bindOrdinaryContinuationQueue, continuationRequiresInspection, type RunContinuation } from "../runContinuation.js";


import { OUTWARD_ACP_SURFACE } from "./recovery.js";
export { OUTWARD_ACP_SURFACE } from "./recovery.js";
export const OUTWARD_ACP_EXECUTION_ERROR = -32001;
export const OUTWARD_ACP_BUSY_ERROR = -32002;

export function rethrowWorkstreamRolloutRefusal(error: unknown): never {
  if (isRolloutAdmissionRefusal(error)) {
    throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "Workspace rollout is in progress", { reason: "workspace_rollout_in_progress" });
  }
  throw error;
}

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
  readonly runId: string;
  cancelReason: "user" | "shutdown" | null;
  settled: boolean;
  readonly lane: ExecutionLaneHandle;
  readonly provider: RouteableBotKind;
  readonly retainedId: string | null;
  readonly done: Promise<void>;
  readonly finishDone: () => void;
};

export interface OutwardAcpPromptExecutionInput {
  session: OutwardAcpSessionRecord;
  prompt: string;
  augmentContext?: { activePrompt: string };
  attachments?: string[];
  /** Display metadata only, derived from validated embedded ingress. */
  attachmentMetadata?: OutwardAttachmentMetadata[];
  /** Browser/ACP supplies only the retained group ID; replyTo is Bridge-owned. */
  replyTarget?: string;
  replyTo?: OutwardReplyReference;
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
  /** Display-only MCP client name supplied by its host; empty means unnamed MCP. */
  mcpOrigin?: string;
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
  readonly supportsReplyReferences?: boolean;
}

/** Truthful Workstream state, derived only from durable Run records (#1101). */
export type OutwardWorkstreamState = WorkstreamState;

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
  /** Last retained occupancy of the selected provider's current native session. */
  context: RunContextOccupancy | null;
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
  requestEvidence?(session: OutwardAcpSessionRecord, requestId: string): Record<string, unknown>;
  usage?(session: OutwardAcpSessionRecord): Record<string, unknown>;
  /** Read shared durable continuation state once when projecting a Workstream list. */
  statusMany?(sessions: readonly OutwardAcpSessionRecord[]): OutwardWorkstreamStatus[];
  /** Configured provider discovery without a Workstream (same availability projection as status). */
  providerAvailability?(): OutwardWorkstreamStatus["providers"];
  updateWorkstream(sessions: Pick<OutwardAcpSessionRepository, "get" | "update">, session: OutwardAcpSessionRecord,
    change: { title?: string; archived?: boolean }): OutwardAcpSessionRecord | null;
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
  readonly supportsReplyReferences = true;
  private closing = false;

  private identity(session: OutwardAcpSessionRecord) {
    return { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
  }

  /** Durable per-Workstream selection when it is still in the chain, else the chain head. */
  private selectedProvider(session: OutwardAcpSessionRecord): BotKind {
    return selectedOutwardWorkstreamProvider(this.options.db, this.options.providerChain, session);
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
      this.options.db.pendingMsgQueuedCount(OUTWARD_ACP_SURFACE, session.conversationId), queuedHistoryRevisions(this.options.db, [session])[0]);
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
    const historyRevisions = queuedHistoryRevisions(this.options.db, sessions);
    return sessions.map((session, index) => this.statusWithContinuations(
      session,
      byWorkstream.get(`${session.conversationId}\0${session.sessionId}`) ?? [],
      availableProviders,
      queuedCounts.get(session.conversationId) ?? 0, historyRevisions[index],
    ));
  }

  /** Read the same request evidence as admission replay, without repairing,
   * retiring, or replaying a request. A Run is not an objective disposition. */
  requestEvidence(session: OutwardAcpSessionRecord, requestId: string): Record<string, unknown> {
    const { db } = this.options;
    return db.raw.transaction(() => {
      const key = requestKey(session, requestId);
      const evidence = db.queuedRequestEvidence(OUTWARD_ACP_SURFACE, session.conversationId, key,
        queueReceiptKey(key), queueRunLinkKey(key));
      if (!evidence) return { requestId, status: "unavailable", objectiveDisposition: "unknown" };
      // Reuse the exact accepted-request binding (also checked by replay).
      // Source history may have been pruned; expose only its opaque ID.
      const replyTargetId = db.getSetting(queueReplyTargetKey(key));
      const replyEvidence = replyTargetId && parseReplyTarget(replyTargetId) ? { replyTargetId } : {};
      const receipt: Record<string, unknown> = evidence.kind === "receipt"
        ? this.storedQueueReceipt(evidence.value, requestId)._meta?.["agent-bridge"] as Record<string, unknown>
        : evidence.kind === "run" ? evidence : { status: "queued", queueId: evidence.id, position: evidence.position };
      // A steering receipt names the receiving Run, not a newly admitted
      // objective. An uncertain acknowledgement cannot establish lineage.
      if (receipt.status === "steered" || receipt.status === "uncertain") {
        return { requestId, ...replyEvidence, status: receipt.status, runId: receipt.runId ?? null,
          runRelation: receipt.status === "steered" ? "steered_target" : "unknown",
          objectiveDisposition: "unknown", runs: [], continuations: [],
          reason: typeof receipt.reason === "string" ? sanitizeProviderFailureText(receipt.reason) : null };
      }
      const runIds = new Set<string>();
      if (typeof receipt.runId === "string") runIds.add(receipt.runId);
      const candidates = listRunContinuations(db, OUTWARD_ACP_SURFACE).filter(item =>
        item.chatKey === session.conversationId &&
        (item.outward?.sessionId === session.sessionId || item.outwardSessionId === session.sessionId));
      const linked = new Set<RunContinuation>();
      // Capacity recovery may replace the receipt's Run link. Follow the
      // persisted receipt and origin/successor links, never the latest Run.
      for (let changed = true; changed;) {
        changed = false;
        for (const item of candidates) {
          if (linked.has(item)) continue;
          if (item.outward?.receiptKey !== key && item.id !== receipt.continuationId &&
            !runIds.has(item.originRunId) && !(item.successorRunId && runIds.has(item.successorRunId))) continue;
          linked.add(item);
          runIds.add(item.originRunId);
          if (item.successorRunId) runIds.add(item.successorRunId);
          changed = true;
        }
      }
      const runs = [...runIds].slice(0, 50).flatMap(runId => {
        const run = db.getRun(runId);
        if (!run || run.surface_identity !== OUTWARD_ACP_SURFACE || run.chat_id !== session.conversationId) return [];
        const failures = db.raw.prepare(`SELECT payload_json AS payload FROM bridge_events
            WHERE run_id = ? AND type = 'run.diagnostic' ORDER BY seq LIMIT 21`).all(runId) as Array<{ payload: string }>;
          return [{ runId, provider: run.bot, status: run.status, outcome: run.outcome_status ?? null,
            providerFailures: failures.slice(0, 20).map(({ payload }) => {
              const event = JSON.parse(payload) as Record<string, unknown>;
              return { provider: event.provider, attempt: event.attempt, classification: event.classification,
                successorStarted: event.successorStarted, promptSubmitted: event.promptSubmitted ?? null };
            }), providerFailuresTruncated: failures.length > 20,
          outcomeDetail: typeof run.outcome_detail === "string" ? run.outcome_detail.slice(0, 2000) : null,
          error: run.error ? toUserMessage(new Error(run.error)) : null,
          resultPreview: typeof run.final_text_preview === "string" ? run.final_text_preview.slice(0, 2000) : null }];
      });
      const continuations = [...linked].slice(0, 50).map(item => ({
        id: item.id, originRunId: item.originRunId, successorRunId: item.successorRunId ?? null,
        state: item.state, capacityWait: item.capacityWait === true, dueAt: item.dueAt, expiresAt: item.expiresAt,
        requiresInspection: item.requiresInspection ?? null, reconciliationUsed: item.reconciliationUsed ?? null,
      }));
      const truncated = runIds.size > 50 || linked.size > 50;
      const allSettled = [...linked].every(item => item.state === "completed");
      const origins = new Set(continuations.map(item => item.originRunId));
      const leaves = runs.filter(run => !origins.has(run.runId));
      const final = !truncated && allSettled && leaves.length === 1 && runs.length === runIds.size ? leaves[0] : null;
      const objectiveDisposition = receipt.status === "done" &&
        final?.status === "done" && (final.outcome === "complete" || final.outcome === "blocked")
        ? final.outcome : "unknown";
      return { requestId, ...replyEvidence, status: receipt.status ?? receipt.outcome ?? "unavailable",
        runId: receipt.runId ?? null, queueId: receipt.queueId ?? null, position: receipt.position ?? null,
        reason: typeof receipt.reason === "string" ? sanitizeProviderFailureText(receipt.reason) : null,
        objectiveDisposition, runs, continuations, truncated };
    }).deferred();
  }

  /** Bounded retained provider telemetry, not an account or billing estimate. */
  usage(session: OutwardAcpSessionRecord): Record<string, unknown> {
    const retained = this.options.db.recentRunTelemetry(this.identity(session), 101);
    const fields = ["inputTokens", "cachedInputTokens", "cacheCreationInputTokens", "outputTokens", "reasoningTokens", "costUsd"] as const;
    const runs = retained.slice(0, 100).map(row => {
      const telemetry = row.telemetry;
      return { runId: row.runId, provider: row.provider, status: row.status,
        ...Object.fromEntries(fields.map(field => {
          const value = telemetry?.[field];
          return [field, typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null];
        })) };
    });
    const aggregate = Object.fromEntries(fields.map(field => {
      const reported = runs.flatMap(run => {
        const value = (run as Record<string, unknown>)[field];
        return typeof value === "number" ? [value] : [];
      });
      return [field, { reportedTotal: reported.length ? reported.reduce((sum, value) => sum + value, 0) : null, reportedRuns: reported.length }];
    }));
    return { runs, aggregate, truncated: retained.length > 100, costBasis: "provider_reported_cost_not_confirmed_charge", billingBasis: "unknown" };
  }

  private availableProviderSnapshot(): (provider: BotKind) => boolean {
    const availableProviders = this.options.getAvailableProviders?.() ?? null;
    return (provider) => availableProviders
      ? availableProviders.has(provider)
      : this.options.isProviderAvailable?.(provider) ?? true;
  }

  providerAvailability(providerIsAvailable = this.availableProviderSnapshot()): OutwardWorkstreamStatus["providers"] {
    return this.options.providerChain.map((id) => ({ id, available: providerIsAvailable(id) }));
  }

  private statusWithContinuations(
    session: OutwardAcpSessionRecord,
    continuations: readonly RunContinuation[],
    providerIsAvailable: (provider: BotKind) => boolean,
    queued: number,
    historyRevision: string,
  ): OutwardWorkstreamStatus {
    const { db, providerChain } = this.options;
    const { state, run } = workstreamRunState(db, session, continuations);
    const identity = this.identity(session);
    const { storedProvider, selectedProvider, context } = db.raw.transaction(() => {
      const storedProvider = getStoredCliPreference(db, identity);
      const selectedProvider = this.selectedProvider(session);
      let nativeSession: string | null = null;
      try {
        nativeSession = lookupProviderSession(db, identity, selectedProvider);
      } catch {
        // An unavailable selected runtime cannot identify its binding.
      }
      return {
        storedProvider,
        selectedProvider,
        context: nativeSession ? db.latestRunContext(identity, selectedProvider, nativeSession) : null,
      };
    })();
    return {
      state,
      historyRevision,
      context,
      queued,
      selectedProvider,
      hasProviderPreference: storedProvider !== null,
      nextProvider: storedProvider === selectedProvider ? selectedProvider
        : [selectedProvider, ...providerChain.filter((provider) => provider !== selectedProvider && provider !== "opencode")]
          .find(providerIsAvailable) ?? null,
      providers: this.providerAvailability(providerIsAvailable),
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

  selectProvider(session: OutwardAcpSessionRecord, provider: string): OutwardWorkstreamStatus {
    try {
      selectOutwardWorkstreamProvider(this.options.db, this.options.providerChain, session, provider);
    } catch (error) {
      rethrowWorkstreamRolloutRefusal(error);
    }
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

  /** Commands share the existing Workstream mutation fence. */
  withIdleLane<T>(session: OutwardAcpSessionRecord, operation: () => T): T {
    return withIdleOutwardWorkstreamLane(this.options.db, session, operation);
  }

  updateWorkstream(sessions: Pick<OutwardAcpSessionRepository, "get" | "update">, session: OutwardAcpSessionRecord,
    change: { title?: string; archived?: boolean }): OutwardAcpSessionRecord | null {
    const updated = updateOutwardWorkstream(sessions, this.options.db, session, change);
    if (change.archived === true) cleanupArchivedWorkstream(sessions, this.options.db, session.sessionId);
    return updated;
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
    const discarded = BridgeEngine.discardStoppedWork(db, OUTWARD_ACP_SURFACE,
      session.conversationId, "cancelled_by_owner", session.sessionId, beforeDiscard, afterDiscard);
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
    const laneSettled = run === "confirmed" && await waitForLaneSettlement(
      db, OUTWARD_ACP_SURFACE, session.conversationId, this.options.remoteStopWaitMs ?? REMOTE_STOP_WAIT_MS,
    );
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

  async cancelActive(session: OutwardAcpSessionRecord, expectedRunId?: string): Promise<OutwardStopResult> {
    return this.cancelRun(session, "user", expectedRunId);
  }

  /** Release the durable Stop fence only on Core settlement proof. */
  private clearSettledStopFence(session: OutwardAcpSessionRecord): boolean {
    const { db } = this.options;
    return clearSettledStopFence(db, OUTWARD_ACP_SURFACE, session.conversationId,
      () => hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE, session.conversationId));
  }

  /** Recovery owner calls this after fenced Run/lock reconciliation. */
  reconcileStopFences(): void {
    const { db } = this.options;
    reconcileStopFences(db, OUTWARD_ACP_SURFACE, (chatKey) => hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE, chatKey));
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
  private async cancelRun(session: OutwardAcpSessionRecord, reason: "user" | "shutdown" = "user", expectedRunId?: string): Promise<OutwardStopResult> {
    const { db } = this.options;
    const record = this.active.get(session.conversationId);
    const confirmed = record && (!expectedRunId || record.runId === expectedRunId)
      ? await executionLaneCoordinator(db, OUTWARD_ACP_SURFACE).cancelAdmittedRun(
          executionLane(session.conversationId), db.getSetting(stopFenceKey(session.conversationId)) ? "stop" : "interrupt",
          record, reason, this.options.remoteStopWaitMs ?? 2 * 6_000,
        )
      : await requestRemoteCancellation(db, OUTWARD_ACP_SURFACE, session.conversationId, this.options.remoteStopWaitMs ?? REMOTE_STOP_WAIT_MS, expectedRunId);
    return confirmed ? "confirmed" : "pending";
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
    } catch (error) {
      if (error instanceof RolloutAdmissionError && !input.ordinaryResume && !input.capacityResume) {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "Workspace rollout is in progress", { reason: "workspace_rollout_in_progress" });
      }
      throw error;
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
      const replay = this.replayRequest(input.session, input.requestId, input.replyTarget ?? null);
      if (replay) return replay;
    }
    if (input.replyTarget && !input.replyTo) {
      const replyTo = db.resolveOutwardReply(conversationId, input.replyTarget);
      if (!replyTo) throw acp.RequestError.invalidParams({ field: "_meta.agent-bridge/reply-target" }, "reply reference unavailable");
      input = { ...input, replyTo, prompt: withReplyReference(input.prompt, replyTo) };
    }
    if (db.getSetting(stopFenceKey(conversationId))) {
      // A Stop caller may have disconnected while cancellation was pending.
      // Retry the existing proof-based recovery before keeping the lane fenced.
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      this.reconcileStopFences();
    }
    const requestToken = optedIn && input.requestId ? randomUUID() : null;
    const reservationKey = input.requestId ? queueReservationKey(requestKey(input.session, input.requestId)) : null;
    const capacityResume = input.capacityResume && { ...input.capacityResume, sessionId: input.session.sessionId };
    const locallyOwned = () => this.active.has(conversationId);
    const acquire = () => db.runInTransaction(() => {
      const policy = messageAdmissionPolicy(db, OUTWARD_ACP_SURFACE, conversationId, "queue", true, capacityResume);
      const lane = policy.blocked || locallyOwned() ? null : requestToken && input.requestId && reservationKey
        ? db.acquireLaneForIdempotentRequest(
          OUTWARD_ACP_SURFACE, conversationId, requestKey(input.session, input.requestId),
          reservationKey, queueReceiptKey(requestKey(input.session, input.requestId)),
          queueRunLinkKey(requestKey(input.session, input.requestId)), requestToken,
        )
        : db.acquireMessageLane(OUTWARD_ACP_SURFACE, conversationId, policy.capacitySuccessor);
      return { lane, blocked: policy.blocked };
    });
    try {
      if (!locallyOwned() && !requestToken) db.recoverLane(OUTWARD_ACP_SURFACE, conversationId);
      let attempt = acquire();
      if (!attempt.lane && !attempt.blocked && !locallyOwned() && !this.hasRunningRun(conversationId) &&
          !(reservationKey && db.getSetting(reservationKey))) {
        db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
        attempt = acquire();
      }
      const { lane, blocked } = attempt;
      if (blocked === "stop") {
        // Stop cancelled earlier work, not fresh opted-in user instructions.
        if (optedIn && !input.ordinaryResume) return this.queueBehindActive(input);
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Stop is still pending", { sessionId: input.session.sessionId });
      }
      if (blocked === "capacity") {
        if (input.ordinaryResume && requeueClaimedOrdinaryWake(db, input.ordinaryResume.id,
            input.ordinaryResume.claimToken, Date.now(), HOST_CAPACITY_RETRY_SECONDS)) throw new OutwardCapacityRetry();
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Workstream is awaiting provider capacity");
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
  private replayRequest(
    session: OutwardAcpSessionRecord, requestId: string | undefined, replyTarget: string | null,
    key = requestKey(session, requestId ?? ""), mode = this.busyMode(session),
    acceptedQueueId?: number,
    admitted?: NonNullable<ReturnType<BridgeDb["queuedRequestEvidence"]>>,
  ): acp.PromptResponse | null {
    const { db } = this.options;
    return db.runInTransaction(() => {
      // Re-read after any asynchronous contender cleanup. Its captured
      // admission remains evidence if the row/receipt has since been retired.
      const evidence = db.queuedRequestEvidence(OUTWARD_ACP_SURFACE, session.conversationId, key,
        queueReceiptKey(key), queueRunLinkKey(key)) ?? admitted;
      if ((evidence || acceptedQueueId !== undefined) && db.getSetting(queueReplyTargetKey(key)) !== replyTarget) {
        throw acp.RequestError.invalidParams({ field: "_meta.agent-bridge/reply-target" }, "request ID already accepted with a different reply target");
      }
      const accepted = acceptedQueueId === undefined ? undefined : { queueId: acceptedQueueId, mode };
      if (evidence?.kind === "receipt") return this.storedQueueReceipt(evidence.value, requestId, accepted);
      if (evidence?.kind === "run") {
        const { kind: _kind, ...receipt } = evidence;
        if (receipt.status === "running") return this.queueReceipt("running", { ...accepted, requestId, runId: receipt.runId });
        this.writeQueueReceipt(key, receipt);
        clearSetting(db, queueRunLinkKey(key));
        return this.storedQueueReceipt(db.getSetting(queueReceiptKey(key))!, requestId, accepted);
      }
      const queueId = evidence?.kind === "existing" ? evidence.id : acceptedQueueId;
      return queueId === undefined ? null : this.queueReceipt("queued", {
        requestId, queueId, mode, position: evidence?.kind === "existing" ? evidence.position : 0,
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
    let taskExecution: ReturnType<typeof collaborationTaskExecution> | undefined;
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
      if (provider === "opencode" && !this.options.providerChain.includes(provider)) {
        throw new Error("OpenCode provider not configured; reconnect or explicitly select another provider");
      }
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
    let ownerRetired = false;
    let capacityOpportunity: CapacityRetryOpportunity | undefined;
    let capacityRequiresInspection = false;
    const reconciliation = { used: input.capacityResume?.reconciliationUsed === true
      || input.ordinaryResume?.reconciliationUsed === true, requiresInspection: false };
    let encounteredAuthRequired = false;
    let recoveryChainExhausted = false;
    let exhaustedReason: string | null = null;
    const observedProviderFailures: OutwardProviderFailure[] = [];
    const lastProviderFailure: { error?: Error; evidence?: OutwardProviderFailure } = {};
    let clearLivePreview: (() => void) | null = null;
    const coordinator = executionLaneCoordinator(db, OUTWARD_ACP_SURFACE);
    const laneKey = executionLane(input.session.conversationId);
    // One exact-owner retirement, after durable terminal settlement. It can
    // run before slow transport delivery; the finally path must not repeat it.
    const retireOwner = async (phase: "before-delivery" | "finally") => {
      if (ownerRetired) return;
      if (signalAbort) input.signal.removeEventListener("abort", signalAbort);
      signalAbort = null;
      if (stopPoll) clearInterval(stopPoll);
      stopPoll = null;
      try { clearSetting(db, remoteStopKey(runId)); } catch { /* expiry sweep removes it */ }
      if (active) {
        await db.settleLaneRun(lane, runId);
        await coordinator.settleAdmittedCancellation(laneKey, active);
      }
      coordinator.clearAugmentedTask(laneKey, runId);
      if (active && this.active.get(input.session.conversationId) === active) this.active.delete(input.session.conversationId);
      if (!queued) {
        try { db.unlock(lane); }
        catch (error) {
          // Preserve the normal-path failure and its existing finally retry.
          // Only the final attempt leaves recovery to the durable lane owner.
          if (phase === "before-delivery") throw error;
        }
      }
      ownerRetired = true;
      active?.finishDone();
      // A claimed queue Run returns to its existing Core drainer instead.
      if (!queued && !this.closing && !coordinator.hasCancellation(laneKey)) this.scheduleDrain(input.session);
    };
    const correlationKeys = [...new Set([idempotencyKey, capacityReceiptKey,
      input.ordinaryResume ? `${RUN_CONTINUATION_PREFIX}${input.ordinaryResume.id}` : undefined].filter((key): key is string => Boolean(key)))];
    const collaborationAuthorised = (completedRunId?: string) => !collaborationKey ||
      authorisedOutwardCollaboration(db, collaborationKey, input.session, queued && !input.ordinaryResume ? input.prompt : undefined, completedRunId);
    const stopped = () => db.getRun(runId)?.status === "running" && !collaborationAuthorised()
      ? "collaboration authority revoked"
      : active?.cancelReason ? active.cancelReason
      : db.getSetting(stopFenceKey(input.session.conversationId)) ? "user" : null;
    let retainedArtifactEvidence: ReturnType<typeof stagedDeskRunArtifacts> = [];
    const settle = (
      terminal: Parameters<typeof EventStore.settleAcceptedRun>[1]["terminal"],
      project: NonNullable<Parameters<typeof EventStore.settleAcceptedRun>[1]["project"]>,
      projectDeferred?: (wait: RunContinuation | null) => void,
    ) => EventStore.settleAcceptedRun(db, {
      lane, runId, pendingIds: queued ? [queued.id] : [],
      correlationKeys,
      claimToken: input.ordinaryResume?.claimToken, terminal, stopped,
      project, projectDeferred, interrupted: () => this.closing,
      retainedArtifacts: retainedArtifactEvidence,
      // A capacity wait keeps its original deferred receipt; a direct wake has none.
      projectReceipt: (key, disposition) => { if (key === idempotencyKey) this.projectQueueDisposition(key, disposition); },
    });
    try {
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: input.session.conversationId };
      // Validate actual lane ownership inside the same transaction as Run
      // creation; a losing client must not insert an unfenced second Run.
      const admittedStore = db.runWithLockFence(lane, () => recordWorkstreamStateChange(db, input.session, () => {
        if (this.closing) throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP server is closing");
        // A Stop that discarded this claimed row won: no Run may be created for it.
        if (queued && !db.ownsPendingClaim(lane, queued.id)) throw new QueuedMessageStopped();
        const policy = messageAdmissionPolicy(db, OUTWARD_ACP_SURFACE, input.session.conversationId, "queue", true,
          input.capacityResume && { ...input.capacityResume, sessionId: input.session.sessionId });
        if (policy.blocked === "stop") {
          if (queued) throw new QueuedMessageStopped();
          throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Stop is still pending", { sessionId: input.session.sessionId });
        }
        // Another process may have committed a capacity wait after the early
        // busy check but before this lane acquisition. Re-read it under the
        // lane fence so an ordinary continuation cannot overtake its owner.
        if (input.ordinaryResume && policy.blocked === "capacity") {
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
        if (policy.blocked === "capacity") {
          if (queued) return null;
          throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP Workstream is awaiting provider capacity");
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
          reconciliation.used ||= claimed.reconciliationUsed === true;
          reconciliation.requiresInspection ||= continuationRequiresInspection(claimed);
        }
        // Run persistence belongs to the existing shared EventStore. Keep
        // ACP receipt/claim correlation in this same fenced transaction.
        if (collaborationKey && (!this.options.providerChain.includes(provider) || (taskExecution?.resumeProvider && taskExecution.sessionChatKey && !lookupProviderSession(db, { ...identity, chatKey: taskExecution.sessionChatKey }, provider)) || !collaborationAuthorised())) {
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
        if (!input.ordinaryResume && !input.capacityResume && !collaborationKey) {
          autoRotateOutwardProviderSession(db, input.session, provider);
        }
        admittedStore.admitRun(runId, input.session.conversationId, provider, { handle: lane, ids: queued ? [queued.id] : [] });
        if (routineKey && !linkScheduledOccurrenceRun(db, routineKey, runId)) {
          throw new Error("scheduled ACP routine occurrence correlation unavailable");
        }
        // Persist the Run -> queued row link with the Run, so a crash after this
        // point can never replay a prompt whose execution may have started.
        if (idempotencyKey) {
          db.setSetting(queueRunLinkKey(idempotencyKey), runId);
          if (!queued && !input.capacityResume && !input.ordinaryResume) bindOutwardReplyRequest(db, idempotencyKey, input.replyTo);
          if (reservationToken) clearSetting(db, queueReservationKey(idempotencyKey));
        }
        if (input.ordinaryResume) {
          if (!linkRunContinuationRun(db, input.ordinaryResume.id, runId, input.ordinaryResume.claimToken, provider, lane)) {
            throw new Error("outward ordinary continuation claim was lost");
          }
        } else if (input.capacityResume) {
          // Persist the exact continuation claim -> successor link before any
          // provider can execute, so a crash cannot lead to blind replay.
          const wait = listRunContinuations(db, OUTWARD_ACP_SURFACE).find(item => item.id === input.capacityResume!.id && item.claimToken === input.capacityResume!.claimToken);
          if (!wait || !linkCapacityContinuationRun(db, input.capacityResume.id, input.capacityResume.claimToken, runId)) {
            throw new Error("outward ACP capacity continuation claim was lost");
          }
          reconciliation.used ||= wait.reconciliationUsed === true;
          reconciliation.requiresInspection ||= continuationRequiresInspection(wait);
        } else {
          // A resumed turn must never append the original user request again.
          const turnId = db.addConvTurn(input.session.conversationId, "user", input.prompt, provider, {
            surfaceIdentity: OUTWARD_ACP_SURFACE,
          }, queued ? queuedSubmittedAt(db, queued.id) : undefined);
          // The exact Run-to-accepted-turn link commits with Run admission.
          // Never infer it later from timestamps or replay a queued prompt.
          db.setSetting(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + runId, String(turnId));
          const queuedMetadata = queued ? readQueuedPromptMetadata(db, queued.key) : undefined;
          if (collaborationKey) recordOutwardCollaborationTurn(db, collaborationKey, turnId);
          else if (routineKey) recordOutwardPromptOrigin(db, turnId, "routine", parseScheduledOccurrenceEvidence(db.getSetting(routineKey))?.routineTitle ?? null);
          else recordOutwardPromptOrigin(db, turnId, "mcp", queuedMetadata ? queuedMetadata.mcpOrigin : input.mcpOrigin);
          // Commit display metadata with this exact accepted user turn, not a
          // later filesystem read. Resumed Runs never append the user again.
          const attachmentMetadata = queuedMetadata ? queuedMetadata.attachments : projectOutwardAttachmentMetadata(input.attachmentMetadata);
          if (attachmentMetadata) db.setSetting(OUTWARD_USER_TURN_ATTACHMENTS_PREFIX + turnId, JSON.stringify(attachmentMetadata));
          recordOutwardReply(db, turnId, queuedMetadata ? queuedMetadata.replyTo : input.replyTo);
          // Persist the real client operation ID in the same transaction as
          // the user turn. This metadata is for Desk reconciliation only and
          // never changes provider context, transcript text or execution.
          const acceptedKey = queued?.key ?? (input.requestId ? requestKey(input.session, input.requestId) : undefined);
          if (acceptedKey) recordOutwardUserOperation(db, input.session, turnId, acceptedKey);
          // The normal transcript replaces the display-only queue record atomically.
          if (queued) retireQueuedDisplay(db, queued.key);
        }
        return admittedStore;
      }));
      if (!admittedStore) throw new OutwardCapacityRetry();
      eventStore = admittedStore;

      let finishDone!: () => void;
      const done = new Promise<void>((resolve) => { finishDone = resolve; });
      active = {
        session: input.session,
        runId,
        cancelReason: isAcpRequestCancelled(input.signal) ? "shutdown" : null,
        settled: false,
        lane,
        provider,
        retainedId: queued?.retainedId ?? null,
        done,
        finishDone,
      };
      this.active.set(input.session.conversationId, active);
      coordinator.setAugmentedTask(executionLane(input.session.conversationId), {
        runId,
        prompt: augmentContext ? `${augmentContext.activePrompt}\n\n${input.prompt}` : input.prompt,
        attachments: [...(input.attachments ?? [])],
        activeRowIds: queued ? [queued.id] : [],
        authorised: () => {
          const current = this.options.lookupSession?.(input.session.sessionId);
          return collaborationAuthorised() && (!this.options.lookupSession ||
            Boolean(current && !current.archivedAt && current.conversationId === input.session.conversationId && current.cwd === input.session.cwd));
        },
      });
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
      stopPoll = watchRemoteCancellation(db, runId,
        () => this.active.get(input.session.conversationId) === owner,
        () => { void this.cancelRun(input.session).catch(() => console.warn("[acp:outward] remote stop cleanup failed")); });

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

      if (active.cancelReason) {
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
        })?.run_id === runId && collaborationAuthorised(runId)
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
      const result = await this.routerFor(input.session, provider, Boolean(input.ordinaryResume || taskExecution?.resumeProvider || taskExecution?.provider)).executeSurfaceNeutralTurn({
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
        ...((input.ordinaryResume?.providerSessionId && continuationObjective === undefined || taskExecution?.resumeProvider && taskExecution.sessionChatKey) ? { requireBoundProviderSession: true } : {}),
        // A disconnected client lost delivery, not the authority of its
        // already admitted Run. Only an explicit request cancellation or
        // the durable Stop/ownership fence suppresses recovery.
        ...(collaborationKey ? { collaborationAuthorised: () => collaborationAuthorised() } : {}),
        mayContinueRecovery: () => collaborationAuthorised() && !active?.cancelReason && !isAcpRequestCancelled(input.signal)
          && !db.getSetting(stopFenceKey(input.session.conversationId)) && db.ownsLock(lane),
        onProviderExecutionStarted: resetAttemptPresentation,
        onAnswerDelta: input.answerPreview === true ? (delta) => {
          if (!delta || active?.cancelReason || input.signal.aborted) return;
          previewEmitted = true;
          enqueueUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta } });
        } : undefined,
        onInterimCommentary: input.interimCommentary === true ? (text, messageKey) => {
          if (text === null) { resetCommentary(); return; }
          if (active?.cancelReason || input.signal.aborted || text.length === 0 || text.length > 280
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
        deferCapacity: (queued || input.deferCapacity || Boolean(input.capacityResume)) && this.supportsDeferredCapacity,
        onProviderFailure: (error, failure) => {
          lastProviderFailure.error = error;
          lastProviderFailure.evidence = failure;
          if (!observedProviderFailures.some(prior => prior.reason === failure.reason)) observedProviderFailures.push(failure);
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

      // A finished provider cannot accept a late prepared amendment. Join any
      // in-flight snapshot preparation before releasing its lane/attachments.
      coordinator.clearAugmentedTask(executionLane(input.session.conversationId), runId);
      await coordinator.clearSteerHandle(executionLane(input.session.conversationId));
      let cancelled = active.cancelReason !== null || result.stopReason === "cancelled";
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

      eventStore.queueCompleted({ ...(completed ?? eventType.runCompleted({
        runId, bot: actualProvider, chatId: input.session.sessionId, chatKey: input.session.conversationId,
        text: result.text, sessionId: result.sessionId, ...(result.telemetry ? { telemetry: result.telemetry } : {}),
      })), ...(result.requestedConfig ? { requestedConfig: result.requestedConfig } : {}), ...(result.effectiveConfig ? { effectiveConfig: result.effectiveConfig } : {}) });
      // Stop admission and settlement serialize in SQLite: Core re-reads Stop
      // evidence inside this transaction, including from another process.
      if (!cancelled) retainedArtifactEvidence = stagedDeskRunArtifacts(input.session.conversationId, runId, db);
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
      if (settled.kind === "held") return { stopReason: "cancelled" };
      if (settled.kind !== "terminal") throw new Error("outward ACP terminal Run state was not persisted");
      cancelled = settled.status === "cancelled";
      if (cancelled) {
        resetCommentary(); resetPreview();
        await discardDeskRunArtifacts(input.session.conversationId, runId, db).catch(() => {
          console.warn("[acp:outward] could not reclaim cancelled Desk artifacts");
        });
      }
      if (!cancelled && retainedArtifactEvidence.length) {
        // The existing terminal transaction has committed. Only now may this
        // completed Run displace earlier files. A failed publication remains
        // private pending evidence for readback/maintenance recovery.
        try { cleanupExpiredDeskArtifacts(db); }
        catch { console.warn("[acp:outward] Desk artifact publication deferred"); }
      }
      await retireOwner("before-delivery");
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
      if (active && !ownerRetired) {
        coordinator.clearAugmentedTask(laneKey, runId);
        await coordinator.clearSteerHandle(laneKey);
      }
      clearLivePreview?.();
      await discardDeskRunArtifacts(input.session.conversationId, runId, db).catch(() => {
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
        requiresInspection: capacityRequiresInspection,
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
      // Observation happens before recovery handoff/settlement. It is terminal
      // evidence only if this very rejection caused the error that escaped.
      const terminalProviderFailure = lastProviderFailure.error && (error === lastProviderFailure.error
        || (error instanceof Error && error.name === "RunOutcomeReconciliationError" && error.cause === lastProviderFailure.error))
        ? lastProviderFailure.evidence : undefined;
      const providerFailures = terminalProviderFailure
        ? [...observedProviderFailures.filter(failure => failure.reason !== terminalProviderFailure.reason), terminalProviderFailure]
        : observedProviderFailures;
      const nextStep = terminalProviderFailure && providerFailures.length === 2
        ? "Wait for the provider limit to reset or reconnect the provider that needs authentication, then resume the remaining work."
        : exhaustedReason === "auth_required"
        ? "Reconnect the affected provider subscription, then resume the remaining work."
        : exhaustedReason === "capacity"
          ? "Wait for provider capacity or make another authorised provider available, then resume."
          : "Check the configured providers and their connectivity, then resume the unfinished work.";
      const providerExplanation = providerFailures.map(failure => {
        const label = failure.provider === "claude" ? "Claude" : failure.provider === "antigravity" ? "Antigravity" : failure.provider;
        return failure.reason === "provider_quota"
          ? `${label} hit its usage quota${failure.resetHint ? ` (reported reset: ${failure.resetHint})` : ""}. `
          : `${failure.authDetail ?? `${label} requires authentication`}${failure.promptSubmitted ? "" : " and did not receive the prompt"}. `;
      }).join("");
      const explanation = "The agent could not finish this Run. "
        + (recoveryChainExhausted ? "Available authorised provider recovery attempts were exhausted. " : "")
        + providerExplanation
        + (terminalProviderFailure ? "" : outwardFailureMessage(error) + " ")
        + "Inspect prior tool actions, files and durable results before repeating anything. "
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
          if (disposition.kind === "held") return { stopReason: "cancelled" };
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
        const accepted = this.replayRequest(input.session, input.requestId, input.replyTarget ?? null);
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
      if (error instanceof acp.RequestError || error instanceof RolloutAdmissionError) throw error;
      // The list is present only for a typed terminal provider cause. Its
      // final entry is that cause; earlier entries are explanatory context.
      const providerFailureData = terminalProviderFailure ? { providerFailures } : {};
      // The provider chain ended on authentication: tell the client with ACP's standard, typed AUTH_REQUIRED.
      if ((exhaustedReason as string | null) === "auth_required") {
        throw acp.RequestError.authRequired({ sessionId: input.session.sessionId, runId, reason: "provider_auth_required", provider: activeProvider, ...providerFailureData });
      }
      throw new acp.RequestError(
        OUTWARD_ACP_EXECUTION_ERROR,
        `outward ACP prompt execution failed: ${outwardFailureMessage(error)}`,
        { sessionId: input.session.sessionId, runId, ...providerFailureData },
      );
    } finally {
      executionCapacity.release();
      // A failed terminal transaction cannot release an admitted Run's lane.
      // Keep its exact owner alive and retry until durable settlement succeeds.
      if (eventStore && !ownerRetired) await EventStore.settleAcceptedRunToTerminal(
        db, lane, runId,
        () => settle({ status: "failed", reason: "Run settlement could not be completed" }, (status, store) => {
            if (status === "cancelled") store.collect(cancelledEvent(runId, activeProvider, input.session, stopped() === "user" ? "user" : "shutdown"));
            else store.collect(failedEvent(runId, activeProvider, input.session, new Error("Run settlement could not be completed")));
          }),
        (attempt, error) => console.error(`[acp:outward] final Run settlement failed runId=${runId} attempt=${attempt}`, error),
      );
      await retireOwner("finally");
      // Private snapshot cleanup remains tied to the queued reader's lifetime,
      // not to the outer Run's completion signal or transport delivery.
      if (queued?.retainedId && !db.ownsPendingClaim(lane, queued.id)) {
        await releaseRetainedOutwardAcpAttachments(input.session.cwd, queued.retainedId).catch(() => undefined);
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
    const queueOnly = Boolean(input.ordinaryResume || hostCapacityWait);
    const replayMode = queueOnly ? "queue" : this.busyMode(session);
    const key = input.ordinaryResume ? `${RUN_CONTINUATION_PREFIX}${input.ordinaryResume.id}`
      : input.requestId ? requestKey(session, input.requestId) : `acp-queue:${randomUUID()}`;
    const replay = this.replayRequest(session, input.requestId, input.replyTarget ?? null, key, replayMode);
    if (replay) return replay;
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
    let decision: { admission: ReturnType<BridgeDb["admitQueuedMessageOnce"]>; policy: ReturnType<typeof messageAdmissionPolicy> };
    try {
      // Authorisation for a queued Run commits with its single queue admission;
      // an independent worker cannot drain it between enqueue and consent.
      decision = db.runInTransaction(() => {
        if (input.ordinaryResume) {
          const wake = ordinaryContinuationAdmission(db, this.identity(session), input.ordinaryResume.id, input.ordinaryResume.claimToken);
          if (!wake || wake.outwardSessionId !== session.sessionId || wake.provider !== input.ordinaryResume.provider) {
            throw new Error("outward ordinary continuation claim was cancelled or changed");
          }
        }
        const policy = messageAdmissionPolicy(db, OUTWARD_ACP_SURFACE, session.conversationId, "queue", queueOnly);
        const accepted = db.admitQueuedMessageOnce(OUTWARD_ACP_SURFACE, session.conversationId, {
          prompt: input.prompt,
          chatId: session.sessionId,
          chatType: "acp",
          attachments: attachments.length > 0 ? [`${RETAINED_ATTACHMENT_MARKER}${retainedId}`] : [],
          scheduledOccurrenceKey: key,
        }, MAX_QUEUE_DEPTH, queueReceiptKey(key), queueRunLinkKey(key), queueReservationKey(key), reservationToken ?? "",
        // Fresh user work may follow Stop's discard transaction, but a
        // continuation cannot. Provider capacity keeps its existing refusal.
        policy.blocked === "capacity" || (policy.blocked === "stop" && input.ordinaryResume) ? policy.blocked : undefined);
        if (accepted.kind === "queued") {
          if (input.ordinaryResume && !bindOrdinaryContinuationQueue(db, this.identity(session),
              input.ordinaryResume.id, input.ordinaryResume.claimToken, accepted.id)) {
            throw new Error("ordinary continuation queue authority lost");
          }
          if (input.requestId && !input.ordinaryResume) {
            bindOutwardReplyRequest(db, key, input.replyTo);
            rememberQueuedDisplay(db, session.sessionId, input.requestId, input.prompt, attachments.length, input.mcpOrigin, input.attachmentMetadata, input.replyTo);
          }
          if (input.ordinaryResume || (input.ordinaryContinuations && this.supportsOrdinaryContinuations)) {
            db.setSetting(ordinaryConsentKey(key), "1");
          }
        }
        return { admission: accepted, policy };
      });
    } catch (error) {
      await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
      throw error;
    }
    const { admission, policy: { mode, action, actionRunId } } = decision;
    if (admission.kind !== "queued") {
      await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
      if (admission.kind === "full") {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR, "outward ACP queue is full", { sessionId: session.sessionId });
      }
      if (admission.kind === "blocked") {
        throw new acp.RequestError(OUTWARD_ACP_BUSY_ERROR,
          admission.reason === "stop" ? "outward ACP Stop is still pending" : "outward ACP Workstream is awaiting provider capacity",
          { sessionId: session.sessionId });
      }
      if (admission.kind === "reserved") return this.resolveDirectReservation(input, key);
      return this.replayRequest(session, input.requestId, input.replyTarget ?? null, key, mode, undefined, admission)!;
    }
    const queueId = admission.id;
    if (action === "interrupt") await this.cancelRun(session, "user", actionRunId);
    else if (action === "augment" && actionRunId) {
      try {
        await this.trySteerQueued(session, queueId, actionRunId);
      } catch (error) {
        console.warn("[acp:outward] augment preparation failed after queue admission", error);
      }
    }
    this.scheduleDrain(session);
    return this.replayRequest(session, input.requestId, input.replyTarget ?? null, key, mode, queueId)!;
  }

  /** ACP owns wire receipts and private snapshots, not steering policy. */
  private async trySteerQueued(session: OutwardAcpSessionRecord, queueId: number, expectedRunId: string): Promise<void> {
    const { db } = this.options;
    const record = this.active.get(session.conversationId);
    if (!record || record.runId !== expectedRunId) return;
    const stopRequested = () => record.cancelReason !== null || Boolean(db.getSetting(stopFenceKey(session.conversationId))) ||
      Boolean(db.getSetting(remoteStopKey(expectedRunId)));
    await augmentQueuedMessages(db, record.lane, expectedRunId, {
      queueId,
      mayBegin: () => this.active.get(session.conversationId) === record && record.cancelReason === null,
      accepts: row => String(row.chatId) === session.sessionId && Boolean(row.scheduledOccurrenceKey && !db.getSetting(queueReceiptKey(row.scheduledOccurrenceKey))),
      project: (rows, verdict, owned) => {
        const row = rows[0];
        const key = row.scheduledOccurrenceKey!;
        // Confirmed consumption is history evidence, even when Stop already
        // owns the receipt. Never overwrite that authoritative disposition.
        if (verdict === "injected") {
          const turnIds = db.recordInjectedTurns(record.lane, rows, record.provider, { surfaceIdentity: OUTWARD_ACP_SURFACE });
          rows.forEach((injected, index) => {
            const acceptedKey = injected.scheduledOccurrenceKey;
            if (acceptedKey) {
              const turnId = turnIds[index]!;
              const metadata = readQueuedPromptMetadata(db, acceptedKey);
              recordOutwardPromptOrigin(db, turnId, "mcp", metadata.mcpOrigin);
              recordOutwardReply(db, turnId, metadata.replyTo);
              recordOutwardUserOperation(db, session, turnId, acceptedKey);
            }
          });
        }
        if (verdict === "not_injected" || db.getSetting(queueReceiptKey(key))) return;
        if (verdict !== "injected" || !owned || stopRequested()) {
          this.writeQueueReceipt(key, { status: "uncertain", runId: expectedRunId,
            reason: verdict === "injected" ? "steering_claim_lost" : "steering_unconfirmed", prompt: row.prompt });
          return;
        }
        retireQueuedDisplay(db, key);
        this.writeQueueReceipt(key, { status: "steered", runId: expectedRunId });
      },
      prepareAttachments: async (task, row) => {
        const marker = row.attachments.find(item => item.startsWith(RETAINED_ATTACHMENT_MARKER));
        const oldId = marker ? marker.slice(RETAINED_ATTACHMENT_MARKER.length) : null;
        let queuedAttachments: string[] = [];
        if (oldId) {
          try { queuedAttachments = await readRetainedOutwardAcpAttachments(session.cwd, oldId); }
          catch { return null; }
        }
        const amended = [...task.attachments, ...queuedAttachments];
        const retainedId = amended.length ? `acp-queue-augment-${randomUUID()}` : null;
        if (retainedId) {
          try {
            await retainOutwardAcpAttachmentsForWait(session.cwd, amended, retainedId, oldId ?? undefined, task.attachments.length, record.retainedId ?? undefined);
          } catch (error) {
            await releaseRetainedOutwardAcpAttachments(session.cwd, retainedId).catch(() => undefined);
            throw error;
          }
        }
        return {
          attachments: retainedId ? [`${RETAINED_ATTACHMENT_MARKER}${retainedId}`] : [],
          cleanup: async committed => {
            const retired = committed ? oldId : retainedId;
            if (retired) await releaseRetainedOutwardAcpAttachments(session.cwd, retired).catch(() => undefined);
          },
        };
      },
      contain: async mode => {
        if (mode === "interrupt") await this.cancelRun(session, "user", expectedRunId);
        else {
          const coordinator = executionLaneCoordinator(db, OUTWARD_ACP_SURFACE);
          await coordinator.requestAdmittedCancellation(executionLane(session.conversationId), mode, record).promise;
          await record.done;
        }
      },
    });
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
      pruneOutwardReplyBindings(db);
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
      const replay = input.requestId ? this.replayRequest(input.session, input.requestId, input.replyTarget ?? null) : null;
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
    const accepted = input.requestId ? this.replayRequest(input.session, input.requestId, input.replyTarget ?? null) : null;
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

  private storedQueueReceipt(value: string, requestId?: string, accepted?: { queueId: number; mode: ReturnType<typeof resolveLaneBusyMessageMode> }): acp.PromptResponse {
    const receipt = JSON.parse(value) as Record<string, unknown>;
    // The initial acknowledgement identifies the accepted queue row; later
    // retries report the same durable steering receipt as settled.
    if (accepted && receipt.status === "steered") return this.queueReceipt("steered", { ...accepted, requestId });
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
      const policy = messageAdmissionPolicy(db, OUTWARD_ACP_SURFACE, session.conversationId, "queue", true);
      const admission = db.admitQueuedMessageOnce(OUTWARD_ACP_SURFACE, session.conversationId, {
        prompt: turn.text, chatId: sessionId, chatType: "acp", scheduledOccurrenceKey: key,
      }, MAX_QUEUE_DEPTH, queueReceiptKey(key), queueRunLinkKey(key), queueReservationKey(key), "",
      policy.blocked === "stop" ? policy.blocked : undefined);
      if (admission.kind === "queued") {
        // Snapshot the verified routine name with the occurrence, not its mutable definition or prompt text.
        db.setSetting(key, encodeScheduledOccurrenceEvidence(evidence.claimedAt, evidence.runId, evidence.status, evidence.error, routine.name));
        if (this.supportsOrdinaryContinuations) db.setSetting(ordinaryConsentKey(key), "1");
      }
      return admission.kind === "queued" || admission.kind === "existing" || (admission.kind === "run" && admission.status === "running")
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
    admitCollaborationResumptions(db, OUTWARD_ACP_SURFACE);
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

function requestKey(session: OutwardAcpSessionRecord, requestId: string): string {
  return `acp-request:${session.sessionId}:${requestId}`;
}

/** Preserve only a validated client ID from this session's accepted request. */
function recordOutwardUserOperation(db: BridgeDb, session: OutwardAcpSessionRecord, turnId: number, key: string): void {
  const prefix = requestKey(session, "");
  if (!key.startsWith(prefix)) return;
  const operationId = key.slice(prefix.length);
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) db.setSetting(OUTWARD_USER_TURN_OPERATION_PREFIX + turnId, operationId);
}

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


export { outwardCommandConfig } from "./workstreamSettings.js";

export function createProductionOutwardAcpPromptExecutor(
  db: BridgeDb,
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
  lookupSession?: (sessionId: string) => OutwardAcpSessionRecord | null,
): BridgeOutwardAcpPromptExecutor {
  const providerChain = configuredOutwardProviderChain(env);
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
            return retainDeskArtifacts(outDir, session.conversationId, turnInput.runId, Math.max(0, turnCount - 1), db);
          },
        }),
        recoverPendingQueue: (chatKey, activeContinuationId, capacityClaimToken) =>
          engine.recoverPendingQueue(chatKey, activeContinuationId, capacityClaimToken),
      };
    },
  });
  return outwardExecutor;
}
