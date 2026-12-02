/**
 * PURPOSE: Interactive bot — single Telegram bot with switchable CLI routing.
 * Handles /switch and /cli commands; routes all other messages to the active CLI engine.
 * NEIGHBORS: src/index-interactive.ts, src/db.ts, src/engine.ts
 */

import type { BridgeDb } from "./db.js";
import type { TelegramUpdate } from "./types.js";
import { buildTelegramCommands } from "./commands.js";
import { ProviderFallbackChain, prepareProviderHandoff } from "./providerFallback.js";
import type { ExecutionOutcome, PendingMessage, ProviderFallbackReason } from "./engine.js";
import { adaptTelegramUpdate, EVENT_RECEIPT_CORRELATION_PREFIX, type InteractiveSurroundingContextMessage, type InteractiveTurnInput } from "./interactiveIngress.js";
import { surfaceCapabilities, type MessagingPlatform } from "./platform.js";
import { withPassiveSurroundingContext } from "./workspaceContext.js";
import { providerIdForBotName } from "./providers/registry.js";
import { decideProviderRecovery } from "./providers/recoveryVerdict.js";
import type { ConversationIdentity } from "./conversationIdentity.js";
import { claimCapacityWaitNotice, requestRunContinuation, RUN_CONTINUATION_PREFIX, listRunContinuations } from "./runContinuation.js";
import { providerCapacityWaitPolicy } from "./providers/capacityRetryTiming.js";

export type CliKind = "codex" | "claude" | "antigravity" | "grok" | "cursor" | "custom-acp";
export type InteractiveCommandRegistration = {
  commands: Array<{ command: string; description: string }>;
  scope?: { type: "all_group_chats" | "all_chat_administrators" } | { type: "chat" | "chat_administrators"; chat_id: number };
};

const VALID_CLI_KINDS: CliKind[] = ["codex", "claude", "antigravity", "grok", "cursor", "custom-acp"];
const DEFAULT_CLI: CliKind = "codex";
const DEFAULT_AUTHENTICATED_CLI_KINDS = new Set<CliKind>(["codex", "claude", "antigravity"]);

export interface InteractiveUpdateLogSummary {
  updateId: number;
  kind: "message" | "callback_query" | "other";
  chatId: number | null;
  chatType: string | null;
  threadId: number | null;
  fromId: number | null;
  senderChatId: number | null;
  content: "text" | "caption" | "non_text" | null;
  contentDetail: string | null;
}

/** The explicitly selected CLI for a conversation, or null when none was chosen. */
export function getStoredCliPreference(db: BridgeDb, identity: ConversationIdentity): CliKind | null {
  const row = db.raw
    .prepare(`SELECT interactive_cli_preference AS pref FROM bridge_state WHERE surface_identity = ? AND chat_id = ?`)
    .get(identity.surfaceIdentity, identity.chatKey) as { pref: string | null } | undefined;
  const stored = row?.pref ?? null;
  return isValidCliKind(stored) ? stored : null;
}

export function getUserCliPreference(db: BridgeDb, identity: ConversationIdentity): CliKind {
  return getStoredCliPreference(db, identity) ?? DEFAULT_CLI;
}

export function setUserCliPreference(db: BridgeDb, identity: ConversationIdentity, cli: CliKind): void {
  db.raw
    .prepare(
      `INSERT INTO bridge_state (surface_identity, chat_id, interactive_cli_preference) VALUES (?, ?, ?)
       ON CONFLICT (surface_identity, chat_id) DO UPDATE SET interactive_cli_preference = excluded.interactive_cli_preference`
    )
    .run(identity.surfaceIdentity, identity.chatKey, cli);
}

export function handleCliSwitchCallback(data: string): CliKind | null {
  if (!data.startsWith("cli:")) return null;
  const kind = data.slice(4);
  return isValidCliKind(kind) ? kind : null;
}

export function getSelectableCliKinds(authenticated: ReadonlySet<CliKind> = DEFAULT_AUTHENTICATED_CLI_KINDS): CliKind[] {
  return VALID_CLI_KINDS.filter((kind) => authenticated.has(kind));
}

