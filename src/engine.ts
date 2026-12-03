/**
 * PURPOSE: Reusable BridgeEngine — durable admission, execution, coordination and recovery.
 * ARCHITECTURE (#1169): one Core execution policy for messaging, outward ACP,
 *   routines and continuations. Adapters translate and deliver; they must not
 *   implement independent admission, queue, capacity, fallback, cancellation
 *   or Run-settlement policies. Distinct transport authority is not a second
 *   lifecycle owner.
 * INPUTS: Engine options (kind, botConfig, allowedUserIds, hooks), BridgeDb, TelegramClient.
 * OUTPUTS: Telegram replies, CLI dispatches, session/lock state updates.
 * NEIGHBORS: src/index.ts, src/index-health.ts, src/cli.ts, src/db.ts, src/telegram.ts
 */

import { SCRATCH_SIGNPOST, readScratch, renderFreshScratch } from "./scratchpad.js";
import { MissingRunOutcomeError, RunOutcomeReconciliationError, readRunOutcome, hasAuthoritativeRunOutcome, missingOutcomeRetries, resetAbandonedRunDisposition } from "./runOutcome.js";
import { EVENT_RECEIPT_CORRELATION_PREFIX } from "./interactiveIngress.js";
import { randomUUID } from "node:crypto";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import {
  buildCliInvocation,
  buildExecutionOptions,
  runCli as _runCli,
  runCliAsync as _runCliAsync,
  runProviderInvocation as _runProviderInvocation,
  parseCliResult,
  getNextFallbackModel,
  abortCliProcess,
  abortExecutionAndWait,
  getActiveLaneHandle,
  beginExecutionLifecycle,
  completeExecutionLifecycle,
  toUserMessage,
  scrubOutputDir,
  CliTimeoutError,
  ProviderStallError,
} from "./cli.js";
import { MissingAcpAnswerError, supportsProvisionalAnswers } from "./providers/acpRuntime.js";
import { buildAcpFailureDiagnosticEvent, hasAcpFailureDiagnostic } from "./providers/acpFailureDiagnostic.js";
import { isAcpBackedBot, providerIdForBotName, supportsReadOnlyBtw } from "./providers/registry.js";
import { decideProviderRecovery, type ProviderFallbackReason } from "./providers/recoveryVerdict.js";
import {
  attachProviderFailureEvidence,
  readProviderFailureEvidence,
} from "./providers/failureEvidence.js";
import { lookupProviderSession, persistProviderSession } from "./providers/sessionRuntime.js";
import { captureParsedProviderOutput, registerProviderOutput, combineSequentialTurnTelemetry } from "./runTelemetry.js";
import type { ProviderInvocation } from "./providers/types.js";
import { surfaceCapabilities, type MessagingPlatform } from "./platform.js";
import { adaptTelegramMessage, adaptTelegramUpdate, InteractiveTurnBuffer, type InteractiveTurnInput } from "./interactiveIngress.js";
import { hasAudioAttachment, prepareVoiceBatchForDispatch } from "./voiceIngress.js";
import { deleteQueuedAttachments, downloadSurfaceAttachment } from "./fileDownload.js";
import { cleanOutputDir, prepareOutputDir, uploadOutputFiles } from "./fileOutput.js";
import { createPollErrorState, planPollError, notePollSuccess } from "./polling.js";
import { sendSurfaceMessage, sendMessageWithProgress, PreviewCleanupError } from "./messageDelivery.js";
import { applyModelSelection, buildModelKeyboard, buildModelsText, getCliWorkingDir } from "./bridge.js";
import { handleCommand, normalizeCommand, buildTelegramCommands, isAntigravityNarrationVisible } from "./commands.js";
import { buildBusyMessageModeKeyboard, isBusyMessageModeSelection, resolveLaneBusyMessageMode, setLaneBusyMessageMode, type BusyMessageMode } from "./busyMessageMode.js";
import { applyEffortSelection, buildEffortKeyboard, buildEffortText, resolveDefaultEffort, resolveEffort, storeEffortPreference, type EffortLevel } from "./effort.js";
import { resolveAcpTelegramConfigCallback } from "./acp/telegramConfigCallback.js";
import { getCodexUsageText } from "./codexUsage.js";
import { clearHandoffRequired, isProviderFallbackHandoffRequired } from "./handoffState.js";
import { createSurfaceNeutralProviderRouter } from "./surfaceNeutralProviderRouter.js";
import { deriveConversationOwnerKey } from "./conversationOwnerKey.js";
import { contextSourcesSignpost, prependWorkspaceContext } from "./workspaceContext.js";
import { OutwardAcpSessionRepository } from "./repositories/outwardAcpSessionRepository.js";
import { conversationDirectoryPath, conversationDirectorySettingKey, ensureConversationDirectory } from "./conversationDirectory.js";
import type { BridgeEvent } from "./events/types.js";
import { type as eventType } from "./events/types.js";
import { EventStore } from "./events/store.js";
import type { BridgeConfig, BotKind, RouteableBotKind, TelegramUpdate, TelegramMessage, TelegramCallbackQuery, CliResult, CliOptions } from "./types.js";
import type { RunningRun } from "./repositories/runRepository.js";
import { BTW_PENDING_OCCURRENCE_KEY, ExecutionLockLostError, type BridgeDb, type DiscardedPendingMessage, type ExecutionLaneHandle } from "./db.js";
import type { ExecutionCapacityClaim } from "./repositories/executionCapacityRepository.js";
import { ProviderExecutionCapacityError, acquireRunExecutionCapacity, withExecutionCapacity } from "./executionCapacity.js";
import { DEFAULT_CONTEXT_MAX_CHARS } from "./db.js";
import { linkScheduledOccurrenceRun, markScheduledOccurrenceFailed, SCHEDULED_OCCURRENCE_PREFIX } from "./scheduledRunCorrelation.js";
import { resolveTimeoutsForKind } from "./timeouts.js";
import { SCRATCHPAD_GUIDANCE, prependHandoffModel, prependProviderFallbackContinuation } from "./promptWrapping.js";
import {
  executionLaneCoordinator,
  type ExecutionLaneCoordinator,
  type LaneCancellation,
  type PreProviderIngressScope,
  type AugmentedTask,
  type LaneDrainer,
  type FinalDeliveryPhase,
} from "./executionLaneCoordinator.js";
import { scheduleDurableQueueRecovery } from "./durableQueueRecovery.js";
import { cancelPendingRunContinuation, cancelPendingRunContinuationsForChat, clearContinuationLimitNotice, peekContinuationLimitNotice, RUN_CONTINUATION_PREFIX, linkRunContinuationRun, linkCapacityContinuationRun, listRunContinuations, settleRunContinuation, hasPendingCapacityWait, requeueContinuationAfterCapacity, ordinarySuccessorDisposition, ordinaryContinuationAdmission, bindOrdinaryContinuationQueue, claimCapacityWaitNotice } from "./runContinuation.js";
import { capacityRetryAfterSeconds, capacityWaitNotice, combineCapacityRetryOpportunities, type CapacityRetryOpportunity } from "./providers/capacityRetryTiming.js";

export interface HookContext {
  chatId: number | string;
  chatKey: string;
  threadId?: number | string;
  userId?: number | string;
}

export interface HookCommandResult {
  text: string;
  reply_markup?: any;
}

export interface BridgeEngineHooks {
  onCommand?: (cmd: string, ctx: HookContext) => Promise<HookCommandResult | null>;
  onBeforeExecute?: (prompt: string, ctx: HookContext) => Promise<string>;
  onCapacityExhausted?: (chatKey: string) => void | Promise<void>;
  onAuthRequired?: (chatKey: string) => void | Promise<void>;
  onProviderFallbackRequested?: (chatKey: string, reason: ProviderFallbackReason, context?: { runId: string; provider?: string; chatId: number | string; chatType: string; threadId?: number | string; retryAfterSeconds?: number; hasUnknownCapacityTiming?: true }) => void | Promise<void>;
  onAfterExecute?: (prompt: string, resultText: string, ctx: HookContext) => void | Promise<void>;
  /** A direct Run whose owner died was settled as interrupted; never replayed. */
  onRunInterrupted?: (run: InterruptedRun) => void | Promise<void>;
  onQueuedMessage?: (message: PendingMessage) => Promise<QueuedMessageOutcome>;
}

export interface PendingMessage {
  id: number; chatKey: string; prompt: string; chatId: number | string; threadId: number | string | null; chatType: string; userId: number | string | null; attachments: string[]; scheduledOccurrenceKey: string | null;
  scheduledOccurrenceKeys?: string[];
  pendingIds?: number[];
  laneHandle?: ExecutionLaneHandle;
  laneLifecycleManaged?: boolean;
  capacityContinuation?: { id: string; claimToken: string };
}

export type InterruptedRun = Pick<RunningRun, "run_id" | "chat_id">;

/** `deferred` retains the claimed admission for an existing durable continuation. */
export type ExecutionOutcome = "committed" | "queued" | "deferred" | "failed" | "fenced";
export type QueuedMessageOutcome = ExecutionOutcome | "settled";
export type { ProviderFallbackReason } from "./providers/recoveryVerdict.js";

type StagedCliResult = CliResult & {
  nativeSessionMode?: "fresh" | "resume";
};

type InvocationContextMode = "fresh" | "resume" | "fresh_without_history";


class LostExecutionLeaseError extends Error {
  constructor() { super("execution lane ownership lost"); }
}

export class PostExecutionHookError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PostExecutionHookError";
  }
}

export interface BridgeEngineOptions {
  kind: string;
  surfaceIdentity: string;
  executionKind?: RouteableBotKind;
  botConfig: { command: string; modelPreference: string[]; token?: string };
  allowedUserIds: ReadonlySet<string>;
  executionMode: "safe" | "trusted";
  busyMessageMode?: "augment" | "interrupt" | "queue";
  pollIntervalMs: number;
  soulContext?: string | null;
  workingDir?: string;
  /** Interactive surfaces allocate one stable working directory per conversation. */
  isolatedConversationDirectories?: boolean;
  /** Original checkout, provided to agents working in an isolated directory. */
  sourceWorkspaceDir?: string;
  workspaceContext?: string | null;
  fullConfig?: BridgeConfig;
  hooks?: BridgeEngineHooks;
  /** Persisted ACP Workstream with an independently supervised routine owner. Not an owner-wide search identity. */
  outwardRoutineWorkstreamId?: string;
  /** Disable ordinary continuation requests when this surface has no authorised unattended owner. */
  allowRunContinuations?: boolean;
  /** Positive only when all participating surfaces share executionCapacityDb. */
  maxConcurrentExecutions?: number;
  executionCapacityDb?: BridgeDb;
}

export interface ExecFns {
  runCli: typeof _runCli;
  runCliAsync: typeof _runCliAsync;
  runProviderInvocation: typeof _runProviderInvocation;
}

/** Configured provider candidates and transport notification callbacks for
 * an interactive task. The router, not the adapter, selects recovery. */
export interface InteractiveProviderRouting {
  providers: readonly RouteableBotKind[];
  available: (provider: RouteableBotKind) => boolean;
  engineForProvider: (provider: RouteableBotKind) => Pick<BridgeEngine, "executePromptAsync">;
  deferCapacity: boolean;
  notify: (message: string) => Promise<void> | void;
  onFallback: (reason: ProviderFallbackReason, from: RouteableBotKind, to: RouteableBotKind) => Promise<void> | void;
  fetchCodexCapacityResetAt?: () => Promise<string | null>;
}

export interface SurfaceNeutralTurnInput {
  prompt: string;
  attachments?: string[];
  sessionId: string | null;
  chatId: number | string;
  chatKey: string;
  laneHandle: ExecutionLaneHandle;
  runId: string;
  eventContext: NonNullable<CliOptions["eventContext"]>;
  collect: (event: BridgeEvent) => void;
  onProviderExecutionStarted?: () => void;
  /** Only provider-qualified, redacted provisional answer text; not raw progress. */
  onAnswerDelta?: (text: string) => void;
  /** Only provider-qualified, redacted interim commentary; not raw progress. */
  onInterimCommentary?: (text: string | null, messageKey?: string) => void;
  /** Outward ACP owns generated files; never send them through a messaging client. */
  onOutputArtifacts?: (outDir: string) => Promise<{ retained: number; discarded: number }>;
  /** Internal Core admission claim, never client input; reused by every attempt of this Run. */
  executionCapacityClaim?: ExecutionCapacityClaim;
  /** Per-Run provider recovery evidence for durable capacity decisions. */
  onProviderCapacity?: (opportunity: CapacityRetryOpportunity, provider: RouteableBotKind) => void | Promise<void>;
  onProviderRecoveryDecision?: (reason: ProviderFallbackReason | null, exhausted: boolean, transition?: { fromProvider: RouteableBotKind; toProvider: RouteableBotKind }) => void | Promise<void>;
  /** Presentation must retire an abandoned preview before the next attempt. */
  beforeProviderRecovery?: () => Promise<void>;
  suppressTransientRetry?: boolean;
  /** One shared allowance for reconciliation of possibly executed work. */
  reconciliation?: { used: boolean };
  /** Trusted, request-authorised Desk Workstream for ordinary outcomes/continuations. */
  ordinaryWorkstreamId?: string;
  /** Stable, workspace-owned Workstream ID for optional on-demand context sources. */
  contextWorkstreamId?: string;
  /** A claimed ordinary wake must not silently abandon its bound native session. */
  requireBoundProviderSession?: boolean;
  /** Retry/handoff must create its own native session, not reuse an abandoned one. */
  freshProviderSession?: boolean;
  /** Stop/Reset and ownership are checked by the original lane owner before any retry. */
  mayContinueRecovery?: () => boolean;
}

export const MAX_QUEUE_DEPTH = 5;
const EXECUTION_CAPACITY_NOTICE = "All agents are currently busy. I've queued your request and will start automatically when capacity is available.";

const ENGINE_CONTEXT_MAX_CHARS = parseInt(process.env.BRIDGE_CONTEXT_MAX_CHARS ?? "") || DEFAULT_CONTEXT_MAX_CHARS;
const MANAGED_BOT_KINDS = new Set<string>(["codex", "antigravity", "claude", "grok", "cursor"]);
function isManagedBotKind(kind: string): kind is BotKind {
  return MANAGED_BOT_KINDS.has(kind);
}

const ROUTEABLE_KINDS = new Set<string>(["codex", "antigravity", "claude", "grok", "cursor", "custom-acp"]);
function isRouteableKind(kind: string): kind is RouteableBotKind {
  return ROUTEABLE_KINDS.has(kind);
}

function topicChatKey(chatId: number | string, chatType: string, threadId?: number | string): string {
  return threadId != null ? `${chatId}:${threadId}` : String(chatId);
}

function telegramUpdateChatKey(update: TelegramUpdate): string | null {
  const source = update.message ?? update.callback_query?.message;
  if (!source?.chat) return null;
  return topicChatKey(source.chat.id, source.chat.type ?? "private", source.message_thread_id);
}

function hookContext(chatId: number | string, chatKey: string, threadId?: number | string): HookContext {
  return { chatId, chatKey, threadId };
}

function isActiveReleaseDirectory(path: string, release = process.env.BRIDGE_CURRENT_RELEASE_DIR): boolean {
  return Boolean(release && (path === release
    || (existsSync(path) && existsSync(release) && realpathSync(path) === realpathSync(release))));
}

export class BridgeEngine {
  readonly kind: string;
  readonly client: MessagingPlatform;
  readonly mediaBuffer: InteractiveTurnBuffer;

  private readonly opts: BridgeEngineOptions;
  private readonly surfaceIdentity: string;
  private readonly db: BridgeDb;
  private readonly hooks: BridgeEngineHooks;
  private readonly exec: ExecFns;
  private queuedMessageHandler?: (message: PendingMessage) => Promise<QueuedMessageOutcome>;
  private readonly queueRecoveryTimers = new Map<string, NodeJS.Timeout>();
  private readonly laneCoordinator: ExecutionLaneCoordinator;
  private readonly seenInteractiveMessageKeys = new Set<string>();

  constructor(
    opts: BridgeEngineOptions,
    db: BridgeDb,
    client: MessagingPlatform,
    exec: Partial<ExecFns> = {},
  ) {
    if (!opts.surfaceIdentity?.trim()) throw new Error("BridgeEngine surfaceIdentity is required");
    this.opts = opts;
    if ((opts.maxConcurrentExecutions ?? 0) > 0 && !opts.executionCapacityDb) {
      throw new Error("executionCapacityDb is required when maxConcurrentExecutions is positive");
    }
    this.kind = opts.kind;
    this.surfaceIdentity = opts.surfaceIdentity;
    this.db = db;
    this.laneCoordinator = executionLaneCoordinator(db, this.surfaceIdentity);
    this.client = client;
    this.hooks = opts.hooks ?? {};
    this.queuedMessageHandler = this.hooks.onQueuedMessage;
    const runCliAsync = exec.runCliAsync ?? (exec.runCli
      ? async (command, args, cwd, options) => ({ text: await exec.runCli!(command, args, cwd, options) })
      : _runCliAsync);
    this.exec = {
      runCli: exec.runCli ?? _runCli,
      runCliAsync,
      runProviderInvocation: exec.runProviderInvocation ?? _runProviderInvocation,
    };
    this.mediaBuffer = new InteractiveTurnBuffer<ExecutionOutcome>((_groupId, turns) => {
      return this.handleInteractiveMessages(turns).catch((err) => {
        console.error(`[${this.kind}] mediaBuffer flush error`, err);
        return "failed";
      });
    }, 1500);
  }

  private _workingDir(executionKind: RouteableBotKind = this._executionKind(), chatKey?: string): string {
    if (this.opts.workingDir || !this.opts.isolatedConversationDirectories || !chatKey) {
      return this.opts.workingDir ?? getCliWorkingDir(executionKind);
    }
    const identity = { surfaceIdentity: this.surfaceIdentity, chatKey };
    const key = conversationDirectorySettingKey(identity);
    const stored = this.db.getSetting(key);
    if (stored === "legacy") return getCliWorkingDir(executionKind);
    if (!stored) {
      // Preserve established conversations in their existing checkout.
      // An initial admitted user turn has no earlier assistant reply.
      const historical = this.db.getRecentConvTurns(chatKey, 20, undefined, this.surfaceIdentity)
        .some((turn) => turn.role === "assistant");
      if (historical) {
        this.db.setSetting(key, "legacy");
        return getCliWorkingDir(executionKind);
      }
    }
    // The standalone services point BRIDGE_PROJECT_DIR at the immutable active
    // release for runtime assets. Conversation ownership must outlive that release.
    let source = getCliWorkingDir();
    const release = process.env.BRIDGE_CURRENT_RELEASE_DIR;
    if (release && isActiveReleaseDirectory(source, release)) {
      const workspace = process.env.BRIDGE_ROOT_DIR;
      if (!workspace) throw new Error("BRIDGE_ROOT_DIR is required for release-managed conversation directories");
      source = realpathSync(workspace);
      const releases = dirname(realpathSync(release));
      if (source === releases || source.startsWith(releases + sep)) {
        throw new Error("conversation workspace must be outside the release tree");
      }
    }
    const expected = conversationDirectoryPath(source, identity);
    if (stored && stored !== expected) throw new Error("conversation directory owner changed");
    const cwd = ensureConversationDirectory(source, identity);
    if (!stored) this.db.setSetting(key, cwd);
    return cwd;
  }

  async run(): Promise<void> {
    const capabilities = surfaceCapabilities(this.client);
    const getUpdates = this.client.getUpdates;
    if (!capabilities.polling || typeof getUpdates !== "function") {
      throw new Error(`[${this.kind}] polling is not supported by this messaging surface`);
    }
    if (isManagedBotKind(this.kind)) {
      await this.client.setMyCommands({
        commands: buildTelegramCommands(this.kind),
      }).catch((err) => console.warn(`[${this.kind}] setMyCommands failed`, err));
    }
    void this.recoverPendingQueues().catch((error) => {
      console.error(`[${this.kind}] startup queue recovery failed`, error);
    });

    let offset = isManagedBotKind(this.kind) ? this.db.getLastUpdateId(this.kind) + 1 : 0;
    console.log(`[${this.kind}] engine online (offset: ${offset})`);

    const pollErrState = createPollErrorState();
    const defaultErrorSleepMs = Math.max(this.opts.pollIntervalMs, 5000);

    for (;;) {
      try {
        const updates = await getUpdates.call(this.client, {
          offset,
          timeout: 30,
          allowed_updates: ["message", "callback_query"],
        });

        if (notePollSuccess(pollErrState)) {
          console.log(`[${this.kind}] polling recovered`);
        }

        for (const update of (updates.result as any) ?? []) {
          const updateId: number = update.update_id;
          offset = updateId + 1;
          if (isManagedBotKind(this.kind)) {
            this.db.setLastUpdateId(this.kind, updateId);
          }
          const chatKey = telegramUpdateChatKey(update);
          if (!chatKey) continue;
          this.handleUpdate(update, chatKey).catch((error) => {
            console.error(`[${this.kind}] update handling failed`, error);
          });
        }
      } catch (error) {
        const plan = planPollError(error, pollErrState, defaultErrorSleepMs);
        if (plan.logKind === "warn-once") {
          console.warn(`[${this.kind}] ${plan.message}`);
        } else if (plan.logKind === "error-stack") {
          console.error(`[${this.kind}] ${plan.message}`, error);
        }
        await new Promise((r) => setTimeout(r, plan.sleepMs));
      }
    }
  }