export function resolveAvailableCliPreference(
  preferred: CliKind,
  authenticated: ReadonlySet<CliKind> = DEFAULT_AUTHENTICATED_CLI_KINDS,
): CliKind | null {
  const selectable = getSelectableCliKinds(authenticated);
  if (selectable.length === 0) return null;
  return selectable.includes(preferred) ? preferred : selectable[0];
}

export function buildCliStatusText(
  activeCli: CliKind,
  authenticated: ReadonlySet<CliKind> = DEFAULT_AUTHENTICATED_CLI_KINDS,
): string {
  const selectable = getSelectableCliKinds(authenticated);
  if (selectable.length === 0) {
    return [
      "Active CLI: **none available**",
      "Available: none",
      "Switch with: no available CLI",
    ].join("\n");
  }

  const resolvedActive = selectable.includes(activeCli) ? activeCli : selectable[0];
  const others = selectable.filter((k) => k !== resolvedActive);
  return [
    `Active CLI: **${resolvedActive}**`,
    `Available: ${selectable.join(", ")}`,
    others.length > 0 ? `Switch with: /switch ${others[0]}` : "Switch with: no other available CLI",
  ].join("\n");
}

export function isCliCommandText(rawText: string, botUsername?: string | null): boolean {
  const command = rawText.trim().split(/\s+/, 1)[0]?.toLowerCase();
  if (command === "/cli") return true;
  if (!botUsername || !command?.startsWith("/cli@")) return false;
  return command.slice("/cli@".length) === botUsername.toLowerCase();
}

export interface InteractiveCliCommandInput {
  rawText: string;
  botUsername?: string | null;
  chatKey: string;
  chatId: number | string;
  threadId?: number | string;
  resolvePreference: (chatKey: string) => { pref: CliKind | null; available: ReadonlySet<CliKind>; stored: CliKind };
  sendMessage: (body: {
    text: string;
    reply_markup?: ReturnType<typeof buildCliKeyboard>;
    message_thread_id?: number | string;
  }) => Promise<unknown>;
}

export async function handleInteractiveCliCommand(input: InteractiveCliCommandInput): Promise<boolean> {
  if (!isCliCommandText(input.rawText, input.botUsername)) return false;
  const { pref, available, stored } = input.resolvePreference(input.chatKey);
  await input.sendMessage({
    text: buildCliStatusText(pref ?? stored, available),
    reply_markup: buildCliKeyboard(pref ?? stored, available),
    message_thread_id: input.threadId,
  });
  return true;
}

export function runUnifiedTelegramIngress(input: {
  recoverPendingQueues: () => Promise<void>;
  runIngress: () => Promise<void>;
  onRecoveryError: (error: unknown) => void;
}): Promise<void> {
  void input.recoverPendingQueues().catch(input.onRecoveryError);
  return input.runIngress();
}

export function buildCliKeyboard(
  activeCli: CliKind,
  authenticated: ReadonlySet<CliKind> = DEFAULT_AUTHENTICATED_CLI_KINDS,
): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  const selectable = getSelectableCliKinds(authenticated);
  const resolvedActive = selectable.includes(activeCli) ? activeCli : selectable[0];
  return {
    inline_keyboard: selectable.map((cli) => [{
      text: cli === resolvedActive ? `✓ ${cli}` : cli,
      callback_data: `cli:${cli}`,
    }]),
  };
}

export function buildInteractiveCommands(pref: CliKind, options: { autonomy?: boolean } = {}): Array<{ command: string; description: string }> {
  const interactiveOnly = [
    { command: "cli", description: "Show active CLI and switch with one tap" },
    { command: "sensors", description: "Inspect Agent Bridge, server, and configured sensors" },
    ...(options.autonomy ? [{ command: "autonomy", description: "Approve, inspect, or stop autonomy" }] : []),
  ];
  const cliCmds = buildTelegramCommands(pref);
  const seen = new Set(interactiveOnly.map(c => c.command));
  const merged = [...interactiveOnly];
  for (const cmd of cliCmds) {
    if (!seen.has(cmd.command)) {
      seen.add(cmd.command);
      merged.push(cmd);
    }
  }
  return merged;
}

export function buildGlobalInteractiveCommandRegistrations(pref: CliKind, options: { autonomy?: boolean } = {}): InteractiveCommandRegistration[] {
  const commands = buildInteractiveCommands(pref, options);
  return [
    { commands },
    { commands, scope: { type: "all_group_chats" } },
    { commands, scope: { type: "all_chat_administrators" } },
  ];
}

export function buildChatInteractiveCommandRegistrations(pref: CliKind, chatId: number, options: { autonomy?: boolean } = {}): InteractiveCommandRegistration[] {
  const commands = buildInteractiveCommands(pref, options);
  return [
    { commands, scope: { type: "chat", chat_id: chatId } },
    { commands, scope: { type: "chat_administrators", chat_id: chatId } },
  ];
}

export function resolveUpdateChatKey(update: TelegramUpdate): string | null {
  const msg = update.message;
  const cbqMsg = update.callback_query?.message;
  const chatId = msg?.chat?.id ?? cbqMsg?.chat?.id;
  if (chatId == null) return null;
  const source = msg ?? cbqMsg;
  const threadId = source?.message_thread_id;
  if (threadId != null) return `${chatId}:${threadId}`;
  return String(chatId);
}

export function resolveMessageThreadId(update: TelegramUpdate): number | undefined {
  return update.message?.message_thread_id ?? update.callback_query?.message?.message_thread_id;
}

export function isAuthorizedInteractiveUpdate(
  update: TelegramUpdate,
  allowedUserIds: ReadonlySet<string>,
): boolean {
  const userId = update.message?.from?.id ?? update.callback_query?.from?.id;
  if (userId == null) return false;
  return allowedUserIds.has(String(userId));
}

export function describeInteractiveUpdateForLog(update: TelegramUpdate): InteractiveUpdateLogSummary {
  const message = update.message ?? update.callback_query?.message;
  const sender = update.message?.from ?? update.callback_query?.from;
  const contentDetail = describeMessageContentDetail(update.message);
  return {
    updateId: update.update_id,
    kind: update.message ? "message" : update.callback_query ? "callback_query" : "other",
    chatId: message?.chat?.id ?? null,
    chatType: message?.chat?.type ?? null,
    threadId: message?.message_thread_id ?? null,
    fromId: sender?.id ?? null,
    senderChatId: update.message?.sender_chat?.id ?? null,
    content: update.message?.text ? "text" : update.message?.caption ? "caption" : update.message ? "non_text" : null,
    contentDetail,
  };
}

export function isGroupInteractiveUpdate(update: TelegramUpdate): boolean {
  const chatType = update.message?.chat?.type ?? update.callback_query?.message?.chat?.type;
  return chatType === "group" || chatType === "supergroup";
}

function isValidCliKind(value: unknown): value is CliKind {
  return VALID_CLI_KINDS.includes(value as CliKind);
}

function describeMessageContentDetail(message: TelegramUpdate["message"]): string | null {
  if (!message) return null;
  if (message.text) return "text";
  if (message.caption) return "caption";

  const subtypeKeys = [
    "photo",
    "document",
    "sticker",
    "animation",
    "video",
    "voice",
    "audio",
    "video_note",
    "contact",
    "location",
    "venue",
    "poll",
    "dice",
    "new_chat_members",
    "left_chat_member",
    "pinned_message",
    "forum_topic_created",
    "forum_topic_closed",
    "forum_topic_reopened",
    "general_forum_topic_hidden",
    "general_forum_topic_unhidden",
    "migrate_to_chat_id",
    "migrate_from_chat_id",
    "successful_payment",
  ];

  const record = message as unknown as Record<string, unknown>;
  return subtypeKeys.find((key) => record[key] != null) ?? "unknown_non_text";
}

type PassiveContextClient = MessagingPlatform & {
  getSurroundingContext?: (request: { channelId: string; beforeMessageId: string; guildId?: string }) => Promise<InteractiveSurroundingContextMessage[]>;
};