  setQueuedMessageHandler(handler: (message: PendingMessage) => Promise<ExecutionOutcome>): void {
    this.queuedMessageHandler = handler;
  }

  /** Startup recovery: abandoned lanes first, then accepted input in every lane. */
  async recoverPendingQueues(): Promise<void> {
    this._announceInterrupted(this.db.recoverSurfaceLanes(this.surfaceIdentity));
    const lanes = new Set([...this.db.getPendingLaneKeys(this.surfaceIdentity), ...this.db.heldLaneKeys(this.surfaceIdentity)]);
    await Promise.all([...lanes].map(async (chatKey) => {
      if (hasPendingCapacityWait(this.db, this.surfaceIdentity, chatKey)) return;
      const handle = this.db.pendingMsgCount(this.surfaceIdentity, chatKey) > 0 ? this._acquireLane(chatKey) : null;
      if (handle) {
        await this._drainQueueAndUnlock(handle, undefined, 0, false, this.opts.busyMessageMode === "augment");
        return;
      }
      this._scheduleDurableQueueRecovery(chatKey);
    }));
  }

  async recoverPendingQueue(chatKey: string, activeContinuationId?: string, capacityClaimToken?: string): Promise<boolean> {
    if (!this.db.raw.open) return false;
    if (this.db.pendingMsgCount(this.surfaceIdentity, chatKey) === 0) return false;
    if (hasPendingCapacityWait(this.db, this.surfaceIdentity, chatKey, activeContinuationId)) return true;
    const handle = this._acquireLane(chatKey);
    if (handle) {
      await this._drainQueueAndUnlock(handle, undefined, 0, false, this.opts.busyMessageMode === "augment", undefined, activeContinuationId, capacityClaimToken);
      return true;
    }
    this._scheduleDurableQueueRecovery(chatKey);
    return true;
  }

  /** BridgeDb owns the recovery decision; the engine only reports what it settled. */
  private _acquireLane(chatKey: string): ExecutionLaneHandle | null {
    this._announceInterrupted(this.db.recoverLane(this.surfaceIdentity, chatKey));
    return this.db.acquireLock(this.surfaceIdentity, chatKey);
  }

  private _announceInterrupted(runs: readonly InterruptedRun[]): void {
    for (const run of runs) {
      // A surviving admitted receipt is reported by the drainer that retires it.
      if (this.db.hasPendingMsgForRun(run.run_id)) continue;
      void (async () => this.hooks.onRunInterrupted?.(run))()
        .catch((error) => console.error(`[${this.kind}] interrupted Run notice failed runId=${run.run_id}`, error));
    }
  }

  async handleUpdate(update: TelegramUpdate, providedChatKey?: string): Promise<void> {
    const chatKey = providedChatKey ?? telegramUpdateChatKey(update);
    if (!chatKey) return;
    if (update.callback_query) {
      if (!this._admitOnce(`cb:${this.surfaceIdentity}:${update.callback_query.id}`)) return;
      await this.handleCallback(update.callback_query, chatKey);
      return;
    }
    const turn = adaptTelegramUpdate(update, this.surfaceIdentity, chatKey);
    if (turn) await this.handleInteractiveTurn(turn);
  }

  /** Bounded recent-delivery memory so a Telegram-retried update id is not reprocessed. */
  private _admitOnce(dedupeKey: string): boolean {
    if (this.seenInteractiveMessageKeys.has(dedupeKey)) return false;
    this.seenInteractiveMessageKeys.add(dedupeKey);
    while (this.seenInteractiveMessageKeys.size > 4096) {
      const oldest = this.seenInteractiveMessageKeys.values().next().value;
      if (oldest === undefined) break;
      this.seenInteractiveMessageKeys.delete(oldest);
    }
    return true;
  }

  async handleInteractiveTurn(turn: InteractiveTurnInput, routing?: InteractiveProviderRouting): Promise<ExecutionOutcome> {
    if (turn.surfaceIdentity !== this.surfaceIdentity) throw new Error(`interactive turn surface mismatch: ${turn.surfaceIdentity}`);
    if (!this.opts.allowedUserIds.has(turn.actorId)) return "failed";
    if (!this._admitOnce(`${turn.surfaceIdentity}:${turn.chatKey}:${turn.messageId}`)) return "committed";
    const rawText = turn.text.trim().toLowerCase();
    if (rawText === "/stop" || rawText === "/cancel") {
      cancelPendingRunContinuationsForChat(this.db, this.surfaceIdentity, turn.chatKey, "originating Run cancelled by user");
      void this._cancelLane(turn.chatKey, "stop").catch((error) => console.error(`[${this.kind}] stop cleanup failed`, error));
      await this.sendText(turn.delivery.chatId, { text: "🛑 Execution aborted by user.", message_thread_id: turn.threadId });
      return "fenced";
    }
    const outcome = await this.mediaBuffer.push(routing ? { ...turn, providerRouting: routing } : turn);
    return outcome ?? "failed";
  }

  /** Compatibility boundary for direct Telegram callers. New surfaces use handleInteractiveTurn. */
  async handleMessages(messages: TelegramMessage[], providedChatKey?: string): Promise<ExecutionOutcome> {
    const first = messages[0];
    if (!first?.chat) return "failed";
    const chatKey = providedChatKey ?? topicChatKey(first.chat.id, first.chat.type ?? "private", first.message_thread_id);
    const turns = messages.map((message) => adaptTelegramMessage(message, this.surfaceIdentity, chatKey)).filter((turn): turn is InteractiveTurnInput => turn !== null);
    if (turns.length > 0) return await this.handleInteractiveMessages(turns);
    return "failed";
  }

  async handleInteractiveMessages(messages: InteractiveTurnInput[]): Promise<ExecutionOutcome> {
    let primaryMessage = messages.find((message) => message.text) ?? messages[0];
    if (!primaryMessage || !this.opts.allowedUserIds.has(primaryMessage.actorId)) return "failed";
    if (messages.some((message) => message.surfaceIdentity !== this.surfaceIdentity || message.chatKey !== primaryMessage.chatKey)) {
      throw new Error("interactive media group crossed surface or conversation boundary");
    }

    const routing = primaryMessage.providerRouting;
    const initialThreadId = primaryMessage.threadId;
    const initialRawText = primaryMessage.text.trim();
    const isSlashCmd = initialRawText.startsWith("/");
    const commandText = isSlashCmd ? initialRawText : null;
    const initialChatId = primaryMessage.delivery.chatId;
    const initialUserId = primaryMessage.actorId;
    const chatKey = primaryMessage.chatKey;
    const executionLane = this._executionLane(chatKey);
    if (!this.laneCoordinator.isResetting(executionLane) && !this.laneCoordinator.hasCancellation(executionLane)) this.laneCoordinator.clearAborted(executionLane);
    const initialHookCtx: HookContext = { chatId: initialChatId, chatKey, threadId: initialThreadId, userId: initialUserId };

    if (commandText) {
      if (this.hooks.onCommand) {
        const hookResult = await this.hooks.onCommand(commandText, initialHookCtx);
        if (hookResult !== null) {
          if (hookResult.text) await this.sendText(initialChatId, { text: hookResult.text, reply_markup: hookResult.reply_markup, message_thread_id: initialThreadId });
          return "committed";
        }
      }
      if (isRouteableKind(this.kind) && isSlashCmd) {
        let resetHandle: ExecutionLaneHandle | null = null;
        // Same normalisation as handleCommand, so "/reset@bot" also aborts and releases the lane.
        const isReset = normalizeCommand(commandText) === "/reset";
        if (isReset) {
          this.laneCoordinator.markResetting(executionLane);
          this.laneCoordinator.markAborted(executionLane);
          resetHandle = await abortExecutionAndWait(executionLane);
          this._discardPendingMessages(chatKey);
        }
        const commandResponse = handleCommand(this.kind, commandText, { db: this.db, chatId: chatKey, config: this._effectiveConfig(), surfaceIdentity: this.surfaceIdentity, defaultBusyMessageMode: this.opts.busyMessageMode ?? "augment" });
        if (commandResponse) {
          if (commandResponse.kind === "message") {
            if (isReset) {
              try { await this.sendText(initialChatId, { text: commandResponse.text, message_thread_id: initialThreadId }); }
              finally {
                // Reset has joined the aborted execution. Do not leave its
                // in-memory fence on the next independently claimed task.
                if (!this.laneCoordinator.hasCancellation(executionLane)) {
                  this.laneCoordinator.clearAborted(executionLane);
                }
                this.laneCoordinator.clearResetting(executionLane);
                if (resetHandle) this.db.unlock(resetHandle);
              }
            } else await this.sendText(initialChatId, { text: commandResponse.text, message_thread_id: initialThreadId });
            return "committed";
          }
          if (commandResponse.kind === "keyboard_message") { await this.sendText(initialChatId, { text: commandResponse.text, reply_markup: commandResponse.reply_markup, message_thread_id: initialThreadId }); return "committed"; }
          if (commandResponse.kind === "codex_usage") {
            try { await this.sendText(initialChatId, { text: await getCodexUsageText(), message_thread_id: initialThreadId }); }
            catch (error) { await this.sendText(initialChatId, { text: `Error: ${toUserMessage(error instanceof Error ? error : new Error(String(error)))}`, message_thread_id: initialThreadId }); }
            return "committed";
          }
          if (commandResponse.kind === "execute") {
            return await this._executeAndSend({
              rawPrompt: commandResponse.prompt, chatId: initialChatId, chatKey,
              chatType: primaryMessage.delivery.chatType, threadId: initialThreadId,
              userId: initialUserId, hookCtx: initialHookCtx, attachments: [], routing,
            });
          }
          if (commandResponse.kind === "btw") { await this._executeBtw(commandResponse.prompt, initialChatId, chatKey, initialThreadId, initialUserId); return "committed"; }
        }
        return "committed";
      }
      return "committed";
    }

    const preProviderScope = this.laneCoordinator.beginPreProviderIngress(executionLane);
    try {
      // Ordinary (non-voice) ingress must stay exactly as synchronous as
      // before this scope existed: only messages carrying an audio
      // attachment pay for the extra pre-provider await, so unrelated
      // concurrent-arrival ordering (e.g. augment coalescing) is unaffected.
      if (messages.some(hasAudioAttachment)) {
        const prepared = await prepareVoiceBatchForDispatch(messages, {
          signal: preProviderScope.controller.signal,
          workspaceDir: this._workingDir(this._executionKind(), messages[0]?.chatKey),
          notify: async (turn, message) => {
            await this.sendText(turn.delivery.chatId, { text: message, message_thread_id: turn.threadId });
          },
          // On a genuine transcription failure (not /stop), forward the
          // original audio back to the user through the same attachment
          // delivery path already used for ordinary non-voice attachments
          // (see fileOutput.ts) rather than losing it.
          retainAttachment: async (turn, filePath) => {
            const capabilities = surfaceCapabilities(this.client);
            if (!capabilities.attachments || typeof this.client.sendDocument !== "function") return;
            await this.client.sendDocument(turn.delivery.chatId, filePath, undefined, turn.threadId ? { message_thread_id: turn.threadId } : undefined);
          },
        });
        if (prepared.kind !== "ready") return "failed";
        messages = prepared.turns;
        primaryMessage = messages.find((message) => message.text) ?? messages[0];
        if (!primaryMessage) return "failed";
      }

      const threadId = primaryMessage.threadId;
      const rawText = primaryMessage.text.trim();
      const attachmentInputs = messages.flatMap((message) => message.attachments);
      const hasAttachment = attachmentInputs.length > 0;
      const prompt = rawText || (hasAttachment ? "Describe the attached file." : null);
      if (!prompt) return "failed";

      const chatId = primaryMessage.delivery.chatId;
      const userId = primaryMessage.actorId;
      const scheduledOccurrenceKeys = [...new Set(messages.map((message) => message.scheduledOccurrenceKey).filter((key): key is string => Boolean(key)))];
      if (scheduledOccurrenceKeys.length > 1) throw new Error("interactive group crossed scheduled occurrence boundary");
      const hookCtx: HookContext = { chatId, chatKey, threadId, userId };

      const inputRunId = randomUUID();
      const uploadDir = join(tmpdir(), `bridge-uploads-${this.kind}-${chatKey}-${inputRunId}`);
      const attachments: string[] = [];
      let attachmentDownloadFailed = false;
      if (hasAttachment) {
        try {
          for (let index = 0; index < attachmentInputs.length; index += 1) {
            if (preProviderScope.controller.signal.aborted) return "fenced";
            const prefix = attachmentInputs.length > 1 ? `attachment-${index + 1}-` : "";
            const info = await downloadSurfaceAttachment(this.client, attachmentInputs[index], uploadDir, prefix);
            if (!info) { attachmentDownloadFailed = true; break; }
            attachments.push(info.localPath);
          }
        } catch (error) { attachmentDownloadFailed = true; console.error(`[${this.kind}] attachment download failed`, error); }
      }
      if (preProviderScope.controller.signal.aborted) {
        try { rmSync(uploadDir, { recursive: true, force: true }); } catch {}
        return "fenced";
      }
      if (attachmentDownloadFailed) {
        try { rmSync(uploadDir, { recursive: true, force: true }); } catch {}
        await this.sendText(chatId, { text: "Could not download all attachments. Please upload the album again.", message_thread_id: threadId });
        return "failed";
      }
      let executionOutcome: ExecutionOutcome = "failed";
      const finalDeliveryActive = this.laneCoordinator.hasFinalDelivery(executionLane);
      const queueOnly = primaryMessage.queueOnly === true;
      const turnExecutionMode = primaryMessage.executionMode;
      const turnVerificationOnly = primaryMessage.verificationOnly === true;
      const augmentMode = !queueOnly && (this.opts.busyMessageMode ?? "augment") === "augment";
      const ownsAugmentedTask = augmentMode && !finalDeliveryActive && !this.laneCoordinator.hasAugmentedTask(executionLane);
      if (ownsAugmentedTask) this.laneCoordinator.setAugmentedTask(executionLane, { prompt, attachments: [...attachments] });
      try {
        executionOutcome = await this._executeAndSend({
          rawPrompt: prompt, chatId, chatKey, chatType: primaryMessage.delivery.chatType, threadId, userId, hookCtx,
          attachments, honorBusyMode: !finalDeliveryActive && !queueOnly, ownsActiveTask: ownsAugmentedTask,
          scheduledOccurrenceKeys, preProviderScope, executionMode: turnExecutionMode, verificationOnly: turnVerificationOnly,
          ordinaryClaimToken: primaryMessage.continuationClaimToken, routing,
        });
      } finally {
        const transferred = this.laneCoordinator.isAugmentTransferred(executionLane);
        const retainedByCancellation = this.laneCoordinator.hasCancellation(executionLane);
        if (executionOutcome !== "queued" && !transferred && !retainedByCancellation) { try { rmSync(uploadDir, { recursive: true, force: true }); } catch {} }
        if (transferred) this.laneCoordinator.clearAugmentTransferred(executionLane);
        if (ownsAugmentedTask && !retainedByCancellation && !transferred) this.laneCoordinator.clearAugmentedTask(executionLane);
      }
      return executionOutcome;
    } finally {
      this.laneCoordinator.clearPreProviderIngress(executionLane, preProviderScope);
    }
  }

  private async _executeBtw(prompt: string, chatId: number | string, chatKey: string, threadId?: number | string, userId?: number | string): Promise<void> {
    const executionKind = this._executionKind();
    if (!supportsReadOnlyBtw(executionKind)) {
      await this.sendText(chatId, {
        text: `/btw is unavailable for ${executionKind}: no documented read-only side mode.`,
        message_thread_id: threadId,
      });
      return;
    }

    try {
      await this._executeBtwClaimed(prompt, chatId, chatKey, threadId);
    } catch (error) {
      if (error instanceof ProviderExecutionCapacityError) {
        // Only a refused capacity slot becomes a durable receipt. Otherwise
        // /btw keeps its lane-lock-free side execution.
        const pendingId = this.db.enqueueMsg(this.surfaceIdentity, chatKey, {
          prompt, chatId, threadId, chatType: "private", userId, scheduledOccurrenceKey: BTW_PENDING_OCCURRENCE_KEY,
        });
        await this._notifyExecutionCapacityOnce(pendingId, chatId, threadId);
        this._scheduleDurableQueueRecovery(chatKey);
        return;
      }
      const userText = toUserMessage(error instanceof Error ? error : new Error(String(error)));
      await this.sendText(chatId, { text: `Error: ${userText}`, message_thread_id: threadId });
    }
  }

  private async _executeBtwClaimed(prompt: string, chatId: number | string, chatKey: string, threadId: number | string | undefined): Promise<void> {
    await this.sendText(chatId, { text: await this._btwText(prompt, chatKey), message_thread_id: threadId });
  }

  /**
   * Non-messaging /btw (#1101): the same fresh, safe, read-only side
   * execution, returning its text. Throws when the provider is unsupported or
   * no capacity slot is free; it never queues or touches the main session.
   */
  async executeSurfaceNeutralBtw(prompt: string, chatKey: string): Promise<string> {
    const executionKind = this._executionKind();
    if (!supportsReadOnlyBtw(executionKind)) {
      throw new Error(`/btw is unavailable for ${executionKind}: no documented read-only side mode.`);
    }
    return this._btwText(prompt, chatKey);
  }

  private async _btwText(prompt: string, chatKey: string): Promise<string> {
    const executionKind = this._executionKind();
    if (!supportsReadOnlyBtw(executionKind)) throw new Error(`/btw is unavailable for ${executionKind}`);
    const model = isRouteableKind(this.kind)
      ? (this.db.getSetting(this.kind) || this.opts.botConfig.modelPreference[0] || null)
      : (this.opts.botConfig.modelPreference[0] || null);
    const cwd = this._workingDir(executionKind, chatKey);

    const btwPrompt = prependWorkspaceContext([
      "This is a fresh, read-only side question.",
      "Do not modify files, run write-capable operations, or persist session state.",
      prompt,
    ].join("\n\n"));
    const invocation = buildCliInvocation({
      bot: executionKind,
      command: this.opts.botConfig.command,
      model,
      effort: resolveEffort(executionKind, this.db),
      prompt: btwPrompt,
      sessionId: null,
      executionMode: "safe",
      outputFormat: "json",
      logFile: null,
      soulContext: this.opts.soulContext,
      attachments: [],
      outputDir: null,
      toolMode: "default",
    });
    const sideExecutionId = `${this._executionLane(chatKey)}:btw:${randomUUID()}`;

    const invoked = await this._withExecutionCapacity(sideExecutionId, sideExecutionId, () => abortCliProcess(sideExecutionId), () => this._runNativeOrAcp(
        executionKind,
        invocation,
        cwd,
        {
          ...buildExecutionOptions(executionKind),
          chatId: sideExecutionId,
          stdin: invocation.stdin,
          bypassWorkspaceLock: true,
        },
        {
          prompt: btwPrompt,
          sessionId: null,
          model,
          executionMode: "safe",
          soulContext: this.opts.soulContext ?? null,
          attachments: [],
          outputDir: null,
          effort: resolveEffort(executionKind, this.db),
          toolMode: "default",
          readOnlySideQuestion: true,
        },
        { conversationId: `${chatKey}:btw`, runId: sideExecutionId },
    ));
    const result = invoked.parsed ?? parseCliResult({ bot: executionKind, stdout: invoked.stdout });
    return result.text;
  }