export interface InteractiveDispatchEngine {
  client?: PassiveContextClient;
  handleInteractiveTurn?: (turn: InteractiveTurnInput) => Promise<ExecutionOutcome | void>;
  handleUpdate?: (update: TelegramUpdate, chatKey?: string) => Promise<ExecutionOutcome | void>;
  executeClaimedMessage(message: PendingMessage): Promise<ExecutionOutcome>;
  recoverPendingQueue?: (chatKey: string, activeContinuationId?: string, claimToken?: string) => Promise<boolean>;
}

export interface InteractiveDispatchDeps {
  surfaceIdentity?: string;
  engines: Record<string, InteractiveDispatchEngine>;
  fallbackChain: ProviderFallbackChain;
  fallbackRequests?: Map<string, ProviderFallbackReason>;
  capacityFallbackAttempts?: Map<string, { runId: string; chatId: number | string; chatType: string; threadId?: number | string; provider?: CliKind; retryAfterSeconds?: number; hasUnknownCapacityTiming?: true }>;
  /** Legacy test/embedding compatibility; production uses fallbackRequests. */
  exhaustedChats?: Set<string>;
  authRequiredChats?: Set<string>;
  db: BridgeDb;
  notify: (msg: string) => Promise<void> | void;
  onCliSwitched?: (newCli: CliKind) => Promise<void> | void;
  legacyUpdate?: TelegramUpdate;
}

/**
 * Wake a capacity-held admission without manufacturing a second interactive
 * turn. Each engine observes the same durable queue and handler, so a fresh
 * queue claim re-enters the normal fallback chain with a fresh tried set.
 */
export async function resumeCapacityHeldQueue(
  input: { chatKey: string; provider: string; surfaceIdentity: string; id?: string; claimToken?: string; retainedPendingMessageIds?: number[] },
  deps: Pick<InteractiveDispatchDeps, "engines" | "fallbackChain"> & Partial<Pick<InteractiveDispatchDeps, "db">>,
): Promise<boolean> {
  const candidates = [input.provider, ...deps.fallbackChain.getChain()];
  for (const candidate of candidates) {
    const engine = deps.engines[candidate];
    if (!engine?.recoverPendingQueue) continue;
    const recovered = input.id !== undefined ? await engine.recoverPendingQueue(input.chatKey, input.id, input.claimToken) : await engine.recoverPendingQueue(input.chatKey);
    if (recovered) {
      // A callback returning is not proof of recovery. The original receipt
      // must have been consumed by its queue owner before this wait settles.
      if (!deps.db) return true;
      if (input.retainedPendingMessageIds && input.retainedPendingMessageIds.length > 0) {
        return !deps.db.hasAnyPendingMessageId(input.surfaceIdentity, input.chatKey, input.retainedPendingMessageIds);
      }
      return deps.db.pendingMsgCount(input.surfaceIdentity, input.chatKey) === 0;
    }
  }
  return false;
}

interface FallbackProgress {
  tried: Set<string>;
  authRequiredClis: Set<string>;
}

const pendingFallbackTries = new WeakMap<ProviderFallbackChain, Map<string, FallbackProgress>>();

function fallbackTryMap(chain: ProviderFallbackChain): Map<string, FallbackProgress> {
  let pending = pendingFallbackTries.get(chain);
  if (!pending) {
    pending = new Map();
    pendingFallbackTries.set(chain, pending);
  }
  return pending;
}

function markPendingFallbackResume(chain: ProviderFallbackChain, chatKey: string, tried: ReadonlySet<string>, authRequiredClis?: ReadonlySet<string>): void {
  fallbackTryMap(chain).set(chatKey, {
    tried: new Set(tried),
    authRequiredClis: new Set(authRequiredClis ?? []),
  });
}

function consumePendingFallbackResume(chain: ProviderFallbackChain, chatKey: string): FallbackProgress | null {
  const pending = pendingFallbackTries.get(chain);
  const progress = pending?.get(chatKey) ?? null;
  if (!progress) return null;
  pending!.delete(chatKey);
  if (pending!.size === 0) pendingFallbackTries.delete(chain);
  return progress;
}

function clearPendingFallbackResume(chain: ProviderFallbackChain, chatKey: string): void {
  const pending = pendingFallbackTries.get(chain);
  if (!pending) return;
  pending.delete(chatKey);
  if (pending.size === 0) pendingFallbackTries.delete(chain);
}

export function clearInteractiveFallbackState(chain: ProviderFallbackChain, chatKey: string): void {
  clearPendingFallbackResume(chain, chatKey);
}

export function capacityWaitNotice(
  retryAfterSeconds: number | undefined,
  unknownTiming: boolean | undefined,
  userTimeZone?: string,
  mixedAuthAndCapacity = false,
): string {
  const prefix = mixedAuthAndCapacity
    ? "Configured providers are temporarily at capacity or require authentication."
    : "All available providers are temporarily at capacity.";
  if (unknownTiming || retryAfterSeconds === undefined) {
    return `${prefix} I’ll retry automatically and continue your task when one becomes available.`;
  }
  const timeZone = userTimeZone || "UTC";
  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(Date.now() + retryAfterSeconds * 1_000));
  return `${prefix} I’ll retry automatically at ${when} (${timeZone}) and continue your task.`;
}

export function applyManualCliSwitchHandoff(db: BridgeDb, identity: ConversationIdentity, newCli: CliKind): void {
  db.raw.transaction(() => {
    prepareProviderHandoff(db, identity, newCli, "manual_switch");
    setUserCliPreference(db, identity, newCli);
  })();
}

/**
 * A manual provider switch always pairs the durable handoff with the
 * in-memory fallback chain's active provider; adapters call this one entry
 * instead of repeating the pair.
 */
export function switchManualCli(
  db: BridgeDb,
  identity: ConversationIdentity,
  newCli: CliKind,
  fallbackChain: { setActiveCli(chatKey: string, cli: string): void },
): void {
  applyManualCliSwitchHandoff(db, identity, newCli);
  fallbackChain.setActiveCli(identity.chatKey, newCli);
}

interface InteractiveFallbackExecution {
  identity: ConversationIdentity;
  chatKey: string;
  execute: (engine: InteractiveDispatchEngine) => Promise<ExecutionOutcome>;
  recoverPendingQueue: boolean;
  exhaustedOutcome: ExecutionOutcome;
  capacityContinuationId?: string;
  retainedPendingMessageIds?: number[];
}