  private async _executeAndSend(input: {
    rawPrompt: string;
    chatId: number | string;
    chatKey: string;
    chatType: string;
    threadId?: number | string;
    userId?: number | string;
    hookCtx: HookContext;
    attachments: string[];
    laneHandle?: ExecutionLaneHandle | null;
    drainOnCompletion?: boolean;
    manageLifecycle?: boolean;
    honorBusyMode?: boolean;
    ownsActiveTask?: boolean;
    claimedPendingIds?: number[];
    scheduledOccurrenceKeys?: string[];
    preProviderScope?: PreProviderIngressScope | null;
    executionMode?: "safe" | "trusted";
    verificationOnly?: boolean;
    capacityContinuation?: { id: string; claimToken: string };
    ordinaryClaimToken?: string;
    routing?: InteractiveProviderRouting;
  }): Promise<ExecutionOutcome> {
    const {
      rawPrompt, chatId, chatKey, chatType, threadId, userId, hookCtx, attachments,
      drainOnCompletion = true, manageLifecycle = true, honorBusyMode = false, ownsActiveTask = false,
      claimedPendingIds = [], scheduledOccurrenceKeys = [], preProviderScope = null,
      executionMode, verificationOnly = false, capacityContinuation, ordinaryClaimToken, routing,
    } = input;
    let laneHandle = input.laneHandle ?? null;
    const identity = { surfaceIdentity: this.surfaceIdentity, chatKey };
    const ordinaryKeys = scheduledOccurrenceKeys.filter(key => key.startsWith(RUN_CONTINUATION_PREFIX));
    const ordinaryId = ordinaryKeys[0]?.slice(RUN_CONTINUATION_PREFIX.length);
    if (ordinaryKeys.length > 1 || (ordinaryId && !ordinaryClaimToken)) return "fenced";
    let prompt = rawPrompt;
    try {
      if (this.hooks.onBeforeExecute) {
        const transformed = await this.hooks.onBeforeExecute(rawPrompt, hookCtx);
        if (typeof transformed === "string") prompt = transformed;
      }
    } catch (error) {
      // This is a local ingress hook, before provider admission. Do not
      // classify it as a provider failure or silently drop the user action.
      console.error(`[${this.kind}] pre-admission hook failed`, error);
      await sendSurfaceMessage({
        client: this.client,
        kind: this._deliveryKind(),
        chatId,
        body: { text: "Error: Unable to prepare this request. Please try again.", message_thread_id: threadId },
      }).catch((sendError) => console.error(`[${this.kind}] pre-admission failure notification failed`, sendError));
      for (const key of scheduledOccurrenceKeys) {
        if (key.startsWith(EVENT_RECEIPT_CORRELATION_PREFIX)) {
          const receiptId = Number(key.slice(EVENT_RECEIPT_CORRELATION_PREFIX.length));
          if (Number.isFinite(receiptId)) {
            this.db.finishEventReceipt(receiptId, { status: "failed", error_class: "pre_admission_failed" });
          }
        } else if (key.startsWith(SCHEDULED_OCCURRENCE_PREFIX)) {
          markScheduledOccurrenceFailed(this.db, key, "pre_admission_failed");
        } else if (key.startsWith(RUN_CONTINUATION_PREFIX)) {
          settleRunContinuation(this.db, key.slice(RUN_CONTINUATION_PREFIX.length), "failed", "pre_admission_failed", Date.now(), ordinaryClaimToken);
        }
      }
      return "failed";
    }

    const sessionId = isRouteableKind(this.kind) ? lookupEngineProviderSession(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, this.kind) : null;
    const activePendingIds: number[] = [];
    let activeTaskCommitted = false;
    // Direct capacity failures have no durable receipt yet. Preserve the
    // original admission before the existing fallback dispatcher takes over.
    let capacityPendingHeld = false;

    if (!laneHandle) {
      // No await is permitted between this synchronous claim and durable
      // admission. A stop accepted before the claim aborts the scope and makes
      // the claim fail; after the claim, the ordinary durable lane owns stop.
      if (preProviderScope && !this.laneCoordinator.claimPreProviderIngress(this._executionLane(chatKey), preProviderScope)) return "fenced";
      this._announceInterrupted(this.db.recoverLane(this.surfaceIdentity, chatKey));
      const admission = this.db.runInImmediateTransaction(() => {
        if (ordinaryId && !ordinaryContinuationAdmission(this.db, identity, ordinaryId, ordinaryClaimToken)) return null;
        const result = this.db.admitMessage(this.surfaceIdentity, chatKey, {
          prompt, chatId, threadId, chatType, userId, attachments,
          scheduledOccurrenceKey: scheduledOccurrenceKeys[0],
        }, MAX_QUEUE_DEPTH, honorBusyMode && !ownsActiveTask && this.laneCoordinator.hasAugmentedTask(this._executionLane(chatKey)));
        if (ordinaryId && (result.kind === "queued" || result.kind === "execute_claimed")) {
          const rowId = this.db.getPendingMessageIdByCorrelationKey(this.surfaceIdentity, ordinaryKeys[0]);
          if (rowId === null || !bindOrdinaryContinuationQueue(this.db, identity, ordinaryId, ordinaryClaimToken, rowId)) {
            throw new Error("ordinary continuation queue authority lost");
          }
        }
        return result;
      });
      if (!admission) return "fenced";
      if (admission.kind === "full") {
        await this.sendText(chatId, { text: `⏳ Queue is full (max ${MAX_QUEUE_DEPTH}). Please wait.`, message_thread_id: threadId });
        return "failed";
      }
      if (admission.kind === "queued") {
        this._scheduleDurableQueueRecovery(chatKey);
        const busyMode = honorBusyMode ? this._busyMessageMode(chatKey) : "queue";
        if (busyMode === "interrupt" || busyMode === "augment") {
          if (busyMode === "interrupt") {
            await this.sendText(chatId, { text: `⏹️ Interrupting current work...`, message_thread_id: threadId })
              .catch((error) => console.warn(`[${this.kind}] interrupt notice failed`, error));
          }
          await this._cancelLane(chatKey, busyMode);
          return "queued";
        }
        return "queued";
      }
      if (admission.kind === "execute_claimed") {
        await this._drainQueueAndUnlock(admission.handle, admission.claimed);
        return "queued";
      }
      laneHandle = admission.handle;
    }

    this._assertLaneOwned(laneHandle);
    if (ownsActiveTask && honorBusyMode) {
      this.db.enqueueMsg(this.surfaceIdentity, chatKey, { prompt, chatId, threadId, chatType, userId, attachments, scheduledOccurrenceKey: scheduledOccurrenceKeys[0] });
      const persisted = this.db.claimNextPendingMsg(laneHandle);
      if (!persisted) throw new Error("failed to persist and claim active augmented task");
      activePendingIds.push(persisted.id);
      const activeLane = this._executionLane(chatKey);
      const existingTask = this.laneCoordinator.getAugmentedTask(activeLane);
      if (existingTask) this.laneCoordinator.setAugmentedTask(activeLane, { ...existingTask, activeRowIds: [persisted.id] });
    }

    const executionLane = this._executionLane(chatKey);
    const lifecycleToken = manageLifecycle ? beginExecutionLifecycle(executionLane, laneHandle) : null;
    const lockHeartbeat = manageLifecycle ? setInterval(() => {
      try {
        if (!this.db.heartbeatLock(laneHandle!)) {
          console.error(`[${this.kind}] execution lock lease lost surface=${this.surfaceIdentity} chatKey=${chatKey}`);
          this.laneCoordinator.markAborted(executionLane);
          abortCliProcess(executionLane);
        }
      } catch (error) {
        console.error(`[${this.kind}] execution lock heartbeat failed surface=${this.surfaceIdentity} chatKey=${chatKey}`, error);
      }
    }, this.db.lockHeartbeatMs) : null;
    lockHeartbeat?.unref();

    const { runId, eventContext, collect, admitRun, finalize, finalizeRun } = this._createEventContext(chatId, chatKey, threadId, laneHandle);
    // #943: correlate admission receipts as soon as the Run row exists, which is
    // before the provider prompt is submitted, so a crash leaves a linked receipt.
    const receiptKeys = scheduledOccurrenceKeys.filter((key) => key.startsWith(EVENT_RECEIPT_CORRELATION_PREFIX));
    const routineOccurrenceKeys = scheduledOccurrenceKeys.filter((key) => key.startsWith(SCHEDULED_OCCURRENCE_PREFIX));
    // The continuation chain depth (#1084) is read from this link, so it must
    // exist before the provider can request another continuation.
    const continuationKeys = ordinaryKeys;
    let outcome: ExecutionOutcome | null = null;
    let capacityOpportunity: CapacityRetryOpportunity | undefined;
    let recoveryChainExhausted = false;
    let encounteredAuthRequired = false;
    let exhaustedReason: ProviderFallbackReason | null = null;
    let lease: ReturnType<typeof acquireRunExecutionCapacity> | undefined;
    let deliverySettlementError: unknown;
    let admissionCommitted = false;
    // A consumed queue receipt is retired at the same SQLite boundary as its
    // Run and transport history. The drainer handles only rows not yet retired.
    const settleTerminal = (
      fallback?: { status: "failed" | "cancelled"; reason: string },
      commitResult?: () => void,
      expectedStatus?: "done" | "cancelled" | "failed",
      discardUncommittedCompletion = false,
    ): void => {
      if (fallback?.status === "failed") {
        const settled = EventStore.settleAcceptedFailure(this.db, {
          lane: laneHandle!, runId, pendingIds: [...activePendingIds, ...claimedPendingIds],
          reason: fallback.reason,
          projectTerminal: () => this._linkScheduledOccurrences(scheduledOccurrenceKeys, runId, ordinaryClaimToken),
        });
        if (settled.kind !== "terminal" || !settled.retired) throw new LostExecutionLeaseError();
        activeTaskCommitted = true;
        return;
      }
      this._runWithFence(laneHandle!, () => this.db.runInImmediateTransaction(() => {
        if (!this.db.getRun(runId)) throw new Error("cannot settle a Run that was not admitted");
        const ids = [...new Set([...activePendingIds, ...claimedPendingIds])];
        if (ids.length && !this.db.completePendingMsgs(laneHandle!, ids)) throw new LostExecutionLeaseError();
        commitResult?.();
        if (discardUncommittedCompletion) {
          // The previous transaction rolled back; its EventStore flags and
          // staged completion are not durable authority.
          new EventStore(this.db, identity, runId).finalizeRun(runId, fallback, true);
        } else {
          finalizeRun(fallback);
        }
        const status = this.db.getRun(runId)?.status;
        if (!status || status === "running" || (expectedStatus && status !== expectedStatus)) {
          throw new Error("terminal Run settlement unavailable");
        }
        this._linkScheduledOccurrences(scheduledOccurrenceKeys, runId, ordinaryClaimToken);
      }));
      activeTaskCommitted = true;
    };
    try {
      lease = acquireRunExecutionCapacity(this.opts, runId, laneHandle.acquisitionId, () => {
        this.laneCoordinator.markAborted(executionLane);
        abortCliProcess(executionLane);
      });
      // Establish the successor before the first provider instruction can run.
      // Admission and correlation either both commit or both roll back.
      this._runWithFence(laneHandle, () => this.db.runInImmediateTransaction(() => {
        if (claimedPendingIds.some(id => !this.db.ownsPendingClaim(laneHandle!, id))) throw new LostExecutionLeaseError();
        admitRun([...activePendingIds, ...claimedPendingIds]);
        if (routineOccurrenceKeys.length) {
          this._linkScheduledOccurrences(routineOccurrenceKeys, runId);
        }
        if (receiptKeys.length) {
          this._correlateEventReceipts(receiptKeys, runId);
        }
        for (const key of continuationKeys) {
          const id = key.slice(RUN_CONTINUATION_PREFIX.length);
          const queuedId = claimedPendingIds[0];
          const wake = ordinaryContinuationAdmission(this.db, identity, id, ordinaryClaimToken, queuedId);
          if (!wake || wake.provider !== this._executionKind() ||
              (queuedId !== undefined && !this.db.ownsPendingClaim(laneHandle!, queuedId)) ||
              !linkRunContinuationRun(this.db, id, runId, ordinaryClaimToken, undefined, laneHandle)) {
            throw new Error("ordinary continuation correlation unavailable before Run admission");
          }
        }
        if (capacityContinuation && !linkCapacityContinuationRun(this.db, capacityContinuation.id, capacityContinuation.claimToken, runId)) {
          throw new Error("capacity continuation claim lost before Run admission");
        }
      }));
      admissionCommitted = true;
      const result = await this._executeAndDeliverTurn({
        prompt, sessionId, chatId, chatKey, threadId, attachments, laneHandle, runId, eventContext, collect,
        executionCapacityClaim: lease.claim, executionMode, verificationOnly,
        providerPrompt: capacityContinuation ? prependProviderFallbackContinuation(prompt) : undefined,
        requireBoundProviderSession: Boolean(ordinaryId && !verificationOnly),
        routing: verificationOnly ? undefined : routing,
        commitDeliveredResult: (result, provider) => {
          try {
            settleTerminal(undefined, () => this._commitResultState(laneHandle!, prompt, result, runId, provider), "done");
          } catch (error) {
            deliverySettlementError = error;
            throw error;
          }
        },
        onProviderCapacity: async (opportunity, provider) => {
          if (provider === "codex" && opportunity.retryAfterSeconds === undefined && routing?.fetchCodexCapacityResetAt) {
            const reset = await routing.fetchCodexCapacityResetAt().catch(() => null);
            if (reset) {
              const seconds = capacityRetryAfterSeconds({ data: { capacityResetsAt: reset } });
              if (seconds !== null) opportunity = { retryAfterSeconds: seconds };
            }
          }
          capacityOpportunity = combineCapacityRetryOpportunities(capacityOpportunity, opportunity);
        },
        onProviderRecoveryDecision: async (reason, exhausted, transition) => {
          if (reason === "auth_required") encounteredAuthRequired = true;
          if (exhausted) { recoveryChainExhausted = true; exhaustedReason = reason; }
          if (reason && transition) await routing?.onFallback(reason, transition.fromProvider, transition.toProvider);
        },
      });
      if (!result) {
        if (!this.laneCoordinator.hasCancellation(executionLane)) finalize();
        this._linkScheduledOccurrences(scheduledOccurrenceKeys, runId, ordinaryClaimToken);
        outcome = "fenced";
        return "fenced";
      }
      if (!activeTaskCommitted) {
        if (result.stopReason === "cancelled") {
          settleTerminal({ status: "cancelled", reason: "provider" }, undefined, "cancelled");
        } else {
          // Delivery recovery deliberately does not replay provider execution
          // after a post-delivery commit failure. Do not acknowledge a result
          // whose durable terminal transaction was not established.
          throw deliverySettlementError ?? new Error("delivery result was not durably settled");
        }
      }
      await this._deliverContinuationLimitNotice(chatKey, chatId, threadId);
      outcome = "committed";
      return "committed";
    } catch (error) {
      if (error instanceof LostExecutionLeaseError) {
        console.warn(`[${this.kind}] discarded fenced result surface=${this.surfaceIdentity} chatKey=${chatKey}`);
        outcome = "fenced";
        return "fenced";
      }
      if (this.laneCoordinator.hasCancellation(executionLane) || this.laneCoordinator.isAborted(executionLane) || !this.db.ownsLock(laneHandle)) {
        outcome = "fenced";
        return "fenced";
      }
      if (error instanceof ProviderExecutionCapacityError && !lease) {
        if (ordinaryId && claimedPendingIds.length === 0 && ordinaryClaimToken) {
          // No provider or successor exists; rotate the original claim rather
          // than creating a separate retry or consuming the wake.
          if (!requeueContinuationAfterCapacity(this.db, ordinaryId, ordinaryClaimToken, laneHandle, { kind: "host" })) {
            outcome = "fenced";
            return "fenced";
          }
          outcome = "deferred";
          return "deferred";
        }
        if (capacityContinuation && !requeueContinuationAfterCapacity(this.db, capacityContinuation.id,
          capacityContinuation.claimToken, laneHandle, { kind: "host" })) {
          outcome = "fenced";
          return "fenced";
        }
        // A claimed receipt remains the single durable owner. It is released
        // by the queue drainer after this deferred outcome, then recovered by
        // the existing lease-based queue recovery path.
        if (claimedPendingIds.length > 0 || activePendingIds.length > 0) {
          const pendingId = [...claimedPendingIds, ...activePendingIds][0];
          if (pendingId !== undefined) await this._notifyExecutionCapacityOnce(pendingId, chatId, threadId);
          this._scheduleDurableQueueRecovery(chatKey);
          outcome = "deferred";
          return "deferred";
        }
        const pendingId = this.db.enqueueMsg(this.surfaceIdentity, chatKey, {
          prompt, chatId, threadId, chatType, userId, attachments,
          scheduledOccurrenceKey: scheduledOccurrenceKeys[0],
        });
        capacityPendingHeld = true;
        this._scheduleDurableQueueRecovery(chatKey);
        await this._notifyExecutionCapacityOnce(pendingId, chatId, threadId);
        outcome = "queued";
        return "queued";
      }
      console.error(`[${this.kind}] prompt execution failed`, error);
      // The admission transaction rolled back: no provider was invoked and no
      // Run owns these receipts. Release their claims for the existing drainer.
      if (!admissionCommitted && (claimedPendingIds.length || activePendingIds.length)) {
        if (activePendingIds.length) this._scheduleDurableQueueRecovery(chatKey);
        outcome = "deferred";
        return "deferred";
      }
      if (!admissionCommitted) {
        await this.sendText(chatId, { text: `Error: ${toUserMessage(error instanceof Error ? error : new Error(String(error)))}`, message_thread_id: threadId }).catch(() => undefined);
        outcome = "failed";
        return "failed";
      }
      if (deliverySettlementError !== undefined) {
        // Delivery already crossed its external boundary. A failed history or
        // session transaction is not a provider failure and must never produce
        // a second answer/error or trigger provider recovery. Retire the exact
        // accepted rows with a truthful terminal failure instead.
        settleTerminal({ status: "failed", reason: "final result persistence failed" },
          undefined, "failed", true);
        outcome = "failed";
        return claimedPendingIds.length ? "committed" : "failed";
      }
      if (error instanceof PreviewCleanupError) {
        console.error(`[${this.kind}] abandoned preview cleanup failed; suppressing terminal output`, error.cause);
        // Provider execution has already settled, but final delivery cannot be
        // established. Retire only the rows owned by this lane as terminally
        // uncertain: releasing them would blindly replay side effects.
        settleTerminal({ status: "failed", reason: "abandoned preview cleanup failed" }, undefined, "failed", true);
        await sendSurfaceMessage({
          client: this.client,
          kind: this._deliveryKind(),
          chatId,
          body: { text: "Error: Completion could not be verified safely. Inspect prior results before repeating work.", message_thread_id: threadId },
        }).catch((sendError) => console.error(`[${this.kind}] preview-cleanup failure notification failed`, sendError));
        outcome = "failed";
        return "failed";
      }
      if (error instanceof PostExecutionHookError) {
        settleTerminal({ status: "failed", reason: "post-execution hook failed" }, undefined, "failed", true);
        await sendSurfaceMessage({
          client: this.client,
          kind: this._deliveryKind(),
          chatId,
          body: { text: `Error: ${toUserMessage(error.cause instanceof Error ? error.cause : error)}`, message_thread_id: threadId },
        }).catch((sendError) => console.error(`[${this.kind}] post-execution failure notification failed`, sendError));
        outcome = "failed";
        return claimedPendingIds.length ? "committed" : "failed";
      }
      // Missing or failed outcome reconciliation is terminal for this logical execution.
      if (error instanceof MissingRunOutcomeError || error instanceof RunOutcomeReconciliationError) {
        settleTerminal({ status: "failed", reason: error.message }, undefined, "failed", true);
        await sendSurfaceMessage({
          client: this.client, kind: this._deliveryKind(), chatId,
          body: { text: `Error: ${error.message} The original intent remains unresolved.`, message_thread_id: threadId },
        }).catch((sendError) => console.error(`[${this.kind}] outcome failure delivery failed`, sendError));
        outcome = "failed";
        return claimedPendingIds.length ? "committed" : "failed";
      }
      const providerError = error instanceof Error ? error : new Error(String(error));
      // If final settlement cannot establish a native session, do not replay a
      // recorded objective or promise a wake that the worker cannot resume.
      const reportRecordedOutcomeFailure = async (): Promise<ExecutionOutcome> => {
        if (this.laneCoordinator.hasCancellation(executionLane) || this.laneCoordinator.isAborted(executionLane) || !this.db.ownsLock(laneHandle)) {
          outcome = "fenced";
          return "fenced";
        }
        const recorded = readRunOutcome(this.db, runId)!;
        settleTerminal({ status: "failed", reason: "recorded outcome final settlement could not be verified" }, undefined, "failed", true);
        await sendSurfaceMessage({
          client: this.client, kind: this._deliveryKind(), chatId,
          body: { text: "The agent recorded " + recorded.status + ": " + recorded.detail
            + ". Final settlement could not be verified."
            + (recorded.status === "continue" ? " Automatic continuation is not confirmed. Send a new message to resume the unfinished work after inspecting prior results."
              : " Inspect the recorded result before repeating any work."), message_thread_id: threadId },
        }).catch((sendError) => console.error(`[${this.kind}] recorded outcome notification failed`, sendError));
        outcome = "failed";
        return claimedPendingIds.length ? "committed" : "failed";
      };
      if (hasAuthoritativeRunOutcome(this.db, runId)) {
        return await reportRecordedOutcomeFailure();
      }

      // The shared Core router has exhausted its finite recovery policy.
      // Commit failure and any durable retry disposition together, while
      // the exact lane and accepted queue rows still belong to this Run.
      const activeProvider = (this.db.getRun(runId)?.bot ?? this._executionKind()) as RouteableBotKind;
      const retry = capacityOpportunity;
      const resume = capacityContinuation ?? (ordinaryId && ordinaryClaimToken
        ? { id: ordinaryId, claimToken: ordinaryClaimToken } : undefined);
      const disposition = EventStore.settleAcceptedFailure(this.db, {
        lane: laneHandle, runId, pendingIds: [...activePendingIds, ...claimedPendingIds],
        reason: toUserMessage(providerError),
        cancelled: () => this.laneCoordinator.hasCancellation(executionLane),
        capacity: {
          exhausted: recoveryChainExhausted, opportunity: retry, authRequired: encounteredAuthRequired,
          resume,
          newWait: routing?.deferCapacity ? () => {
            const ids = [...new Set([...activePendingIds, ...claimedPendingIds])];
            if (!ids.length) ids.push(this.db.enqueueMsg(this.surfaceIdentity, chatKey, {
              prompt, chatId, threadId, chatType, userId, attachments,
              scheduledOccurrenceKey: scheduledOccurrenceKeys[0],
            }));
            return {
              continuationId: `capacity-wait:${ids[0]}`,
              retainedPendingMessageIds: ids,
              delivery: { chatId, chatType, ...(threadId === undefined ? {} : { threadId }) },
            };
          } : undefined,
        },
        projectTerminal: () => this._linkScheduledOccurrences(scheduledOccurrenceKeys, runId, ordinaryClaimToken),
      });
      if (disposition.kind === "deferred") {
        capacityPendingHeld = claimedPendingIds.length === 0;
        outcome = "deferred";
        if (disposition.wait && retry && claimCapacityWaitNotice(this.db, disposition.wait.id)) {
          const notice = capacityWaitNotice(retry.retryAfterSeconds, retry.hasUnknownCapacityTiming, undefined, encounteredAuthRequired);
          if (routing) await Promise.resolve(routing.notify(notice)).catch(error => console.warn("[bridge] capacity notice failed", error));
          else await this.sendText(chatId, { text: notice, message_thread_id: threadId }).catch(() => undefined);
        }
        return claimedPendingIds.length ? "deferred" : ordinaryId ? "deferred" : "queued";
      }
      if (disposition.kind !== "terminal" || !disposition.retired) {
        outcome = disposition.kind === "retained" ? "deferred" : "fenced";
        return outcome;
      }
      activeTaskCommitted = true;
      if (recoveryChainExhausted && exhaustedReason) {
        if (routing) {
          const notice = exhaustedReason === "auth_required"
            ? `${activeProvider} needs re-authentication. No remaining configured fallback provider is available.`
            : "No remaining configured fallback provider is available. Please try again later.";
          await Promise.resolve(routing.notify(notice)).catch(() => undefined);
        } else if (this.hooks.onProviderFallbackRequested) {
          try {
            await this.hooks.onProviderFallbackRequested(chatKey, exhaustedReason, retry ? {
              runId, provider: activeProvider, chatId, chatType, threadId, ...retry,
            } : undefined);
          } catch (hookError) {
            console.warn(`[${this.kind}] fallback notification failed`, hookError);
            await this.sendText(chatId, { text: `Error: ${toUserMessage(providerError)}`, message_thread_id: threadId }).catch(() => undefined);
          }
        } else if (exhaustedReason === "auth_required" && this.hooks.onAuthRequired) {
          await this.hooks.onAuthRequired(chatKey);
        } else if (exhaustedReason === "capacity" && this.hooks.onCapacityExhausted) {
          await this.hooks.onCapacityExhausted(chatKey);
        } else {
          await this.sendText(chatId, { text: `Error: ${toUserMessage(providerError)}`, message_thread_id: threadId }).catch(() => undefined);
        }
      } else {
        await this.sendText(chatId, { text: `Error: ${toUserMessage(providerError)}`, message_thread_id: threadId }).catch(() => undefined);
      }
      outcome = "failed";
      if (claimedPendingIds.length) return "committed";
      return "failed";
    } finally {
      // Release the active Run's slot before any queued successor is admitted.
      try { lease?.release(); }
      catch (error) { console.error(`[${this.kind}] execution capacity release failed`, error); }
      const cancelled = this.laneCoordinator.hasCancellation(executionLane);
      if (outcome == null) outcome = cancelled ? "fenced" : "failed";
      if (admissionCommitted && !activeTaskCommitted && deliverySettlementError === undefined) {
        finalizeRun(cancelled || outcome === "fenced"
          ? { status: "cancelled", reason: cancelled ? "user" : "fenced" }
          : outcome === "failed" ? { status: "failed", reason: "prompt execution failed" } : undefined,
          cancelled);
      }
      if (cancelled || outcome === "fenced" || outcome === "failed") {
        for (const key of scheduledOccurrenceKeys) {
          if (key.startsWith(RUN_CONTINUATION_PREFIX)) {
            const continuationId = key.slice(RUN_CONTINUATION_PREFIX.length);
            settleRunContinuation(
              this.db,
              continuationId,
              cancelled || outcome === "fenced" ? "cancelled" : "failed",
              cancelled ? "Run cancelled by user" : outcome === "fenced" ? "Run lost execution ownership" : "Run failed",
              Date.now(), ordinaryClaimToken,
            );
          }
        }
      }
      if (admissionCommitted && !activeTaskCommitted && this.laneCoordinator.getCancellation(executionLane)?.mode === "augment" && this.db.ownsLock(laneHandle)) {
        // A live user-authorised augmentation transfers the cancelled input;
        // neither a restarted process nor a generic retry has this authority.
        const ids = [...activePendingIds, ...claimedPendingIds].filter(id => this.db.ownsPendingClaim(laneHandle!, id));
        if (ids.length && this.db.getRun(runId)?.status === "cancelled") {
          this.db.runInImmediateTransaction(() => this.db.releasePendingRunLinks(laneHandle!, ids, runId));
        }
      }
      if (lockHeartbeat) clearInterval(lockHeartbeat);
      if (!activeTaskCommitted) {
        for (const id of activePendingIds) this.db.releasePendingClaim(laneHandle, id);
      }
      try {
        if (!capacityPendingHeld && drainOnCompletion && !this.laneCoordinator.isResetting(executionLane) && (activeTaskCommitted || activePendingIds.length === 0)) {
          await this._drainQueueAndUnlock(laneHandle, undefined, 0, true);
        }
        if ((capacityPendingHeld || (!activeTaskCommitted && activePendingIds.length)) && !this.laneCoordinator.hasCancellation(executionLane) && this.db.ownsLock(laneHandle)) {
          this.db.unlock(laneHandle);
        }
      } finally {
        if (lifecycleToken) completeExecutionLifecycle(executionLane, lifecycleToken);
      }
    }
  }