async function dispatchInteractiveExecutionWithFallback(
  execution: InteractiveFallbackExecution,
  deps: InteractiveDispatchDeps,
  tried: Set<string>,
  authRequiredClis = new Set<string>(),
): Promise<ExecutionOutcome> {
  const { chatKey, identity } = execution;
  const { engines, fallbackChain, fallbackRequests, capacityFallbackAttempts, exhaustedChats, authRequiredChats, db, notify, onCliSwitched } = deps;
  fallbackRequests?.delete(chatKey);
  exhaustedChats?.delete(chatKey);
  authRequiredChats?.delete(chatKey);
  if (tried.size === 0) {
    capacityFallbackAttempts?.delete(chatKey);
    const pref = getUserCliPreference(db, identity);
    fallbackChain.resetToHead(chatKey);
    fallbackChain.setActiveCli(chatKey, pref);
  }

  const activeCli = fallbackChain.getActiveCli(chatKey) as CliKind;
  tried.add(activeCli);
  const engine = engines[activeCli];
  if (!engine) throw new Error(`No engine configured for CLI ${activeCli}`);
  let outcome: ExecutionOutcome;
  try {
    outcome = await execution.execute(engine);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    const decision = decideProviderRecovery(providerIdForBotName(activeCli), failure);
    if (!decision.reason) throw error;
    fallbackRequests?.set(chatKey, decision.reason);
    outcome = "failed";
  }

  const legacyAuthRequired = authRequiredChats?.has(chatKey) ?? false;
  const legacyCapacity = exhaustedChats?.has(chatKey) ?? false;
  const fallbackReason = fallbackRequests?.get(chatKey)
    ?? (legacyAuthRequired ? "auth_required" : legacyCapacity ? "capacity" : null);
  if (fallbackReason) {
    if (fallbackReason === "auth_required") authRequiredClis.add(activeCli);
    fallbackRequests?.delete(chatKey);
    exhaustedChats?.delete(chatKey);
    authRequiredChats?.delete(chatKey);
    const next = fallbackChain.nextUntriedAvailable(chatKey, tried) as CliKind | null;
    if (next) {
      prepareProviderHandoff(db, identity, next, `fallback_from_${activeCli}`);
      fallbackChain.setActiveCli(chatKey, next);
      // Legacy embeddings do not opt into durable capacity holding and retain
      // their existing progress notices. Managed capacity waits emit only the
      // final persisted waiting notice.
      if (fallbackReason !== "capacity" || !capacityFallbackAttempts) {
        const notice = fallbackReason === "auth_required"
          ? `${activeCli} needs re-authentication. Falling back to ${next}…`
          : fallbackReason === "capacity"
            ? `Switching to ${next} (${activeCli} at capacity)`
            : `Switching to ${next} after ${activeCli} became unavailable.`;
        await Promise.resolve(notify(notice)).catch((error) => console.warn("[interactive] fallback notice failed", error));
      }
      if (onCliSwitched) await Promise.resolve(onCliSwitched(next)).catch((error) => console.warn("[interactive] fallback switch callback failed", error));
      if (execution.recoverPendingQueue && engines[next].recoverPendingQueue) {
        markPendingFallbackResume(fallbackChain, chatKey, tried, authRequiredClis);
        try {
          const hasPending = await engines[next].recoverPendingQueue!(chatKey);
          if (hasPending) return "queued";
        } catch (error) {
          clearPendingFallbackResume(fallbackChain, chatKey);
          throw error;
        }
        clearPendingFallbackResume(fallbackChain, chatKey);
      }
      return dispatchInteractiveExecutionWithFallback(execution, deps, tried, authRequiredClis);
    }
    // Capacity recovery remains valid if a later eligible fallback needs auth:
    // the existing configured chain still contains a provider that can recover.
    if (fallbackReason === "capacity" || capacityFallbackAttempts?.has(chatKey)) {
      const attempt = capacityFallbackAttempts?.get(chatKey);
      if (attempt) {
        const heldReceipt = execution.recoverPendingQueue
          ? db.dequeueMsgs(identity.surfaceIdentity, chatKey)[0]
          : null;
        const retainedPendingMessageIds = execution.retainedPendingMessageIds
          ?? (heldReceipt ? [heldReceipt.id] : undefined);
        const isMixed = authRequiredClis.size > 0;
        const continuation = requestRunContinuation(db, {
          ...(execution.capacityContinuationId || heldReceipt ? { continuationId: execution.capacityContinuationId ?? `capacity-wait:${heldReceipt!.id}` } : {}),
          originRunId: attempt.runId,
          surfaceIdentity: identity.surfaceIdentity,
          chatKey,
          provider: attempt.provider ?? activeCli,
          ...providerCapacityWaitPolicy(attempt, isMixed),
          ...(retainedPendingMessageIds ? { retainedPendingMessageIds } : {}),
          delivery: { chatId: attempt.chatId, chatType: attempt.chatType, ...(attempt.threadId === undefined ? {} : { threadId: attempt.threadId }) },
        });
        if (claimCapacityWaitNotice(db, continuation.id)) {
          await notify(capacityWaitNotice(attempt.retryAfterSeconds, attempt.hasUnknownCapacityTiming, undefined, isMixed));
        }
        return "deferred";
      }
    }
    await notify(fallbackReason === "auth_required"
      ? `${activeCli} needs re-authentication. No remaining configured fallback provider is available.`
      : "No remaining configured fallback provider is available. Please try again later.");
    return execution.exhaustedOutcome;
  }

  return outcome;
}

function dispatchClaimedInteractiveExecution(
  message: PendingMessage,
  chatKey: string,
  deps: InteractiveDispatchDeps,
  tried: Set<string>,
  authRequiredClis = new Set<string>(),
): Promise<ExecutionOutcome> {
  // The ordinary wake must first enter its original native provider, not
  // whichever preference is currently selected for unrelated user input.
  const ordinaryKey = message.scheduledOccurrenceKey;
  if (ordinaryKey?.startsWith(RUN_CONTINUATION_PREFIX)) {
    const wake = listRunContinuations(deps.db, deps.surfaceIdentity ?? "telegram:interactive")
      .find(item => item.id === ordinaryKey.slice(RUN_CONTINUATION_PREFIX.length));
    if (wake && deps.engines[wake.provider]) {
      deps.fallbackChain.setActiveCli(chatKey, wake.provider);
      tried.add(wake.provider);
    }
  }
  const retainedPendingMessageIds = message.pendingIds && message.pendingIds.length > 0
    ? message.pendingIds
    : [message.id];
  return dispatchInteractiveExecutionWithFallback({
    identity: { surfaceIdentity: deps.surfaceIdentity ?? "telegram:interactive", chatKey },
    chatKey,
    recoverPendingQueue: false,
    exhaustedOutcome: "committed",
    capacityContinuationId: `capacity-wait:${message.id}`,
    retainedPendingMessageIds,
    execute: (engine) => engine.executeClaimedMessage(message),
  }, deps, tried, authRequiredClis);
}

function shouldLoadPassiveContext(turn: InteractiveTurnInput): boolean {
  return turn.surfaceIdentity.startsWith("discord:")
    && !turn.scheduledOccurrenceKey
    && !turn.text.trim().startsWith("/")
    && turn.surroundingContext === undefined;
}

async function loadPassiveContext(turn: InteractiveTurnInput, engine: InteractiveDispatchEngine): Promise<InteractiveTurnInput> {
  if (!shouldLoadPassiveContext(turn)) return turn;
  const client = engine.client;
  if (!client || !surfaceCapabilities(client).passiveSurroundingContext || typeof client.getSurroundingContext !== "function") return turn;
  try {
    const surroundingContext = await client.getSurroundingContext({
      channelId: String(turn.delivery.chatId),
      beforeMessageId: turn.messageId,
      ...(turn.conversationScopeId ? { guildId: turn.conversationScopeId } : {}),
    });
    return surroundingContext.length > 0 ? { ...turn, surroundingContext } : turn;
  } catch (error) {
    console.warn("[interactive] passive Discord surrounding context unavailable; continuing without it", error);
    return turn;
  }
}

export function dispatchInteractiveTurnWithFallback(
  turn: InteractiveTurnInput,
  deps: InteractiveDispatchDeps,
  tried = new Set<string>(),
  claimedMessage?: PendingMessage,
): Promise<ExecutionOutcome> {
  if (claimedMessage) {
    return dispatchClaimedInteractiveExecution(claimedMessage, turn.chatKey, deps, tried);
  }

  const chatKey = turn.chatKey;
  if (isResetTurn(turn)) clearInteractiveFallbackState(deps.fallbackChain, chatKey);
  let contextualTurnPromise: Promise<InteractiveTurnInput> | null = null;
  return dispatchInteractiveExecutionWithFallback({
    identity: { surfaceIdentity: turn.surfaceIdentity, chatKey },
    chatKey,
    recoverPendingQueue: true,
    exhaustedOutcome: "failed",
    execute: async (engine) => {
      const contextualTurn = await (contextualTurnPromise ??= loadPassiveContext(turn, engine));
      const context = contextualTurn.surroundingContext ?? [];
      let outcome: ExecutionOutcome | void = undefined;
      await withPassiveSurroundingContext(context, async () => {
        if (deps.legacyUpdate && !engine.handleInteractiveTurn && engine.handleUpdate) {
          outcome = await engine.handleUpdate(deps.legacyUpdate, chatKey);
        } else if (engine.handleInteractiveTurn) {
          outcome = await engine.handleInteractiveTurn(contextualTurn);
        } else {
          throw new Error(`interactive engine ${deps.fallbackChain.getActiveCli(chatKey)} does not accept neutral turns`);
        }
      });
      return outcome ?? "committed";
    },
  }, deps, tried);
}