  private async _executeAndDeliverTurn(input: {
    prompt: string;
    sessionId: string | null;
    chatId: number | string;
    chatKey: string;
    threadId: number | string | undefined;
    attachments: string[];
    laneHandle: ExecutionLaneHandle;
    runId: string;
    eventContext: CliOptions["eventContext"];
    collect: (event: BridgeEvent) => void;
    suppressTransientRetry?: boolean;
    providerPrompt?: string;
    executionCapacityClaim?: ExecutionCapacityClaim;
    executionMode?: "safe" | "trusted";
    verificationOnly?: boolean;
    requireBoundProviderSession?: boolean;
    routing?: InteractiveProviderRouting;
    onProviderCapacity?: SurfaceNeutralTurnInput["onProviderCapacity"];
    onProviderRecoveryDecision?: SurfaceNeutralTurnInput["onProviderRecoveryDecision"];
    commitDeliveredResult: (result: StagedCliResult, provider: RouteableBotKind) => void;
  }): Promise<StagedCliResult | null> {
    let result: StagedCliResult | null = null;
    let actualProvider = this._executionKind();
    let finalDeliveryPhase: FinalDeliveryPhase | null = null;
    try {
      const delivered = await sendMessageWithProgress({
        client: this.client,
        kind: this._deliveryKind(),
        chatId: input.chatId,
        body: { message_thread_id: input.threadId },
        showProgressNarration: this.kind === "antigravity" && isAntigravityNarrationVisible(this.db, this.surfaceIdentity, input.chatKey),
        allowAnswerPreview: [this._executionKind(), ...(input.routing?.providers ?? [])].some(provider => supportsProvisionalAnswers(provider)) ? true : undefined,
        // A provider-side ACP cancellation (result.stopReason === "cancelled")
        // must never reach normal delivery/memory-commit, even though the
        // turn resolved without throwing and even if it carries partial text.
        // Unlike a lease-loss/user-stop abort, this input was still fully
        // consumed by the provider, so the caller must retire it (see the
        // non-null return below) rather than leave it queued for retry.
        isAborted: () => this.laneCoordinator.isAborted(this._executionLane(input.chatKey)) || !this.db.ownsLock(input.laneHandle) || result?.stopReason === "cancelled",
        beforeFinalDelivery: () => {
          finalDeliveryPhase = this._claimFinalDeliveryPhase(input.laneHandle);
          return finalDeliveryPhase !== null;
        },
        // The Run owner, not delivery, settles every execution error. Final
        // delivery errors remain separately handled by messageDelivery.
        propagateExecutionErrors: true,
        runId: input.runId,
        onEvent: input.collect,
        execution: async (onProgress, onAnswerDelta, abandonAttempt) => {
          const initialProvider = this._executionKind();
          const router = createSurfaceNeutralProviderRouter<RouteableBotKind>({
            db: this.db, surfaceIdentity: this.surfaceIdentity, initialProvider,
            providerChain: input.routing?.providers ?? [initialProvider],
            isProviderAvailable: provider => provider === initialProvider && input.requireBoundProviderSession
              ? true : input.routing?.available(provider) ?? provider === initialProvider,
            engineForProvider: provider => {
              actualProvider = provider;
              const engine = provider === initialProvider ? this : input.routing!.engineForProvider(provider);
              return {
                executeSurfaceNeutralTurn: turn => engine.executePromptAsync(
                  turn.prompt, turn.freshProviderSession ? null : provider === initialProvider ? input.sessionId
                    : lookupEngineProviderSession(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey: input.chatKey }, provider),
                  input.chatId, {
                    message_thread_id: input.threadId,
                    onAnswerDelta: supportsProvisionalAnswers(provider) ? onAnswerDelta : undefined,
                    suppressTransientRetry: turn.suppressTransientRetry,
                    reconciliation: turn.reconciliation,
                    executionCapacityClaim: input.executionCapacityClaim,
                    executionMode: input.executionMode,
                    verificationOnly: input.verificationOnly,
                    requireBoundProviderSession: turn.requireBoundProviderSession,
                  }, onProgress, input.attachments, turn.eventContext, input.runId, turn.collect, input.chatKey, input.laneHandle,
                ),
              };
            },
          });
          result = await router.executeSurfaceNeutralTurn({
            prompt: input.providerPrompt ?? input.prompt, sessionId: input.sessionId,
            chatId: input.chatId, chatKey: input.chatKey, laneHandle: input.laneHandle,
            runId: input.runId, eventContext: input.eventContext!, collect: input.collect,
            attachments: input.attachments, executionCapacityClaim: input.executionCapacityClaim,
            requireBoundProviderSession: input.requireBoundProviderSession,
            suppressTransientRetry: input.suppressTransientRetry,
            beforeProviderRecovery: abandonAttempt,
            mayContinueRecovery: () => !this.laneCoordinator.isAborted(this._executionLane(input.chatKey))
              && !this.laneCoordinator.hasCancellation(this._executionLane(input.chatKey)) && this.db.ownsLock(input.laneHandle),
            onProviderCapacity: input.onProviderCapacity,
            onProviderRecoveryDecision: input.onProviderRecoveryDecision,
          });
          return result;
        },
        afterFinalDelivery: () => {
          if (!result) throw new Error("missing staged CLI result at final delivery");
          input.commitDeliveredResult(result, actualProvider);
        },
      });
      const staged = result as StagedCliResult | null;
      if (delivered) return staged;
      return staged !== null && staged.stopReason === "cancelled" ? staged : null;
    } finally {
      this._releaseFinalDeliveryPhase(input.laneHandle, finalDeliveryPhase);
    }
  }

  /** Links admission receipts to their Run and settles them once the Run is terminal. */
  private _correlateEventReceipts(keys: string[], runId: string): void {
    for (const key of keys) {
      const receiptId = Number(key.slice(EVENT_RECEIPT_CORRELATION_PREFIX.length));
      if (!Number.isSafeInteger(receiptId)) continue;
      this.db.linkEventReceiptRun(receiptId, runId);
      const status = this.db.getRun(runId)?.status;
      if (status === "done") this.db.finishEventReceipt(receiptId, { status: "completed", result_reference: runId });
      else if (status === "failed") this.db.finishEventReceipt(receiptId, { status: "failed", result_reference: runId });
      else if (status === "cancelled") this.db.finishEventReceipt(receiptId, { status: "cancelled", result_reference: runId });
    }
  }

  /** Mechanical owner notice when the provider hit the automatic-continuation cap (#1084). Cleared only after it was sent. */
  private async _deliverContinuationLimitNotice(chatKey: string, chatId: number | string, threadId: number | string | undefined): Promise<void> {
    try {
      if (!peekContinuationLimitNotice(this.db, this.surfaceIdentity, chatKey)) return;
      await sendSurfaceMessage({
        client: this.client,
        kind: this._deliveryKind(),
        chatId,
        body: {
          text: "Automatic continuation stopped after 20 consecutive follow-ups. Your conversation and the work done so far are kept. Send a message to continue.",
          message_thread_id: threadId,
        },
      });
      clearContinuationLimitNotice(this.db, this.surfaceIdentity, chatKey);
    } catch (error) {
      console.error(`[${this.kind}] continuation limit notice failed`, error);
    }
  }

  private _correlateRunContinuations(keys: string[], runId: string, claimantToken?: string): void {
    for (const key of keys) {
      const continuationId = key.slice(RUN_CONTINUATION_PREFIX.length);
      if (!continuationId) continue;
      const wake = listRunContinuations(this.db, this.surfaceIdentity).find(item => item.id === continuationId);
      if (!wake || wake.successorRunId !== runId || !claimantToken || wake.claimToken !== claimantToken) continue;
      const disposition = ordinarySuccessorDisposition(this.db, wake);
      if (disposition) settleRunContinuation(this.db, continuationId, disposition.outcome, disposition.error, Date.now(), claimantToken);
    }
  }

  private _linkScheduledOccurrences(scheduledOccurrenceKeys: string[], runId: string, claimantToken?: string): void {
    if (scheduledOccurrenceKeys.length === 0) return;
    if (!this.db.getRun(runId)) return;
    for (const occurrenceKey of scheduledOccurrenceKeys) {
      // Surface admission receipts (#943) travel through the same durable
      // queue correlation as scheduled occurrences; they link to the receipt
      // row rather than the scheduled-occurrence table.
      if (occurrenceKey.startsWith(EVENT_RECEIPT_CORRELATION_PREFIX)) {
        this._correlateEventReceipts([occurrenceKey], runId);
        continue;
      }
      if (occurrenceKey.startsWith(RUN_CONTINUATION_PREFIX)) {
        this._correlateRunContinuations([occurrenceKey], runId, claimantToken);
        continue;
      }
      if (!linkScheduledOccurrenceRun(this.db, occurrenceKey, runId)) {
        throw new Error(`scheduled occurrence correlation unavailable: ${occurrenceKey}`);
      }
    }
  }

  private _createEventContext(chatId: number | string, chatKey: string, threadId: number | string | undefined, laneHandle: ExecutionLaneHandle, existingRunId?: string): {
    runId: string;
    eventContext: CliOptions["eventContext"];
    collect: (e: BridgeEvent) => void;
    admitRun: (ids: readonly number[]) => void;
    finalize: () => void;
    finalizeRun: (fallback?: { status: "failed" | "cancelled"; reason: string }, suppressCompletion?: boolean) => void;
    events: BridgeEvent[];
  } {
    const runId = existingRunId ?? randomUUID();
    const eventContext = {
      runId,
      bot: this._executionKind(),
      chatId: String(chatId),
      chatKey,
      threadId: threadId != null ? String(threadId) : undefined,
      serviceId: laneHandle.serviceId,
      acquisitionId: laneHandle.acquisitionId,
    };
    const events: BridgeEvent[] = [];
    const store = new EventStore(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, existingRunId);

    const collect = (e: BridgeEvent) => {
      events.push(e);
      if (e.type === "run.completed") {
        store.queueCompleted(e);
      } else {
        store.collect(e);
      }
    };
    const finalize = () => store.finalize();
    const finalizeRun = (fallback?: { status: "failed" | "cancelled"; reason: string }, suppressCompletion = false) =>
      store.finalizeRun(runId, fallback, suppressCompletion);
    const admitRun = (ids: readonly number[]) => store.admitRun(runId, chatKey, this._executionKind(), { handle: laneHandle, ids });
    return { runId, eventContext, collect, admitRun, finalize, finalizeRun, events };
  }

  private _discardPendingMessages(chatKey: string): void {
    this.discardPendingMessages(chatKey);
  }

  /** Core-owned atomic queue retirement used by every surface's Stop path. */
  discardPendingMessages(
    chatKey: string,
    beforeDiscard?: () => void,
    afterDiscard?: (pending: DiscardedPendingMessage[]) => void,
  ): DiscardedPendingMessage[] {
    return BridgeEngine.discardPendingMessages(this.db, this.surfaceIdentity, chatKey, beforeDiscard, afterDiscard);
  }

  /** The same queue/receipt retirement operation also serves detached ACP Stop.
   * No adapter may substitute raw queue deletion for these durable transitions. */
  static discardPendingMessages(
    db: BridgeDb, surfaceIdentity: string, chatKey: string,
    beforeDiscard?: () => void,
    afterDiscard?: (pending: DiscardedPendingMessage[]) => void,
  ): DiscardedPendingMessage[] {
    const pending = db.runInImmediateTransaction(() => {
      beforeDiscard?.();
      const rows = db.discardPendingMsgs(surfaceIdentity, chatKey);
      for (const queued of rows) {
        if (queued.scheduledOccurrenceKey) {
          if (queued.scheduledOccurrenceKey.startsWith(RUN_CONTINUATION_PREFIX)) {
            const continuationId = queued.scheduledOccurrenceKey.slice(RUN_CONTINUATION_PREFIX.length);
            cancelPendingRunContinuation(db, continuationId, "continuation cancelled while queued");
          } else if (queued.scheduledOccurrenceKey.startsWith(EVENT_RECEIPT_CORRELATION_PREFIX)) {
            const receiptId = Number(queued.scheduledOccurrenceKey.slice(EVENT_RECEIPT_CORRELATION_PREFIX.length));
            if (Number.isSafeInteger(receiptId)) {
              db.finishEventReceipt(receiptId, { status: "cancelled", error_class: "cancelled_while_queued" });
            }
          } else if (queued.scheduledOccurrenceKey.startsWith(SCHEDULED_OCCURRENCE_PREFIX)) {
            markScheduledOccurrenceFailed(db, queued.scheduledOccurrenceKey, "cancelled_while_queued");
          }
        }
      }
      afterDiscard?.(rows);
      return rows;
    });
    for (const queued of pending) deleteQueuedAttachments(queued.attachments);
    return pending;
  }

  /**
   * Issue #748: when a live ACP turn advertised and was qualified for
   * mid-turn steering, inject the augmenting message into it directly
   * instead of the existing kill+restart+coalesce dance. Loops so that any
   * further augment arriving while an earlier steering RPC is in flight —
   * which dedupes onto this same `_cancelLane` call rather than starting
   * its own — still gets steered, in arrival order, into the same live
   * turn: each iteration re-claims whatever is newly queued and steers it
   * before checking again. Returns true only once the queue has been fully
   * drained via steering with at least one successful injection; the caller
   * must fall through to the existing fallback for every other outcome
   * (nothing to steer, an unsteerable batch, or an escalation), including a
   * failed/errored/anomalous steering attempt for whatever remains queued.
   * Only ever called for `record.mode === "augment"` with no final-delivery
   * phase active, matching the one case the existing cancel path itself
   * defers for un-steered augments.
   */
  private async _trySteerAugment(chatKey: string, executionLane: string, record: LaneCancellation): Promise<boolean> {
    const steer = this.laneCoordinator.getSteerHandle(executionLane);
    const augmentedTask = this.laneCoordinator.getAugmentedTask(executionLane);
    if (!steer || !augmentedTask) return false;
    const handle = getActiveLaneHandle(executionLane);
    if (!handle) return false;

    // claimPendingMsgs also returns rows already self-claimed under this
    // exact handle — including the currently running turn's own prompt row
    // (augmentedTask.activeRowIds). Steering never kills the live turn, so
    // only the newly queued augmenting message(s) get injected; the running
    // turn already has its own prompt as live context and completes/claims
    // its own row through its own normal path, not this one.
    const activeIds = new Set(augmentedTask.activeRowIds ?? []);
    let injectedAtLeastOnce = false;

    for (;;) {
      const allClaimed = this.db.claimPendingMsgs(handle);
      const augmentingRows = allClaimed.filter((row) => !activeIds.has(row.id));
      if (augmentingRows.length === 0) {
        // Nothing left to steer. If we already delivered at least one round
        // this call, the whole queue was drained via steering — no
        // kill+restart needed at all. `_cancelLane`'s dedup kept this call
        // the sole owner of `record` for its whole duration, so any augment
        // that arrived mid-loop was necessarily claimed by an earlier
        // iteration here rather than starting its own `_cancelLane`.
        if (injectedAtLeastOnce) this.laneCoordinator.clearCancellation(executionLane, record);
        return injectedAtLeastOnce;
      }
      const attachments = augmentingRows.flatMap((row) => row.attachments);
      if (attachments.length > 0) {
        // Steering only carries text today; a pending attachment needs the
        // full session/invocation pipeline, so defer to the existing
        // fallback for this (and only this) batch rather than silently
        // dropping a file the user attached. Earlier successfully-injected
        // rounds are already delivered and gone; unaffected.
        for (const row of augmentingRows) this.db.releasePendingClaim(handle, row.id);
        return false;
      }
      const mergedPrompt = augmentingRows.map((row) => row.prompt).join("\n\n");

      if (record.mode !== "augment") {
        // Escalated to interrupt/stop before this round's steering request
        // was even sent. Never send it — fall back for what's left.
        for (const row of augmentingRows) this.db.releasePendingClaim(handle, row.id);
        return false;
      }

      let outcome: { outcome: string } | null = null;
      try {
        outcome = await steer(mergedPrompt);
      } catch (error) {
        console.warn(`[${this.kind}] ACP steering request failed on lane ${executionLane}, falling back to cancel+restart`, error);
      }

      if (outcome?.outcome === "injected") {
        // The provider has irreversibly consumed this exact text. Persist
        // its accepted user turns before removing queue rows, even if /stop
        // escalated while the RPC was in flight or the lane lease expired.
        const ownerKey = this._conversationOwnerKey();
        const provenance = { surfaceIdentity: this.surfaceIdentity, ...(ownerKey ? { ownerKey } : {}) };
        let continuedOwnership = false;
        try {
          const retained = this.db.retainInjectedPendingMsgs(
            handle,
            augmentingRows.map((row) => ({ id: row.id, prompt: row.prompt, createdAt: row.createdAt })),
            this.kind,
            provenance,
            augmentedTask.historyRecorded ? undefined : augmentedTask.prompt,
          );
          continuedOwnership = retained.continuedOwnership;
          if (retained.originalRecorded) augmentedTask.historyRecorded = true;
        } catch (error) {
          // SQLite may reject the history write (e.g. disk exhaustion). The
          // provider cannot be rolled back: fail closed against replay, then
          // surface the lost evidence rather than submitting it twice.
          console.error(`[${this.kind}] injected steering history commit failed; retiring delivered rows without replay`, error);
          for (const row of augmentingRows) this.db.deletePendingMsg(row.id);
          deleteQueuedAttachments(attachments);
          return false;
        }
        deleteQueuedAttachments(attachments);
        if (!continuedOwnership || record.mode !== "augment") return false;
        injectedAtLeastOnce = true;
        continue;
      }

      if (record.mode !== "augment") {
        // The steering RPC failed or was inconclusive and an interrupt/stop
        // won the race. Preserve the ordinary cancellation/discard behavior.
        for (const row of augmentingRows) this.db.releasePendingClaim(handle, row.id);
        return false;
      }

      if (outcome?.outcome === "startedNewTurn") {
        // The agent violated the promptRequired opt-in and may have already
        // started a detached, Bridge-unowned turn with this exact content.
        // Falling back to the normal cancel+restart path would resubmit the
        // same content and risk duplicate trusted side effects — exactly
        // what blocked the earlier Codex draft of this issue. Never do
        // that: escalate to the same stop-equivalent fence a real /stop
        // uses (kills the tracked process, discards every pending row —
        // including this batch — without restarting) instead of returning
        // control to the normal augment fallback below.
        console.error(`[${this.kind}] ACP steering returned "startedNewTurn" despite the promptRequired opt-in on lane ${executionLane}; a detached turn may already be running. Refusing to auto-resubmit — fencing the lane instead of falling back to cancel+restart.`);
        record.mode = "stop";
        this._installStopFence(chatKey, executionLane);
        return false;
      }

      // "promptRequired": the turn had already settled naturally. Bridge
      // keeps ownership of this batch and falls back to the existing safe
      // path for it.
      for (const row of augmentingRows) this.db.releasePendingClaim(handle, row.id);
      return false;
    }
  }

  private _cancelLane(chatKey: string, mode: "augment" | "interrupt" | "stop"): Promise<void> {
    const executionLane = this._executionLane(chatKey);
    const existing = this.laneCoordinator.getCancellation(executionLane);
    if (existing) {
      if (mode === "stop" && existing.mode !== "stop") {
        existing.mode = "stop";
        this._installStopFence(chatKey, executionLane);
      }
      return existing.promise;
    }

    const record = { mode, promise: Promise.resolve() } as LaneCancellation;
    if (mode === "stop") this._installStopFence(chatKey, executionLane);
    this.laneCoordinator.setCancellation(executionLane, record);

    const operation = (async () => {
      const finalDelivery = this.laneCoordinator.getFinalDelivery(executionLane);
      if (record.mode === "augment" && !finalDelivery && await this._trySteerAugment(chatKey, executionLane, record)) {
        return;
      }
      if (finalDelivery && record.mode === "augment") {
        await finalDelivery.promise;
        if (record.mode === "augment") return;
      }
      if (finalDelivery && record.mode !== "stop") await finalDelivery.promise;
      if (record.mode !== "stop") {
        this.laneCoordinator.markResetting(executionLane);
        this.laneCoordinator.markAborted(executionLane);
      }
      let handle: ExecutionLaneHandle | null = null;
      try {
        if (record.mode === "stop") this._discardPendingMessages(chatKey);
        handle = await abortExecutionAndWait(executionLane);
        this.laneCoordinator.clearAborted(executionLane);
        this.laneCoordinator.clearResetting(executionLane);
        const activeDrainer = this.laneCoordinator.getDrainer(executionLane);
        if (activeDrainer && record.mode !== "augment") await activeDrainer.promise;
        if (record.mode === "augment") await new Promise<void>((resolve) => setImmediate(resolve));
        if (activeDrainer) await activeDrainer.promise;
        if (record.mode === "augment") this.laneCoordinator.markAugmentTransferred(executionLane);
        this.laneCoordinator.clearCancellation(executionLane, record);
        if (handle) await this._drainQueueAndUnlock(handle, undefined, 0, false, record.mode === "augment");
        if (!this.laneCoordinator.hasCancellation(executionLane)) this.laneCoordinator.clearAugmentedTask(executionLane);
      } finally {
        if (this.laneCoordinator.getCancellation(executionLane) === record) {
          this.laneCoordinator.clearAborted(executionLane);
          this.laneCoordinator.clearResetting(executionLane);
          this.laneCoordinator.clearCancellation(executionLane);
        }
        if (handle && !this.laneCoordinator.hasCancellation(executionLane) && this.db.ownsLock(handle)) this.db.unlock(handle);
      }
    })().finally(() => {
      if (this.laneCoordinator.getCancellation(executionLane) === record) {
        this.laneCoordinator.clearAborted(executionLane);
        this.laneCoordinator.clearResetting(executionLane);
        this.laneCoordinator.clearCancellation(executionLane);
      }
    });

    record.promise = operation;
    return record.promise;
  }

  private _installStopFence(chatKey: string, executionLane: string): void {
    this.laneCoordinator.markResetting(executionLane);
    this.laneCoordinator.markAborted(executionLane);
    // A genuine /stop is the only signal that must synchronously abort every
    // open pre-provider ingress scope (voice download/transcription, etc.)
    // on this lane. Non-stop busy-mode fencing (augment/interrupt) must not.
    this.laneCoordinator.abortPreProviderIngress(executionLane);
    this._discardPendingMessages(chatKey);
  }

  private _canPublish(handle: ExecutionLaneHandle): boolean {
    return !this.laneCoordinator.isAborted(this._executionLane(handle.chatKey)) && this.db.ownsLock(handle);
  }

  /**
   * Generic terminal-attempt cleanup boundary (issue #741): once a provider
   * attempt is terminal without delivery/settlement authority — whether it
   * returned a graceful ACP cancellation, was killed/aborted by a hard
   * `/stop`, lost its execution lease to fencing, or threw from any other
   * hard-abort ACP/native path — its Run-owned output directory must be
   * best-effort removed immediately rather than left for the periodic
   * sweeper. Failure here is contained: it is logged, never rethrown, and
   * never restores publish/delivery authority.
   */
  private async _cleanTerminalOutputDir(outDir: string, reason: string): Promise<void> {
    try {
      await cleanOutputDir(outDir);
    } catch (error) {
      console.warn(`[${this.kind}] failed to clean output after ${reason}`, error);
    }
  }

  private async _drainQueueAndUnlock(handle: ExecutionLaneHandle, initial?: PendingMessage, recoveryAttempt = 0, lifecycleAlreadyManaged = false, coalesce = false, augmentation?: AugmentedTask, activeContinuationId?: string, capacityClaimToken?: string): Promise<void> {
    const executionLane = this._executionLane(handle.chatKey);
    const existing = this.laneCoordinator.getDrainer(executionLane);
    if (existing) return existing.promise;

    const record = { promise: Promise.resolve() } as LaneDrainer;
    const operation = this._drainQueueAndUnlockOwned(handle, initial, recoveryAttempt, lifecycleAlreadyManaged, coalesce, augmentation, activeContinuationId, capacityClaimToken);
    record.promise = operation.finally(() => {
      this.laneCoordinator.clearDrainer(executionLane, record);
    });
    this.laneCoordinator.setDrainer(executionLane, record);
    return record.promise;
  }

  private _claimFinalDeliveryPhase(handle: ExecutionLaneHandle): FinalDeliveryPhase | null {
    const executionLane = this._executionLane(handle.chatKey);
    if (this.laneCoordinator.isAborted(executionLane) || this.laneCoordinator.hasFinalDelivery(executionLane)) return null;
    try {
      this._runWithFence(handle, () => undefined);
    } catch (error) {
      if (error instanceof LostExecutionLeaseError) return null;
      throw error;
    }

    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    const phase = { promise, release };
    this.laneCoordinator.setFinalDelivery(executionLane, phase);
    return phase;
  }

  private _releaseFinalDeliveryPhase(handle: ExecutionLaneHandle, phase: FinalDeliveryPhase | null): void {
    if (!phase) return;
    const executionLane = this._executionLane(handle.chatKey);
    if (this.laneCoordinator.getFinalDelivery(executionLane) !== phase) return;
    this.laneCoordinator.clearFinalDelivery(executionLane, phase);
    phase.release();
  }

  private async _drainQueueAndUnlockOwned(
    handle: ExecutionLaneHandle,
    initial: PendingMessage | undefined,
    recoveryAttempt: number,
    lifecycleAlreadyManaged: boolean,
    coalesce: boolean,
    augmentation?: AugmentedTask,
    activeContinuationId?: string,
    capacityClaimToken?: string,
  ): Promise<void> {
    const chatKey = handle.chatKey;
    const executionLane = this._executionLane(chatKey);
    if (hasPendingCapacityWait(this.db, this.surfaceIdentity, chatKey, activeContinuationId)) {
      if (this.db.ownsLock(handle)) this.db.unlock(handle);
      return;
    }
    const scheduled = this.queueRecoveryTimers.get(chatKey);
    if (scheduled) {
      clearTimeout(scheduled);
      this.queueRecoveryTimers.delete(chatKey);
    }
    let nextPending = initial;
    for (;;) {
      const capacityWait = activeContinuationId
        ? listRunContinuations(this.db, this.surfaceIdentity).find((item) => item.id === activeContinuationId)
        : undefined;
      if (activeContinuationId && (!capacityWait?.capacityWait || capacityWait.state !== "claimed" ||
          !capacityClaimToken || capacityWait.claimToken !== capacityClaimToken || capacityWait.chatKey !== chatKey ||
          !capacityWait.retainedPendingMessageIds?.length)) {
        if (this.db.ownsLock(handle)) this.db.unlock(handle);
        return;
      }
      const claimed: PendingMessage[] = nextPending ? [nextPending] : (capacityWait
        ? this.db.claimPendingMsgs(handle, capacityWait.retainedPendingMessageIds)
        : coalesce ? this.db.claimPendingMsgs(handle) : (() => {
        const one = this.db.claimNextPendingMsg(handle);
        return one ? [one] : [];
      })());
      // A recovered claim is not execution authority for an admitted receipt.
      // Reconcile terminal evidence before combining it with new queued work.
      if (this.surfaceIdentity !== "acp:outward") {
        const linked = claimed.flatMap(row => {
          const runId = this.db.getPendingRunLink(handle, row.id);
          return runId ? [{ row, runId }] : [];
        });
        if (linked.length) {
          nextPending = undefined;
          try {
            const retired = this.db.runInImmediateTransaction(() => {
              if (!this.db.ownsLock(handle)) throw new LostExecutionLeaseError();
              const result: typeof linked = [];
              for (const entry of linked) {
                const run = this.db.getRun(entry.runId);
                if (run?.surface_identity === handle.surface && run.chat_id === chatKey && run.status === "running") continue;
                if (!this.db.completePendingMsg(handle, entry.row.id)) throw new LostExecutionLeaseError();
                result.push(entry);
              }
              for (const row of claimed) this.db.releasePendingClaim(handle, row.id);
              return result;
            });
            for (const { row, runId } of retired) {
              deleteQueuedAttachments(row.attachments);
              const run = this.db.getRun(runId);
              if (run?.surface_identity !== handle.surface || run.chat_id !== chatKey || run.status !== "done") {
                await this.sendText(row.chatId, {
                  text: "A previously admitted request was interrupted or failed. Its outcome cannot be safely retried automatically. Inspect prior results before repeating work.",
                  message_thread_id: row.threadId ?? undefined,
                }).catch(() => undefined);
              }
            }
            if (retired.length !== linked.length || activeContinuationId) {
              if (this.db.ownsLock(handle)) this.db.unlock(handle);
              // A linked Run still awaits containment/terminal reconciliation.
              // Recheck on the existing durable recovery cadence, not by replay.
              if (!activeContinuationId && retired.length !== linked.length) this._scheduleDurableQueueRecovery(chatKey);
              return;
            }
            continue;
          } catch (error) {
            for (const row of claimed) this.db.releasePendingClaim(handle, row.id);
            if (this.db.ownsLock(handle)) this.db.unlock(handle);
            console.error(`[${this.kind}] admitted queue recovery failed`, error);
            this._scheduleQueueRecovery(chatKey, recoveryAttempt + 1);
            return;
          }
        }
      }
      const next = claimed.length === 0 ? null : claimed.length === 1 && !augmentation ? {
        ...claimed[0],
      } : {
        ...claimed[0],
        prompt: [...(augmentation ? [augmentation.prompt] : []), ...claimed.map((row) => row.prompt)].join("\n\n"),
        attachments: [...(augmentation?.attachments ?? []), ...claimed.flatMap((row) => row.attachments)],
        pendingIds: claimed.map((row) => row.id),
        scheduledOccurrenceKeys: [...new Set(claimed.map((row) => row.scheduledOccurrenceKey).filter((key): key is string => Boolean(key)))],
      };
      nextPending = undefined;
      if (!next) {
        if (activeContinuationId) {
          if (this.db.ownsLock(handle)) this.db.unlock(handle);
          return;
        }
        if (this.db.pendingMsgCount(this.surfaceIdentity, chatKey) > 0) return;
        if (this.db.unlockIfQueueEmpty(handle)) {
          if (!this.laneCoordinator.hasCancellation(executionLane)) this.laneCoordinator.clearAugmentedTask(executionLane);
          return;
        }
        if (!this.db.ownsLock(handle)) return;
        continue;
      }
      try {
        let capacityContinuation: PendingMessage["capacityContinuation"];
        if (activeContinuationId) {
          const wait = listRunContinuations(this.db, this.surfaceIdentity).find((item) => item.id === activeContinuationId);
          const ids = next.pendingIds ?? [next.id];
          if (!wait?.capacityWait || wait.state !== "claimed" || !capacityClaimToken || wait.claimToken !== capacityClaimToken || wait.chatKey !== chatKey ||
              !wait.retainedPendingMessageIds?.length || ids.length !== wait.retainedPendingMessageIds.length ||
              ids.some((id) => !wait.retainedPendingMessageIds!.includes(id))) {
            throw new Error("capacity continuation does not own the claimed queue messages");
          }
          capacityContinuation = { id: wait.id, claimToken: wait.claimToken };
        }
        const message = { ...next, laneHandle: handle, laneLifecycleManaged: lifecycleAlreadyManaged, capacityContinuation };
        const outcome = this.queuedMessageHandler
          ? await this.queuedMessageHandler(message)
          : await this.executeClaimedMessage(message);
        if (outcome === "settled") {
          if (this.db.ownsLock(handle)) this.db.unlock(handle);
          return;
        }
        if (outcome === "fenced") {
          for (const id of next.pendingIds ?? [next.id]) this.db.releasePendingClaim(handle, id);
          return;
        }
        if (outcome === "deferred") {
          for (const id of next.pendingIds ?? [next.id]) this.db.releasePendingClaim(handle, id);
          this.db.unlock(handle);
          if (!hasPendingCapacityWait(this.db, this.surfaceIdentity, chatKey)) {
            this._scheduleQueueRecovery(chatKey, recoveryAttempt + 1);
          }
          return;
        }
        if (outcome !== "committed") {
          for (const id of next.pendingIds ?? [next.id]) this.db.releasePendingClaim(handle, id);
          this.db.unlock(handle);
          if (this.laneCoordinator.isAborted(executionLane) || this.laneCoordinator.hasCancellation(executionLane)) return;
          this._scheduleQueueRecovery(chatKey, recoveryAttempt + 1);
          return;
        }
        // Core execution may have retired these exact receipts in the
        // terminal transaction. A transport-only handler still returns
        // committed with its claim intact for the drainer to retire.
        if (!this.db.ownsLock(handle) || this.laneCoordinator.isAborted(executionLane)) return;
        if (this.db.hasAnyPendingMessageId(this.surfaceIdentity, chatKey, next.pendingIds ?? [next.id]) &&
            !(next.pendingIds ? this.db.completePendingMsgs(handle, next.pendingIds) : this.db.completePendingMsg(handle, next.id))) {
          if (this.db.ownsLock(handle)) this.db.unlock(handle);
          return;
        }
        deleteQueuedAttachments(next.attachments);
        if (activeContinuationId) {
          if (this.db.ownsLock(handle)) this.db.unlock(handle);
          return;
        }
      } catch (error) {
        for (const id of next.pendingIds ?? [next.id]) this.db.releasePendingClaim(handle, id);
        this.db.unlock(handle);
        console.error(`[${this.kind}] queued handoff failed`, error);
        this._scheduleQueueRecovery(chatKey, recoveryAttempt + 1);
        return;
      }
    }
  }

  private _scheduleQueueRecovery(chatKey: string, attempt: number): void {
    if (hasPendingCapacityWait(this.db, this.surfaceIdentity, chatKey)) return;
    if (attempt > 3 || this.queueRecoveryTimers.has(chatKey)) return;
    const timer = setTimeout(() => {
      this.queueRecoveryTimers.delete(chatKey);
      try {
        const handle = this._acquireLane(chatKey);
        if (!handle) return;
        void this._drainQueueAndUnlock(handle, undefined, attempt).catch((error) =>
          console.error(`[${this.kind}] queue recovery failed chatKey=${chatKey}`, error)
        );
      } catch (error) {
        console.error(`[${this.kind}] queue recovery could not acquire lane chatKey=${chatKey}`, error);
      }
    }, Math.min(1_000, 100 * (2 ** (attempt - 1))));
    timer.unref();
    this.queueRecoveryTimers.set(chatKey, timer);
  }

  private _scheduleDurableQueueRecovery(chatKey: string): void {
    scheduleDurableQueueRecovery(
      this.db,
      this.surfaceIdentity,
      chatKey,
      this.db.lockHeartbeatMs,
      async () => {
        if (!this.db.raw.open) return true;
        if (this.db.pendingMsgCount(this.surfaceIdentity, chatKey) === 0) {
          this._announceInterrupted(this.db.recoverLane(this.surfaceIdentity, chatKey));
          return !this.db.heldLaneKeys(this.surfaceIdentity).includes(chatKey);
        }
        const handle = this._acquireLane(chatKey);
        if (!handle) return false;
        try {
          await this._drainQueueAndUnlock(
            handle,
            undefined,
            0,
            false,
            this.opts.busyMessageMode === "augment",
          );
        } catch (error) {
          console.error(`[${this.kind}] durable queue recovery failed chatKey=${chatKey}`, error);
        }
        // Durable lease recovery owns liveness only until this process acquires
        // the fenced lane. Provider/drainer failures remain governed by the
        // existing bounded short-retry policy above.
        return true;
      },
    );
  }

  async executeClaimedMessage(next: PendingMessage, routing?: InteractiveProviderRouting): Promise<ExecutionOutcome> {
    if (!next.laneHandle) throw new Error("claimed message requires its acquisition handle");
    const chatKey = next.chatKey;
    if ((next.scheduledOccurrenceKeys ?? [next.scheduledOccurrenceKey]).includes(BTW_PENDING_OCCURRENCE_KEY)) {
      try {
        await this._executeBtwClaimed(next.prompt, next.chatId, chatKey, next.threadId ?? undefined);
        return "committed";
      } catch (error) {
        if (error instanceof ProviderExecutionCapacityError) {
          await this._notifyExecutionCapacityOnce(next.id, next.chatId, next.threadId ?? undefined);
          this._scheduleDurableQueueRecovery(chatKey);
          return "deferred";
        }
        // A side question failure is answered in place; it never drives a
        // provider switch for the conversation.
        const userText = toUserMessage(error instanceof Error ? error : new Error(String(error)));
        await this.sendText(next.chatId, { text: `Error: ${userText}`, message_thread_id: next.threadId ?? undefined });
        return "committed";
      }
    }
    if (this.opts.busyMessageMode === "augment") {
      this.laneCoordinator.setAugmentedTask(this._executionLane(chatKey), {
        prompt: next.prompt,
        attachments: [...next.attachments],
        activeRowIds: next.pendingIds ?? [next.id],
      });
    }
    const hookCtx: HookContext = { chatId: next.chatId, chatKey, threadId: next.threadId ?? undefined, userId: next.userId ?? undefined };
    const ordinaryId = next.scheduledOccurrenceKey?.startsWith(RUN_CONTINUATION_PREFIX)
      ? next.scheduledOccurrenceKey.slice(RUN_CONTINUATION_PREFIX.length) : undefined;
    const wake = ordinaryId ? listRunContinuations(this.db, this.surfaceIdentity).find(item => item.id === ordinaryId) : undefined;
    const token = wake?.queuedClaim?.messageId === next.id ? wake.queuedClaim.token : undefined;
    if (ordinaryId) {
      // A previous owner may have committed the Run but died before retiring
      // its queue row. The linked Run is evidence, never a replay instruction.
      if (!wake || !token || token !== wake.claimToken || wake.state !== "claimed") return "committed";
      if (wake.successorRunId) {
        const disposition = ordinarySuccessorDisposition(this.db, wake);
        if (disposition) {
          settleRunContinuation(this.db, wake.id, disposition.outcome, disposition.error, Date.now(), token);
          return "committed";
        }
        if (this.db.getRun(wake.successorRunId)?.status === "running") return "deferred";
        settleRunContinuation(this.db, wake.id, "failed", "successor Run unavailable; inspect before resuming", Date.now(), token);
        return "committed";
      }
      if (!ordinaryContinuationAdmission(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, ordinaryId, token, next.id)) {
        settleRunContinuation(this.db, wake.id, Date.parse(wake.expiresAt) <= Date.now() ? "expired" : "failed",
          "ordinary continuation authority lost", Date.now(), token);
        return "committed";
      }
    }
    return this._executeAndSend({
      rawPrompt: next.prompt, chatId: next.chatId, chatKey, chatType: next.chatType,
      threadId: next.threadId ?? undefined, userId: next.userId ?? undefined, hookCtx, attachments: next.attachments,
      laneHandle: next.laneHandle, drainOnCompletion: false, manageLifecycle: !next.laneLifecycleManaged,
      claimedPendingIds: next.pendingIds ?? [next.id],
      scheduledOccurrenceKeys: next.scheduledOccurrenceKeys ?? (next.scheduledOccurrenceKey ? [next.scheduledOccurrenceKey] : []),
      executionMode: wake?.rolloutProvenance ? "safe" : undefined, verificationOnly: Boolean(wake?.rolloutProvenance),
      capacityContinuation: next.capacityContinuation, ordinaryClaimToken: token, routing,
    });
  }

  private _assertLaneOwned(handle: ExecutionLaneHandle): void {
    if (this.laneCoordinator.isAborted(this._executionLane(handle.chatKey)) || !this.db.ownsLock(handle)) {
      throw new LostExecutionLeaseError();
    }
  }

  private _renewLaneOrThrow(handle: ExecutionLaneHandle): void {
    if (this.laneCoordinator.isAborted(this._executionLane(handle.chatKey)) || !this.db.heartbeatLock(handle)) {
      throw new LostExecutionLeaseError();
    }
  }

  private _stageResultState(result: CliResult): StagedCliResult {
    return { ...result };
  }

  private _commitResultState(handle: ExecutionLaneHandle, prompt: string, result: StagedCliResult, runId: string | null = null, provider = this._executionKind()): void {
    const chatKey = handle.chatKey;
    this._runWithFence(handle, () => {
      if (result.sessionId && isRouteableKind(this.kind)) {
        persistEngineProviderSession(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, provider, result.sessionId, runId);
        if (result.nativeSessionMode === "fresh") clearHandoffRequired(this.db, this.surfaceIdentity, chatKey, provider);
      }
      if (isManagedBotKind(provider)) this.db.resetFailures({ surfaceIdentity: this.surfaceIdentity, chatKey }, provider);
      if (isRouteableKind(this.kind)) this._rememberTurn(chatKey, prompt, result.text,
        this.laneCoordinator.getAugmentedTask(this._executionLane(chatKey))?.historyRecorded === true, provider);
    });
  }

  private _runWithFence<T>(handle: ExecutionLaneHandle, operation: () => T): T {
    this._assertLaneOwned(handle);
    try {
      return this.db.runWithLockFence(handle, operation);
    } catch (error) {
      if (error instanceof ExecutionLockLostError) throw new LostExecutionLeaseError();
      throw error;
    }
  }

  private _discardAbandonedAttemptOutcome(laneHandle: ExecutionLaneHandle, runId: string | null): void {
    if (!runId) return;
    this._runWithFence(laneHandle, () => {
      if (this.db.getRun(runId)?.status !== "running") return;
      resetAbandonedRunDisposition(this.db, runId);
    });
  }

  private _executionLane(chatKey: string): string {
    return JSON.stringify([this.surfaceIdentity, chatKey]);
  }

  private _conversationOwnerKey(): string | null {
    return deriveConversationOwnerKey(this.surfaceIdentity, this.opts.allowedUserIds);
  }

  private _rememberTurn(chatKey: string, userPrompt: string, assistantText: string, userAlreadyRecorded = false, provider: string = this.kind): void {
    const ownerKey = this._conversationOwnerKey();
    const provenance = { surfaceIdentity: this.surfaceIdentity, ...(ownerKey ? { ownerKey } : {}) };
    try {
      this.db.runInTransaction(() => {
        if (!userAlreadyRecorded) this.db.addConvTurn(chatKey, "user", userPrompt, provider, provenance);
        this.db.addConvTurn(chatKey, "assistant", assistantText, provider, provenance);
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[${this.kind}] conversation-turn write failed chatKey=${chatKey}: ${reason}`);
      throw error;
    }
  }

  private _contextMode(chatKey: string, nativeSessionMode: "fresh" | "resume"): InvocationContextMode {
    if (nativeSessionMode === "resume") return "resume";
    const status = this.db.getConvStatus(chatKey, this.surfaceIdentity);
    return status.turnCount > 0 ? "fresh" : "fresh_without_history";
  }

  private _buildRecentContextPrompt(chatKey: string, prompt: string, contextMode: InvocationContextMode): string {
    if (contextMode !== "fresh") return prompt;
    const ctx = this.db.buildConvContext(chatKey, ENGINE_CONTEXT_MAX_CHARS, this.surfaceIdentity);
    return ctx ? `${ctx}${prompt}` : prompt;
  }

  private _buildContextAccess(chatKey: string, runId: string | null, executionKind: RouteableBotKind, chatId?: number | string, threadId?: number | string, laneHandle?: ExecutionLaneHandle, outcomeEligible = false, ordinaryWorkstreamId?: string): { prompt: string; continuationPrompt: string; env: Record<string, string> } | null {
    const dbPath = this.opts.fullConfig?.dbPath;
    const status = this.db.getConvStatus(chatKey, this.surfaceIdentity);
    const hasContext = !!dbPath && status.turnCount > 0;
    const commandPath = join(process.cwd(), "bin", "agent-bridge-context");
    const waitCommandPath = join(process.cwd(), "bin", "agent-bridge-wait");
    const outcomeCommandPath = join(process.cwd(), "bin", "agent-bridge-outcome");
    const canContinue = Boolean(dbPath && runId && this.kind !== "autonomous" && this.opts.allowRunContinuations !== false
      && (this.surfaceIdentity !== "acp:outward" || ordinaryWorkstreamId));
    const canOutcome = canContinue && outcomeEligible;
    const canScratch = Boolean(dbPath && runId && laneHandle);
    const routineWorkstreamId = canScratch && this.surfaceIdentity === "acp:outward" &&
      this.opts.outwardRoutineWorkstreamId === chatId ? this.opts.outwardRoutineWorkstreamId : undefined;
    const scratchCommandPath = join(process.cwd(), "bin", "agent-bridge-scratch");
    if (!hasContext && !canContinue && !canScratch) return null;
    const ownerKey = this._conversationOwnerKey();
    const contextPrompt = hasContext ? [
      "[Agent Bridge context]",
      "More retained conversation turns are available if needed:",
      '"$AGENT_BRIDGE_CONTEXT_COMMAND" --recent 20',
      '"$AGENT_BRIDGE_CONTEXT_COMMAND" --search "<terms>"',
      ...(ownerKey ? ['"$AGENT_BRIDGE_CONTEXT_COMMAND" --search "<terms>" --scope owner'] : []),
      "",
    ].join("\n") : "";
    // The legacy wait helper remains available to existing scripts, but only
    // the outcome command is advertised to eligible interactive Runs.
    const continuationPrompt = canContinue && !canOutcome ? [
      "[Agent Bridge continuation]",
      "If required bounded work is still pending and keeping this Run open is impractical, request a same-session continuation instead of promising to check later:",
      '"$AGENT_BRIDGE_WAIT_COMMAND" --after-seconds 60 --reason "<what to re-check>"',
      "Do not use continuation for user input/approval or unbounded monitoring.",
      "",
    ].join("\n") : "";
    const outcomePrompt = canOutcome ? [
      "[Agent Bridge outcome]",
      "Before ending this Run, you MUST call \"$AGENT_BRIDGE_OUTCOME_COMMAND\" exactly once with a final disposition of the original user intent:",
      "Before claiming complete, compare EVERY requested action in the original user intent with what was actually done and verified (including tests, review, merge, release or deployment if requested).",
      "Do not count plans, attempts, unverified claims, or ACP end_turn as completed work. If anything authorised remains, finish it, request bounded continue, or report a genuine blocker.",
      "  complete --evidence \"<verified outcome>\"  (all authorised work finished)",
      "  continue --after-seconds 60 --reason \"<remaining work and next action>\"  (work remains; bounded continuation is necessary)",
      "  continue --at \"<RFC 3339 time with Z or offset, up to 7 days ahead>\" --reason \"<what to re-check>\"  (unfinished work of this task must wake once later; not a new routine or recurring task)",
      "  blocked --reason \"<specific genuine blocker>\"  (user action/authority or an unresolvable obstacle is required)",
      "Prefer finishing work and bounded waits within this Run. Failed CI or a pending bounded operation is not itself a terminal blocker.",
      "A normal final response and ACP end_turn do not count as an objective outcome.",
      "",
    ].join("\n") : "";
    return {
      prompt: contextPrompt,
      continuationPrompt: continuationPrompt + outcomePrompt + (routineWorkstreamId
        ? "[Agent Bridge scheduled routines] This Workstream supports the scheduled-routines Skill. Create or change future routines only after explicit owner confirmation.\n\n" : ""),
      env: {
        ...((hasContext || canContinue || canScratch) ? {
          AGENT_BRIDGE_CONTEXT_DB: dbPath!,
          AGENT_BRIDGE_CHAT_KEY: chatKey,
          AGENT_BRIDGE_SURFACE_IDENTITY: this.surfaceIdentity,
          ...(ownerKey ? { AGENT_BRIDGE_OWNER_KEY: ownerKey } : {}),
          ...(routineWorkstreamId ? { AGENT_BRIDGE_ROUTINE_WORKSTREAM_ID: routineWorkstreamId } : {}),
        } : {}),
        ...(hasContext ? {
          AGENT_BRIDGE_CONTEXT_AVAILABLE: "1",
          AGENT_BRIDGE_CONTEXT_COMMAND: commandPath,
        } : {}),
        ...(canScratch ? {
          AGENT_BRIDGE_SCRATCH_COMMAND: scratchCommandPath,
          AGENT_BRIDGE_RUN_ID: runId!,
          AGENT_BRIDGE_PROVIDER: executionKind,
          AGENT_BRIDGE_LOCK_SERVICE_ID: laneHandle!.serviceId,
          AGENT_BRIDGE_LOCK_RUN_ID: laneHandle!.runId,
          AGENT_BRIDGE_LOCK_ACQUISITION_ID: laneHandle!.acquisitionId,
        } : {}),
        ...(canContinue ? {
          AGENT_BRIDGE_WAIT_COMMAND: waitCommandPath,
          AGENT_BRIDGE_RUN_ID: runId!,
          AGENT_BRIDGE_PROVIDER: executionKind,
          // Delivery is persisted here, at the point the native chatId/threadId
          // are actually known, so a later continuation dispatch never has to
          // parse them back out of chatKey.
          ...(chatId !== undefined ? {
            AGENT_BRIDGE_DELIVERY_CHAT_ID: String(chatId),
            AGENT_BRIDGE_DELIVERY_CHAT_TYPE: this.surfaceIdentity.startsWith("telegram:")
              ? (Number(chatId) < 0 ? "supergroup" : "private")
              : "private",
            ...(threadId !== undefined ? { AGENT_BRIDGE_DELIVERY_THREAD_ID: String(threadId) } : {}),
          } : {}),
        } : {}),
        ...(canOutcome ? { AGENT_BRIDGE_OUTCOME_COMMAND: outcomeCommandPath,
          ...(ordinaryWorkstreamId && this.surfaceIdentity === "acp:outward"
            ? { AGENT_BRIDGE_OUTWARD_SESSION_ID: ordinaryWorkstreamId } : {}),
        } : {}),
      },
    };
  }

  private async _buildPromptForCli(chatKey: string, prompt: string, nativeSessionMode: "fresh" | "resume", model: string | null, runId: string | null, executionKind: RouteableBotKind, chatId?: number | string, threadId?: number | string, laneHandle?: ExecutionLaneHandle, outcomeEligible = false, ordinaryWorkstreamId?: string, contextWorkstreamId?: string): Promise<{ prompt: string; contextEnv?: Record<string, string>; soulContext: string | null; includeResponseContract: boolean }> {
    const contextMode = this._contextMode(chatKey, nativeSessionMode);
    const includeFreshContext = contextMode !== "resume";
    const contextPrompt = this._buildRecentContextPrompt(chatKey, prompt, contextMode);
    const access = this._buildContextAccess(chatKey, runId, executionKind, chatId, threadId, laneHandle, outcomeEligible, ordinaryWorkstreamId);
    const managedWorkspacePrompt = this.opts.workspaceContext === undefined
      ? prependWorkspaceContext(contextPrompt, process.env, { includeManagedContext: includeFreshContext })
      : (includeFreshContext && this.opts.workspaceContext
          ? `[Managed workspace context]\n${this.opts.workspaceContext}\n\n${contextPrompt}`
          : contextPrompt);
    const sourceDir = this.opts.sourceWorkspaceDir
      ?? (this.opts.isolatedConversationDirectories ? getCliWorkingDir(executionKind) : null);
    const isolatedDir = sourceDir && includeFreshContext ? this._workingDir(executionKind, chatKey) : null;
    let workspacePrompt = managedWorkspacePrompt;
    if (sourceDir && isolatedDir && isolatedDir !== sourceDir) {
      const sourceGuidance = this.opts.isolatedConversationDirectories && isActiveReleaseDirectory(sourceDir)
        ? "Use this conversation directory for your work."
        : `The source checkout is ${sourceDir}. For coding tasks, create and manage a separate Git worktree within this conversation directory; do not edit the shared checkout.`;
      workspacePrompt = `[Conversation working directory]\nYou are executing in ${isolatedDir}. ${sourceGuidance}\n\n${managedWorkspacePrompt}`;
    }
    const fallbackPrompt = nativeSessionMode === "fresh" && isRouteableKind(this.kind) && isProviderFallbackHandoffRequired(this.db, this.surfaceIdentity, chatKey, this.kind)
      ? prependProviderFallbackContinuation(workspacePrompt)
      : workspacePrompt;
    const handoffPrompt = includeFreshContext ? prependHandoffModel(fallbackPrompt, model) : fallbackPrompt;
    const workstream = contextWorkstreamId ? new OutwardAcpSessionRepository(this.db.raw).get(contextWorkstreamId) : null;
    const sourceSignpost = contextSourcesSignpost(process.env, contextWorkstreamId,
      workstream?.conversationId === chatKey ? workstream.title : undefined);
    const promptWithSources = sourceSignpost ? `${sourceSignpost}\n\n${handoffPrompt}` : handoffPrompt;
    const soulContext = includeFreshContext ? this.opts.soulContext ?? null : null;
    if (!access) return { prompt: promptWithSources, soulContext, includeResponseContract: includeFreshContext };
    // #972: the helper signpost on every Run, plus the full notes once per fresh
    // native session. Autonomous Runs get no execution contract, so their fresh
    // session carries the scratchpad guidance here.
    const canScratch = Boolean(access.env.AGENT_BRIDGE_SCRATCH_COMMAND);
    const scratch = canScratch && includeFreshContext
      ? readScratch(this.db.raw, { surfaceIdentity: this.surfaceIdentity, chatKey })
      : null;
    const scratchPrompt = !canScratch ? "" : [
      SCRATCH_SIGNPOST,
      includeFreshContext && this.kind === "autonomous" ? `${SCRATCHPAD_GUIDANCE}\n` : "",
      scratch ? renderFreshScratch(scratch) : "",
    ].join("");
    return {
      prompt: includeFreshContext
        ? `${access.prompt}${access.continuationPrompt}${scratchPrompt}${promptWithSources}`
        : `${access.continuationPrompt}${scratchPrompt}${promptWithSources}`,
      contextEnv: access.env,
      soulContext,
      includeResponseContract: includeFreshContext,
    };
  }

  async executePromptAsync(
    prompt: string,
    sessionId: string | null,
    chatId: number | string,
    body: any = {},
    onProgress = (_text: string) => {},
    attachments: string[] = [],
    eventContext: CliOptions["eventContext"] = undefined as any,
    runId: string | null = null,
    collect: ((e: BridgeEvent) => void) | null = null,
    chatKey: string = String(chatId),
    laneHandle: ExecutionLaneHandle = undefined as never,
  ): Promise<StagedCliResult> {
    return this._executeProviderAttempt(
      prompt,
      sessionId,
      chatId,
      { ...body, reconciliation: body.reconciliation ?? { used: false } },
      onProgress,
      attachments,
      eventContext,
      runId,
      collect,
      chatKey,
      laneHandle,
    );
  }

  async executeSurfaceNeutralTurn(input: SurfaceNeutralTurnInput): Promise<StagedCliResult> {
    const executionLane = this._executionLane(input.chatKey);
    const lifecycleToken = beginExecutionLifecycle(executionLane, input.laneHandle);
    const lockHeartbeat = setInterval(() => {
      try {
        if (!this.db.heartbeatLock(input.laneHandle)) {
          this.laneCoordinator.markAborted(executionLane);
          abortCliProcess(executionLane);
        }
      } catch (error) {
        console.error(`[${this.kind}] surface-neutral execution lock heartbeat failed chatKey=${input.chatKey}`, error);
      }
    }, this.db.lockHeartbeatMs);
    lockHeartbeat.unref();
    try {
      return await this.executePromptAsync(
        input.prompt,
        input.sessionId,
        input.chatId,
        // Surface-neutral runs never use messaging delivery. Outward ACP can
        // supply a fenced, durable artifact owner instead of discarding output.
        { onProviderExecutionStarted: input.onProviderExecutionStarted,
          onAnswerDelta: input.onAnswerDelta, onInterimCommentary: input.onInterimCommentary, publishArtifacts: false,
          onOutputArtifacts: input.onOutputArtifacts,
          ordinaryWorkstreamId: input.ordinaryWorkstreamId,
          contextWorkstreamId: input.contextWorkstreamId,
          executionCapacityClaim: input.executionCapacityClaim,
          requireBoundProviderSession: input.requireBoundProviderSession === true,
          suppressTransientRetry: input.suppressTransientRetry, reconciliation: input.reconciliation },
        () => {},
        input.attachments ?? [],
        input.eventContext,
        input.runId,
        input.collect,
        input.chatKey,
        input.laneHandle,
      );
    } finally {
      clearInterval(lockHeartbeat);
      completeExecutionLifecycle(executionLane, lifecycleToken);
    }
  }

  private async _runNativeOrAcp(
    executionKind: RouteableBotKind,
    invocation: ProviderInvocation,
    cwd: string,
    options: CliOptions,
    acpRequest: {
      prompt: string;
      sessionId: string | null;
      model: string | null;
      executionMode: "safe" | "trusted";
      soulContext: string | null;
      includeResponseContract?: boolean;
      attachments: string[];
      outputDir: string | null;
      effort: EffortLevel | null;
      toolMode?: "default" | "none";
      readOnlySideQuestion?: boolean;
      preferProviderDefaults?: boolean;
    },
    identities: { conversationId: string; runId: string },
  ): Promise<{ stdout: string; parsed: CliResult | null }> {
    if (invocation.transport === "acp-stdio") {
      const parsed = await this.exec.runProviderInvocation(executionKind, invocation, cwd, options, {
        prompt: acpRequest.prompt,
        sessionId: acpRequest.sessionId,
        command: invocation.command,
        model: acpRequest.model,
        executionMode: acpRequest.executionMode,
        outputFormat: "json",
        soulContext: acpRequest.soulContext,
        includeResponseContract: acpRequest.includeResponseContract,
        attachments: acpRequest.attachments,
        outputDir: acpRequest.outputDir,
        effort: acpRequest.effort,
        toolMode: acpRequest.toolMode ?? "default",
        readOnlySideQuestion: acpRequest.readOnlySideQuestion,
        preferProviderDefaults: acpRequest.preferProviderDefaults,
      }, identities);
      registerProviderOutput(identities.runId, executionKind, parsed.text);
      captureParsedProviderOutput(executionKind, parsed.text, parsed.telemetry);
      return { stdout: parsed.text, parsed };
    }
    const stdout = (await this.exec.runCliAsync(invocation.command, invocation.args, cwd, options)).text;
    return { stdout, parsed: null };
  }

  private async _withExecutionCapacity<T>(
    executionId: string, acquisitionId: string, onLost: () => void, operation: () => Promise<T>,
    heldClaim?: ExecutionCapacityClaim,
  ): Promise<T> {
    return withExecutionCapacity(this.opts, executionId, acquisitionId, onLost, operation, heldClaim);
  }

  private async _notifyExecutionCapacityOnce(pendingId: number, chatId: number | string, threadId?: number | string): Promise<void> {
    if (!this.db.markExecutionCapacityNotified(pendingId)) return;
    await sendSurfaceMessage({
      client: this.client,
      kind: this._deliveryKind(),
      chatId,
      body: { text: EXECUTION_CAPACITY_NOTICE, message_thread_id: threadId },
    }).catch((sendError) => console.error(`[${this.kind}] execution-capacity queue notification failed`, sendError));
  }

  private async _executeProviderAttempt(
    prompt: string,
    sessionId: string | null,
    chatId: number | string,
    body: any,
    onProgress: (text: string) => void,
    attachments: string[],
    eventContext: CliOptions["eventContext"],
    runId: string | null,
    collect: ((e: BridgeEvent) => void) | null,
    chatKey: string,
    laneHandle: ExecutionLaneHandle,
    /**
     * Set only for the single same-provider alternate-model attempt after a
     * capacity failure. It reuses this whole attempt (staging, hooks, artifact
     * publication, run.completed, ownership checks) with a fresh session.
     */
    modelFallback?: { model: string; from: string | null },
  ): Promise<StagedCliResult> {
    if (!laneHandle) throw new Error("execution lane handle is required");
    const reconciliation: NonNullable<SurfaceNeutralTurnInput["reconciliation"]> = body.reconciliation;
    const threadId = body.message_thread_id;
    const publishArtifacts = (body as { publishArtifacts?: boolean }).publishArtifacts !== false;
    const executionKind = this._executionKind();
    const configuredModel = isRouteableKind(this.kind)
      ? (this.db.getSetting(this.kind) || this.opts.botConfig.modelPreference[0] || null)
      : (this.opts.botConfig.modelPreference[0] || null);
    const model = modelFallback?.model ?? configuredModel;

    const logFile: string | null = null;
    const executionMode = (body as { executionMode?: "safe" | "trusted" }).executionMode ?? this.opts.executionMode;
    const isVerificationOnly = (body as { verificationOnly?: boolean }).verificationOnly === true;
    const ordinaryWorkstreamId = this.surfaceIdentity === "acp:outward"
      ? (body as { ordinaryWorkstreamId?: string }).ordinaryWorkstreamId : undefined;
    const contextWorkstreamId = this.surfaceIdentity === "acp:outward"
      ? (body as { contextWorkstreamId?: string }).contextWorkstreamId : undefined;
    const authorisedOutcome = this.surfaceIdentity !== "acp:outward" || Boolean(ordinaryWorkstreamId);
    // A negotiated ordinary Desk Run has a durable objective owner even when
    // the ACP adapter does not provide a generated-artifact callback.
    const dispositionEligible = publishArtifacts || Boolean(body.onOutputArtifacts) || Boolean(ordinaryWorkstreamId);

    const fileSendOptions = threadId != null ? { message_thread_id: threadId } : undefined;
    const outDir = await prepareOutputDir(chatKey, this.kind, runId ?? randomUUID());
    const cwd = this._workingDir(executionKind, chatKey);
    const nativeSessionMode = buildCliInvocation({
      bot: executionKind,
      command: this.opts.botConfig.command,
      model,
      effort: resolveEffort(executionKind, this.db),
      prompt: "",
      sessionId,
      executionMode,
      outputFormat: null,
      logFile,
      soulContext: null,
      includeResponseContract: false,
      attachments,
      outputDir: null,
    }).nativeSessionMode;
    // Read-only verification turns get no scratch helper: its write and clear are mutations.
    const promptForCli = await this._buildPromptForCli(chatKey, prompt, nativeSessionMode, model, runId, executionKind, chatId, threadId, isVerificationOnly ? undefined : laneHandle, authorisedOutcome && !isVerificationOnly && this.kind !== "autonomous" && dispositionEligible && Boolean(this.opts.fullConfig?.dbPath), ordinaryWorkstreamId, contextWorkstreamId);
    const invocation = buildCliInvocation({
      bot: executionKind,
      command: this.opts.botConfig.command,
      model,
      effort: resolveEffort(executionKind, this.db),
      prompt: promptForCli.prompt,
      sessionId,
      executionMode,
      outputFormat: "json",
      logFile,
      soulContext: promptForCli.soulContext,
      includeResponseContract: promptForCli.includeResponseContract,
      attachments,
      outputDir: outDir,
      // Issue #903: ordinary interactive main-lane turns opt into the
      // delegation/execution contract; autonomous Episode cycles already own
      // their Goal/Episode/Cycle authority contract and must not also
      // receive operator delegation posture. Post-rollout verification turns
      // are strictly read-only and must never receive mutation instructions.
      includeExecutionContract: !isVerificationOnly && this.kind !== "autonomous",
    });
    const executionLane = this._executionLane(chatKey);
    // An outcome is a durable provider claim, not a reason to execute the
    // original task again because its final presentation was omitted.
    const recordedOutcomeWithoutAnswer = (error: unknown): CliResult | null => {
      if (!runId || this.laneCoordinator.hasCancellation(executionLane)
        || this.laneCoordinator.isAborted(executionLane) || !this.db.ownsLock(laneHandle)) return null;
      if (error instanceof MissingAcpAnswerError && (error.stopReason === "refusal" || error.stopReason === "cancelled")) return null;
      const evidence = readProviderFailureEvidence(error);
      const nativeSession = error instanceof MissingAcpAnswerError ? error.sessionId : evidence?.sessionId;
      // Do not fabricate a native session or resume an older binding from a
      // failed fresh-session attempt. The submitted ACP session is authoritative.
      if (!nativeSession || !hasAuthoritativeRunOutcome(this.db, runId, ordinaryWorkstreamId)) return null;
      const disposition = readRunOutcome(this.db, runId)!;
      return {
        text: "The agent recorded " + disposition.status
          + " but did not provide a final answer. Recorded details: " + disposition.detail,
        sessionId: nativeSession,
        ...(error instanceof MissingAcpAnswerError ? { stopReason: error.stopReason } : {}),
      };
    };
    try {
      let stdout: string;
      let parsedAcp: CliResult | null = null;
      try {
        (body as { onProviderExecutionStarted?: () => void }).onProviderExecutionStarted?.();
        const invoked = await this._withExecutionCapacity(runId ?? `${executionLane}:${randomUUID()}`, laneHandle.acquisitionId, () => {
          this.laneCoordinator.markAborted(executionLane);
          abortCliProcess(executionLane);
        }, () => this._runNativeOrAcp(
          executionKind,
          invocation,
          cwd,
          {
            ...buildExecutionOptions(executionKind),
            onProgress,
            onProviderOutputChunk: (body as { onProviderOutputChunk?: (chunk: string) => void }).onProviderOutputChunk,
            onAnswerDelta: (body as { onAnswerDelta?: (text: string) => void }).onAnswerDelta,
            onInterimCommentary: (body as { onInterimCommentary?: (text: string | null, messageKey?: string) => void }).onInterimCommentary,
            chatId: executionLane,
            stdin: invocation.stdin,
            contextEnv: promptForCli.contextEnv,
            eventContext,
            onEvent: collect ?? undefined,
            onProviderRetry: () => {
              this._discardAbandonedAttemptOutcome(laneHandle, runId);
              (body as { onProviderExecutionStarted?: () => void }).onProviderExecutionStarted?.();
            },
            onSteerReady: (steer) => this.laneCoordinator.setSteerHandle(executionLane, steer),
            suppressTransientRetry: (body as { suppressTransientRetry?: boolean }).suppressTransientRetry,
          },
          {
            prompt: invocation.prompt ?? promptForCli.prompt,
            sessionId,
            model,
            executionMode,
            soulContext: promptForCli.soulContext,
            includeResponseContract: promptForCli.includeResponseContract,
            attachments,
            outputDir: outDir,
            effort: resolveEffort(executionKind, this.db),
            preferProviderDefaults: this.opts.surfaceIdentity === "acp:outward",
          },
          { conversationId: chatKey, runId: runId ?? randomUUID() },
        ), body.executionCapacityClaim).catch((error: unknown) => {
          const recovered = recordedOutcomeWithoutAnswer(error);
          if (!recovered) throw error;
          return { stdout: "", parsed: recovered };
        });
        stdout = invoked.stdout;
        parsedAcp = invoked.parsed;
      } finally {
        this.laneCoordinator.clearSteerHandle(executionLane);
        (body as { onProviderOutputFinished?: () => void }).onProviderOutputFinished?.();
      }

      this._assertLaneOwned(laneHandle);

      let logContent: string | null = null;
      if (logFile) {
        try { logContent = readFileSync(logFile, "utf8"); } catch {} finally { try { rmSync(logFile); } catch {} }
      }

      const result: CliResult = parsedAcp ?? parseCliResult({ bot: executionKind, stdout, logContent });
      result.text = scrubOutputDir(result.text, outDir);
      if (modelFallback) {
        result.text = `⚠️ Fell back to ${modelFallback.model} (${modelFallback.from || "default"} at capacity)\n\n${result.text}`;
      }
      let stagedResult: StagedCliResult = { ...this._stageResultState(result), nativeSessionMode };
      if (stagedResult.stopReason === "cancelled") {
        // The provider ended the turn itself (ACP session/cancel resolving
        // gracefully, not a process kill) — this must never look like a
        // normal completion: no answer delivery, no output-file publication,
        // no assistant-memory turn, and a run.cancelled terminal event
        // instead of run.completed. The ACP session id is still preserved
        // (when present) so a later turn in this conversation can resume it.
        // _executeAndDeliverTurn's isAborted() reads this stopReason back off
        // the staged result to suppress delivery/afterFinalDelivery, and
        // still returns this result (non-null) so the caller retires the
        // input message as consumed instead of leaving it queued for retry.
        this._assertLaneOwned(laneHandle);
        const kind = this.kind;
        if (stagedResult.sessionId && isRouteableKind(kind)) {
          try {
            this._runWithFence(laneHandle, () => persistEngineProviderSession(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, kind, stagedResult.sessionId, runId));
          } catch (error) {
            if (error instanceof LostExecutionLeaseError) throw error;
            console.warn(`[${this.kind}] failed to persist ACP session binding after provider cancellation`, error);
          }
        }
        if (collect && runId && eventContext) {
          collect(eventType.runCancelled({ ...eventContext, reason: "provider" }));
        }
        await this._cleanTerminalOutputDir(outDir, "provider cancellation");
        return stagedResult;
      }
      this._renewLaneOrThrow(laneHandle);
      // ACP settles a provider turn, not the operator's intent. An ordinary
      // Run missing its outcome gets one *additional prompt within the same
      // admitted Run/session*. Reuse this output directory: re-entering the
      // entire execute/deliver path would lose files and the original answer.
      const eligibleOutcome = runId !== null && !isVerificationOnly && this.kind !== "autonomous"
        && authorisedOutcome && dispositionEligible && Boolean(this.opts.fullConfig?.dbPath);
      // A structural ACP refusal is an actual provider safety boundary, not
      // a forgotten helper invocation. Never prompt a refusing provider a
      // second time simply to obtain a shell-command disposition.
      if (eligibleOutcome && stagedResult.stopReason !== "refusal" && !readRunOutcome(this.db, runId!)) {
        if (reconciliation.used || missingOutcomeRetries() === 0 || !stagedResult.sessionId) {
          throw new MissingRunOutcomeError("The provider finished without reporting an objective outcome.");
        }
        reconciliation.used = true;
        const reconcilePrompt = [
          "[Agent Bridge missing outcome reconciliation]",
          "The previous provider turn ended without a required objective disposition.",
          "Do not repeat earlier work or side effects. Reconcile the ORIGINAL user intent against evidence already gathered.",
          "Report the outcome now using \"$AGENT_BRIDGE_OUTCOME_COMMAND\" with exactly one of:",
          "complete --evidence \"<verified result>\"; continue --after-seconds 60|--at \"<timestamp>\" --reason \"<remaining work>\"; blocked --reason \"<genuine blocker>\".",
          "This is the only reconciliation attempt. Before claiming complete, verify EVERY action in the ORIGINAL user request against actual evidence; plans, attempts, and unverified results are not completion.",
          "Do not claim completion while work remains; use continue for bounded unfinished work or blocked for a genuine obstacle.",
          "After calling the helper, provide a complete, accurate user-facing final answer reflecting the actual current outcome, including any correction to your previous answer.",
        ].join("\n");
        const followup = await this._buildPromptForCli(
          chatKey, reconcilePrompt, "resume", model, runId, executionKind,
          chatId, threadId, laneHandle, true, ordinaryWorkstreamId, contextWorkstreamId,
        );
        const followupInvocation = buildCliInvocation({
          bot: executionKind,
          command: this.opts.botConfig.command,
          model,
          effort: resolveEffort(executionKind, this.db),
          prompt: followup.prompt,
          sessionId: stagedResult.sessionId,
          executionMode,
          outputFormat: "json",
          logFile,
          soulContext: followup.soulContext,
          includeResponseContract: followup.includeResponseContract,
          attachments: [],
          outputDir: outDir,
          includeExecutionContract: true,
        });
        // A failure during reconciliation must not replay the original
        // prompt through outer transport fallback: its side effects may
        // already have happened in the successfully settled first turn.
        let reconciled: Awaited<ReturnType<typeof this._runNativeOrAcp>>;
        try {
          reconciled = await this._withExecutionCapacity(
            runId!, laneHandle.acquisitionId,
            () => {
              this.laneCoordinator.markAborted(executionLane);
              abortCliProcess(executionLane);
            },
            () => this._runNativeOrAcp(
              executionKind, followupInvocation, cwd,
              {
                ...buildExecutionOptions(executionKind),
                onProgress,
                chatId: executionLane,
                stdin: followupInvocation.stdin,
                contextEnv: followup.contextEnv,
                suppressTransientRetry: true,
                eventContext,
                onEvent: collect ?? undefined,
                onProviderRetry: () => {
              this._discardAbandonedAttemptOutcome(laneHandle, runId);
              (body as { onProviderExecutionStarted?: () => void }).onProviderExecutionStarted?.();
            },
              },
              {
                prompt: followupInvocation.prompt ?? followup.prompt,
                sessionId: stagedResult.sessionId,
                model, executionMode,
                soulContext: followup.soulContext,
                includeResponseContract: followup.includeResponseContract,
                attachments: [], outputDir: outDir,
                effort: resolveEffort(executionKind, this.db),
                preferProviderDefaults: this.opts.surfaceIdentity === "acp:outward",
              },
              { conversationId: chatKey, runId: runId! },
            ),
            body.executionCapacityClaim,
          );
        } catch (error) {
          if (error instanceof LostExecutionLeaseError) throw error;
          if (this.laneCoordinator.hasCancellation(executionLane) || this.laneCoordinator.isAborted(executionLane)) throw error;
          const recovered = recordedOutcomeWithoutAnswer(error);
          if (recovered) reconciled = { stdout: "", parsed: recovered };
          else throw new RunOutcomeReconciliationError(
            "Provider error during outcome reconciliation; original work may have executed and intent remains unresolved.",
            { cause: error },
          );
        }
        this._renewLaneOrThrow(laneHandle);
        const reconciledResult: CliResult = reconciled.parsed
          ?? parseCliResult({ bot: executionKind, stdout: reconciled.stdout });
        if (reconciledResult.stopReason === "cancelled") {
          // Do not turn a provider cancellation into a missing-outcome failure.
          stagedResult = { ...reconciledResult, nativeSessionMode: "resume" };
          if (stagedResult.sessionId) {
            this._runWithFence(laneHandle, () => persistEngineProviderSession(
              this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, executionKind,
              stagedResult.sessionId, runId,
            ));
          }
          if (collect && runId && eventContext) {
            collect(eventType.runCancelled({ ...eventContext, reason: "provider" }));
          }
          await this._cleanTerminalOutputDir(outDir, "provider cancellation");
          return stagedResult;
        }
        const reported = readRunOutcome(this.db, runId!);
        if (!reported && reconciledResult.stopReason === "refusal") {
          // A structural refusal is not an unavailable provider. Do not route around it.
          throw new MissingRunOutcomeError("The provider refused outcome reconciliation; original intent remains unresolved.");
        }
        if (!reported) {
          // The reconciliation budget is exhausted; do not route another provider.
          throw attachProviderFailureEvidence(new MissingRunOutcomeError(
            "The provider did not report an objective outcome after the single reconciliation attempt.",
          ), { promptSubmitted: true });
        }
        // Keep artifacts from the first invocation, but use the reconciled
        // final answer: the first one may have claimed failure/completion
        // inconsistent with the now-explicit disposition.
        stagedResult = {
          ...stagedResult,
          text: scrubOutputDir(reconciledResult.text, outDir),
          sessionId: reconciledResult.sessionId ?? stagedResult.sessionId,
          stopReason: reconciledResult.stopReason ?? stagedResult.stopReason,
          telemetry: combineSequentialTurnTelemetry(stagedResult.telemetry, reconciledResult.telemetry),
        };
      }
      // The helper commits "continue" and its wake atomically; confirm that the
      // matching actionable record still exists before settling the provider Run.
      // No replay or new scheduling here: side effects may already have happened.
      if (eligibleOutcome) {
        const disposition = readRunOutcome(this.db, runId!);
        if (disposition?.status === "continue") {
          if (!hasAuthoritativeRunOutcome(this.db, runId!, ordinaryWorkstreamId)) {
            throw new RunOutcomeReconciliationError(
              "The continue outcome has no matching durable, actionable scheduled continuation; original intent remains unresolved.",
            );
          }
        }
      }
      if (this.hooks.onAfterExecute) {
        try {
          await this.hooks.onAfterExecute(prompt, stagedResult.text, hookContext(chatId, chatKey, body.message_thread_id));
        } catch (error) {
          throw new PostExecutionHookError(error instanceof Error ? error.message : String(error), { cause: error });
        }
      }
      this._renewLaneOrThrow(laneHandle);
      if (!publishArtifacts) {
        if (typeof body.onOutputArtifacts === "function" && this._canPublish(laneHandle)) {
          try {
            const delivery: { retained: number; discarded: number } = await body.onOutputArtifacts(outDir);
            if (delivery.discarded > 0) {
              stagedResult = { ...stagedResult, text: `${stagedResult.text}\n\n${delivery.discarded} generated file(s) could not be delivered because of type or size limits.` };
            }
          } catch (error) {
            console.error(`[${this.kind}] Desk artifact retention failed`, error instanceof Error ? error.name : "unknown");
            await this._cleanTerminalOutputDir(outDir, "Desk artifact failure");
            stagedResult = { ...stagedResult, text: `${stagedResult.text}\n\nGenerated files could not be delivered. Please try again.` };
          }
        } else {
          await this._cleanTerminalOutputDir(outDir, "non-messaging Run");
        }
      } else if (this._canPublish(laneHandle)) {
        await uploadOutputFiles(outDir, chatId, this.client, fileSendOptions, () => this._canPublish(laneHandle)).catch((err) =>
          console.error(`[${this.kind}] output file upload failed`, err)
        );
      }
      if (collect && runId && eventContext) {
        collect({
          type: "run.completed",
          version: 1,
          id: randomUUID(),
          runId,
          timestamp: new Date().toISOString(),
          bot: eventContext.bot,
          chatId: eventContext.chatId,
          chatKey: eventContext.chatKey,
          threadId: eventContext.threadId,
          sessionId: stagedResult.sessionId ?? null,
          text: stagedResult.text,
          ...(stagedResult.telemetry ? { telemetry: stagedResult.telemetry } : {}),
        });
      }
      return stagedResult;
    } catch (error) {
      if (logFile) { try { rmSync(logFile); } catch {} }
      if (error instanceof MissingRunOutcomeError || error instanceof RunOutcomeReconciliationError) throw error;
      if (error instanceof LostExecutionLeaseError) {
        // Fenced after losing the execution lease: never publish, and the
        // attempt owns no further continuation, so its output is terminal.
        await this._cleanTerminalOutputDir(outDir, "lease loss");
        throw error;
      }
      if (error instanceof PostExecutionHookError) {
        throw error;
      }
      if (error instanceof ProviderExecutionCapacityError) {
        // Local congestion: no provider ran, so skip circuit-breaker accounting.
        await this._cleanTerminalOutputDir(outDir, "execution capacity wait");
        throw error;
      }
      // A stopped, aborted or fenced lane never recovers through a provider
      // switch: surface loss of ownership, never provider recovery evidence.
      if (error instanceof Error && (
        this.laneCoordinator.hasCancellation(executionLane)
        || this.laneCoordinator.isAborted(executionLane)
        || !this.db.ownsLock(laneHandle)
      )) {
        await this._cleanTerminalOutputDir(outDir, "fenced provider attempt");
        throw new LostExecutionLeaseError();
      }
      const recovery = decideProviderRecovery(
        providerIdForBotName(executionKind),
        error instanceof Error ? error : new Error(String(error)),
      );
      const providerFallbackReason = recovery.transportReason;
      const canPublish = this._canPublish(laneHandle);
      if (providerFallbackReason || !publishArtifacts) {
        await this._cleanTerminalOutputDir(outDir, providerFallbackReason ? "provider fallback" : "non-messaging Run");
      } else if (canPublish) {
        await uploadOutputFiles(outDir, chatId, this.client, fileSendOptions, () => this._canPublish(laneHandle)).catch(() => {});
      }
      const mayRetry = !reconciliation.used && recovery.reason !== null && canPublish
        && !(runId && hasAuthoritativeRunOutcome(this.db, runId, ordinaryWorkstreamId));
      const recoveryPrompt = () => {
        if (readProviderFailureEvidence(error)?.promptSubmitted === false) return prompt;
        reconciliation.used = true;
        body.suppressTransientRetry = true;
        return prependProviderFallbackContinuation(`Sanitised original error: ${toUserMessage(error instanceof Error ? error : new Error(String(error))).slice(0, 1_000)}\n\n${prompt}`);
      };
      if (mayRetry && !(body as { requireBoundProviderSession?: boolean }).requireBoundProviderSession && sessionId && isInvalidProviderSessionError(error)) {
        console.warn(`[${this.kind}] session ID invalid, retrying with fresh session...`);
        const kind = this.kind;
        this._discardAbandonedAttemptOutcome(laneHandle, runId);
        if (isRouteableKind(kind)) this._runWithFence(laneHandle, () => persistEngineProviderSession(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, kind, null));
        return this.executePromptAsync(recoveryPrompt(), null, chatId, body, onProgress, attachments, eventContext, runId, collect, chatKey, laneHandle);
      }
      // One bounded same-provider alternate-model attempt; the alternate attempt
      // never falls back again.
      if (mayRetry && !(body as { requireBoundProviderSession?: boolean }).requireBoundProviderSession && !modelFallback && recovery.capacityExhausted && this.opts.botConfig.modelPreference.length > 1) {
        const fallbackModel = getNextFallbackModel(model, this.opts.botConfig.modelPreference);
        if (fallbackModel) {
          this._discardAbandonedAttemptOutcome(laneHandle, runId);
          // Preserve the failed attempt as reducer-inert audit evidence. The
          // ACP runtime normally emits its own diagnostic; injected/legacy
          // invocation paths must retain the same evidence without duplicates.
          const providerId = providerIdForBotName(executionKind);
          if (eventContext && collect && providerId && isAcpBackedBot(executionKind) && !hasAcpFailureDiagnostic(error)) {
            collect(buildAcpFailureDiagnosticEvent(providerId, error, eventContext, process.env, {
              retryEligible: true, promptSubmitted: readProviderFailureEvidence(error)?.promptSubmitted,
            }));
          }
          return this._executeProviderAttempt(
            recoveryPrompt(), null, chatId, body, onProgress, attachments, eventContext, runId, collect, chatKey, laneHandle,
            { model: fallbackModel, from: model },
          );
        }
      }
      // A hard /stop, abort, fence or any other terminal ACP/native throw
      // that skipped the upload above (this attempt lost publish authority
      // and is not being retried/falling back) must not leave its
      // Run-owned output behind for the periodic sweeper. Cleaned before
      // _handleCircuitBreaker, which itself can throw LostExecutionLeaseError
      // for a fenced lane (e.g. a "killed by signal" message) and would
      // otherwise skip straight past any cleanup placed after it.
      if (!canPublish) await this._cleanTerminalOutputDir(outDir, "terminal provider attempt");
      // Quota/authentication availability is not evidence that the native
      // conversation vanished. In particular a bound ordinary wake must be
      // able to survive repeated quota windows without losing its authority.
      // A positively identified invalid session still follows the existing
      // invalidation path.
      if (mayRetry && (isInvalidProviderSessionError(error) || (!recovery.capacityExhausted && !recovery.authRequired))) {
        this._handleCircuitBreaker(error as Error, chatKey, laneHandle);
      }
      throw error;
    }
  }

  /**
   * Genuine provider transport/session failures from a managed bot count
   * toward the circuit breaker, not just timeout/killed-by-signal text.
   * Quota/authentication failures alone do not invalidate a native session.
   * Provider adapters throw
   * a wide and evolving variety of opaque transport/runtime errors (ACP
   * connection drops, SDK-internal failures, etc.); enumerating patterns is a
   * losing game and leaves the Bridge stuck on unrecognised error shapes.
   * A genuinely invalid session is still cleared immediately, without waiting
   * for a second failure.
   */
  private _handleCircuitBreaker(error: Error, chatKey: string, laneHandle: ExecutionLaneHandle): void {
    if (!isManagedBotKind(this.kind)) return;
    if (isInvalidProviderSessionError(error)) {
      console.warn(`[${this.kind}] clearing invalid session ID for ${chatKey}`);
      this._runWithFence(laneHandle, () => persistEngineProviderSession(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, this.kind as BotKind, null));
      this.db.resetFailures({ surfaceIdentity: this.surfaceIdentity, chatKey }, this.kind);
      return;
    }
    this._runWithFence(laneHandle, () => {
      const failures = this.db.incrementFailures({ surfaceIdentity: this.surfaceIdentity, chatKey }, this.kind as BotKind);
      if (failures >= 2) {
        console.warn(`[${this.kind}] clearing session after ${failures} consecutive failures for ${chatKey}`);
        persistEngineProviderSession(this.db, { surfaceIdentity: this.surfaceIdentity, chatKey }, this.kind as BotKind, null);
        this.db.resetFailures({ surfaceIdentity: this.surfaceIdentity, chatKey }, this.kind as BotKind);
      }
    });
  }

  async handleCallback(callbackQuery: TelegramCallbackQuery, providedChatKey?: string): Promise<void> {
    const fromId = callbackQuery?.from?.id;
    if (!this.opts.allowedUserIds.has(String(fromId))) return;
    if (!isRouteableKind(this.kind) || !this.opts.fullConfig) return;

    const data = String(callbackQuery?.data || "");
    const acpSelection = resolveAcpTelegramConfigCallback(data);
    if (acpSelection) {
      if (acpSelection.providerId !== this.kind) return;
      const messageId = callbackQuery.message?.message_id;
      const chatId = callbackQuery.message?.chat?.id;
      const threadId = callbackQuery.message?.message_thread_id;
      if (!chatId || !messageId) return;
      if (!acpSelection.useProviderDefault && acpSelection.value === null) {
        await this.client.answerCallbackQuery({
          callback_query_id: callbackQuery.id,
          text: "That provider option is no longer available. Open the settings again.",
        });
        return;
      }

      if (acpSelection.category === "thought_level") {
        const next = acpSelection.useProviderDefault ? null : acpSelection.value!;
        storeEffortPreference(this.db, this.kind, next);
        const displayEffort = next ?? resolveDefaultEffort(this.kind);
        await this.client.answerCallbackQuery({ callback_query_id: callbackQuery.id });
        await this.client.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: buildEffortText(this.kind, displayEffort, acpSelection.useProviderDefault),
          reply_markup: buildEffortKeyboard(this.kind, displayEffort, acpSelection.useProviderDefault),
        });
        await this.sendText(chatId, {
          text: `✓ Effort set to ${acpSelection.useProviderDefault ? "provider default" : next}`,
          message_thread_id: threadId,
        });
        return;
      }

      const next = acpSelection.useProviderDefault ? null : acpSelection.value!;
      applyModelSelection(this.db, this.kind, next);
      await this.client.answerCallbackQuery({ callback_query_id: callbackQuery.id });
      await this.client.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: buildModelsText(this.kind, { db: this.db, config: this.opts.fullConfig }),
        reply_markup: buildModelKeyboard(
          this.kind,
          this.opts.botConfig.modelPreference,
          next,
          acpSelection.useProviderDefault,
        ),
      });
      await this.sendText(chatId, {
        text: `✓ Model set to ${acpSelection.useProviderDefault ? "provider default" : next}`,
        message_thread_id: threadId,
      });
      return;
    }

    const [action, targetKind, ...rest] = data.split(":");
    if (action === "queue_mode") {
      const value = targetKind.trim();
      const chatId = callbackQuery.message?.chat?.id;
      const messageId = callbackQuery.message?.message_id;
      const chatType = callbackQuery.message?.chat?.type ?? "private";
      const threadId = callbackQuery.message?.message_thread_id;
      if (!chatId || !messageId || !isBusyMessageModeSelection(value)) return;
      const chatKey = providedChatKey ?? topicChatKey(chatId, chatType, threadId);
      const effective = setLaneBusyMessageMode(this.db, this.surfaceIdentity, chatKey, value, this.opts.busyMessageMode ?? "augment");
      await this.client.answerCallbackQuery({ callback_query_id: callbackQuery.id, text: `Busy-message mode: ${effective}` });
      await this.client.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: `Busy-message mode: ${effective}. This applies to new messages while this lane is busy.`,
        reply_markup: buildBusyMessageModeKeyboard(effective),
      });
      await this.sendText(chatId, { text: `✓ Busy-message mode set to ${effective}`, message_thread_id: threadId });
      return;
    }
    if (!["model", "effort"].includes(action) || targetKind !== this.kind) return;

    const value = rest.join(":").trim();
    const messageId = callbackQuery.message?.message_id;
    const chatId = callbackQuery.message?.chat?.id;
    const threadId = callbackQuery.message?.message_thread_id;
    if (!chatId || !messageId) return;

    // ACP-backed providers accept only the bounded token callbacks above. Raw
    // legacy callbacks could contain invented or stale provider-owned values.
    if (isAcpBackedBot(this.kind)) {
      await this.client.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: "This settings button has expired. Open the settings again.",
      });
      return;
    }

    if (action === "effort") {
      const next = applyEffortSelection(this.db, this.kind, value);
      if (!next) {
        await this.client.answerCallbackQuery({ callback_query_id: callbackQuery.id, text: "Unsupported effort" });
        return;
      }
      await this.client.answerCallbackQuery({ callback_query_id: callbackQuery.id });
      await this.client.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: buildEffortText(this.kind, next),
        reply_markup: buildEffortKeyboard(this.kind, next),
      });
      await this.sendText(chatId, { text: `✓ Effort set to ${next}`, message_thread_id: threadId });
      return;
    }

    if (value === "reset") {
      applyModelSelection(this.db, this.kind, null);
      await this.client.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: `${this.kind} reset to default`,
      });
      await this.client.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: buildModelsText(this.kind, { db: this.db, config: this.opts.fullConfig }),
        reply_markup: buildModelKeyboard(this.kind, this.opts.botConfig.modelPreference, null),
      });
      return;
    }

    applyModelSelection(this.db, this.kind, value);
    await this.client.answerCallbackQuery({ callback_query_id: callbackQuery.id });
    await this.client.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: buildModelsText(this.kind, { db: this.db, config: this.opts.fullConfig }),
      reply_markup: buildModelKeyboard(this.kind, this.opts.botConfig.modelPreference, value),
    });
    await this.sendText(chatId, { text: `✓ Model set to ${value}`, message_thread_id: threadId });
  }

  async sendText(chatId: number | string, body: any): Promise<number | string | null> {
    return sendSurfaceMessage({ client: this.client, kind: this._deliveryKind(), chatId, body });
  }

  private _busyMessageMode(chatKey: string): BusyMessageMode {
    return resolveLaneBusyMessageMode(this.db, this.surfaceIdentity, chatKey, this.opts.busyMessageMode ?? "augment");
  }

  private _executionKind(): RouteableBotKind {
    return isRouteableKind(this.kind) ? this.kind : (this.opts.executionKind ?? "claude");
  }

  private _deliveryKind(): string {
    return this._executionKind();
  }

  private _effectiveConfig(): BridgeConfig {
    if (this.opts.fullConfig) return this.opts.fullConfig;
    const kind = this.kind as BotKind;
    const emptyBot = { token: undefined, command: "", modelPreference: [] };
    return {
      allowedUserIds: this.opts.allowedUserIds,
      serviceEnvFile: null,
      serviceKind: isManagedBotKind(this.kind) ? kind : null,
      pollIntervalMs: this.opts.pollIntervalMs,
      executionMode: this.opts.executionMode,
      dbPath: "",
      bots: {
        codex: this.kind === "codex" ? { token: undefined, command: this.opts.botConfig.command, modelPreference: this.opts.botConfig.modelPreference } : emptyBot,
        antigravity: this.kind === "antigravity" ? { token: undefined, command: this.opts.botConfig.command, modelPreference: this.opts.botConfig.modelPreference } : emptyBot,
        claude: this.kind === "claude" ? { token: undefined, command: this.opts.botConfig.command, modelPreference: this.opts.botConfig.modelPreference } : emptyBot,
        grok: this.kind === "grok" ? { token: undefined, command: this.opts.botConfig.command, modelPreference: this.opts.botConfig.modelPreference } : emptyBot,
        cursor: this.kind === "cursor" ? { token: undefined, command: this.opts.botConfig.command, modelPreference: this.opts.botConfig.modelPreference } : emptyBot,
      },
    };
  }
}

const INVALID_PROVIDER_SESSION_RE = /No conversation found with session ID|thread not found|session not found|conversation not found|Unknown session:|does not support resume or load for an existing session/i;

function providerSessionErrorTexts(error: unknown, depth = 0, seen = new Set<unknown>()): string[] {
  if (depth > 4 || error == null || seen.has(error)) return [];
  if (typeof error === "string") return [error];
  seen.add(error);
  if (error instanceof Error) {
    const extra = error as Error & { cause?: unknown; data?: unknown };
    return [
      extra.message,
      ...providerSessionErrorTexts(extra.cause, depth + 1, seen),
      ...providerSessionErrorTexts(extra.data, depth + 1, seen),
    ];
  }
  if (typeof error === "object") {
    const record = error as Record<string, unknown>;
    return [
      ...(typeof record.details === "string" ? [record.details] : []),
      ...(typeof record.message === "string" ? [record.message] : []),
    ];
  }
  return [];
}

export function isInvalidProviderSessionError(error: unknown): boolean {
  return providerSessionErrorTexts(error).some((text) => INVALID_PROVIDER_SESSION_RE.test(text));
}

export function lookupEngineProviderSession(db: BridgeDb, identity: import("./conversationIdentity.js").ConversationIdentity, kind: RouteableBotKind): string | null {
  return lookupProviderSession(db, identity, kind);
}

export function persistEngineProviderSession(
  db: BridgeDb,
  identity: import("./conversationIdentity.js").ConversationIdentity,
  kind: RouteableBotKind,
  sessionId: string | null,
  runId: string | null = null,
): void {
  persistProviderSession(db, identity, kind, sessionId, runId);
}