export interface UnifiedTelegramUpdateEngine {
  readonly kind: string;
  readonly client: Pick<MessagingPlatform, "answerCallbackQuery">;
  handleUpdate(update: TelegramUpdate, chatKey?: string): Promise<void>;
}

export async function handleUnavailableCliUpdate(
  update: TelegramUpdate,
  client: Pick<MessagingPlatform, "answerCallbackQuery">,
  sendUnavailableMessage: (chatId: number | string, threadId?: number | string) => Promise<void>,
): Promise<boolean> {
  const callbackQueryId = update.callback_query?.id;
  if (callbackQueryId) {
    await client.answerCallbackQuery({
      callback_query_id: callbackQueryId,
      text: "No CLI is currently available. Authenticate or install a CLI, then run /cli again.",
    });
    return true;
  }
  const message = update.message;
  if (!message) return false;
  await sendUnavailableMessage(message.chat.id, message.message_thread_id);
  return true;
}

function providerControlTarget(update: TelegramUpdate): { action: "model" | "effort"; targetKind: CliKind } | null {
  const data = String(update.callback_query?.data ?? "");
  const [action, targetKind] = data.split(":");
  if ((action !== "model" && action !== "effort") || !isValidCliKind(targetKind)) return null;
  return { action, targetKind };
}

/** Keep Telegram controls on the engine callback path, outside conversational turns. */
export async function dispatchUnifiedTelegramUpdate(
  update: TelegramUpdate,
  chatKey: string,
  surfaceIdentity: string,
  engine: UnifiedTelegramUpdateEngine,
  dispatchMessage: (turn: InteractiveTurnInput) => Promise<void>,
  receiptId?: number,
): Promise<void> {
  if (update.callback_query) {
    const control = providerControlTarget(update);
    if (control && control.targetKind !== engine.kind) {
      await engine.client.answerCallbackQuery({
        callback_query_id: update.callback_query.id,
        text: `Stale ${control.action} menu: active provider is ${engine.kind}. Reopen /${control.action === "model" ? "models" : "effort"}.`,
      });
      return;
    }
    await engine.handleUpdate(update, chatKey);
    return;
  }
  const turn = adaptTelegramUpdate(update, surfaceIdentity, chatKey);
  if (turn) {
    if (receiptId !== undefined) turn.scheduledOccurrenceKey = `${EVENT_RECEIPT_CORRELATION_PREFIX}${receiptId}`;
    await dispatchMessage(turn);
  }
}

/** Compatibility boundary for legacy Telegram callers. New surfaces pass a neutral turn. */
export function dispatchInteractiveWithFallback(
  update: TelegramUpdate,
  chatKey: string,
  deps: InteractiveDispatchDeps,
  tried = new Set<string>(),
  claimedMessage?: PendingMessage,
): Promise<ExecutionOutcome> {
  const turn = adaptTelegramUpdate(update, "telegram:interactive", chatKey);
  if (!turn) return Promise.resolve(claimedMessage ? "committed" : "failed");
  return dispatchInteractiveTurnWithFallback(turn, { ...deps, legacyUpdate: update }, tried, claimedMessage);
}

function isResetTurn(turn: InteractiveTurnInput): boolean {
  const command = turn.text.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return command === "/reset" || command.startsWith("/reset@");
}

export function dispatchClaimedInteractiveWithFallback(
  message: PendingMessage,
  chatKey: string,
  deps: InteractiveDispatchDeps,
): Promise<ExecutionOutcome> {
  const resumedProgress = consumePendingFallbackResume(deps.fallbackChain, chatKey);
  return dispatchClaimedInteractiveExecution(
    message,
    chatKey,
    deps,
    resumedProgress?.tried ?? new Set(),
    resumedProgress?.authRequiredClis ?? new Set(),
  );
}
