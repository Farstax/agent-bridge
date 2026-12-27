/**
 * PURPOSE: Interactive bot — single Telegram bot with switchable CLI routing.
 * Handles /switch and /cli commands; routes all other messages to the active CLI engine.
 * NEIGHBORS: src/index-interactive.ts, src/db.ts, src/engine.ts
 */

import { WORKSTREAM_COLLABORATION_PREFIX, type BridgeDb } from "./db.js";
import { hasLegacyRolloutFence, RolloutAdmissionError } from "./rolloutAdmissionGate.js";
import { collaborationTaskExecution } from "./workstreamCollaboration.js";
import type { TelegramChatDestinations } from "./telegramChatDestinations.js";
import type { TelegramUpdate } from "./types.js";
import { buildTelegramCommands } from "./commands.js";
import { ProviderFallbackChain, prepareProviderHandoff } from "./providerFallback.js";
import type { BridgeEngine, ExecutionOutcome, InteractiveProviderRouting, PendingMessage } from "./engine.js";
import { adaptTelegramUpdate, EVENT_RECEIPT_CORRELATION_PREFIX, type InteractiveSurroundingContextMessage, type InteractiveTurnInput } from "./interactiveIngress.js";
import { surfaceCapabilities, type MessagingPlatform } from "./platform.js";
import { withPassiveSurroundingContext } from "./workspaceContext.js";
import type { ConversationIdentity } from "./conversationIdentity.js";
import { RUN_CONTINUATION_PREFIX, listRunContinuations } from "./runContinuation.js";

export type CliKind = "codex" | "claude" | "antigravity" | "grok" | "cursor" | "opencode" | "custom-acp";
export type InteractiveCommandRegistration = {
  commands: Array<{ command: string; description: string }>;
  scope?: { type: "all_group_chats" | "all_chat_administrators" } | { type: "chat" | "chat_administrators"; chat_id: number };
};

const VALID_CLI_KINDS: CliKind[] = ["codex", "claude", "antigravity", "grok", "cursor", "opencode", "custom-acp"];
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

function writeCliPreference(db: BridgeDb, identity: ConversationIdentity, cli: CliKind, value: "?" | "bridge_admit(?)"): void {
  db.raw
    .prepare(
      `INSERT INTO bridge_state (surface_identity, chat_id, interactive_cli_preference) VALUES (?, ?, ${value})
       ON CONFLICT (surface_identity, chat_id) DO UPDATE SET interactive_cli_preference = excluded.interactive_cli_preference`
    )
    .run(identity.surfaceIdentity, identity.chatKey, cli);
}

export function setUserCliPreference(db: BridgeDb, identity: ConversationIdentity, cli: CliKind): void {
  writeCliPreference(db, identity, cli, "?");
}

/** A new explicit selection, unlike an already-admitted Run's settlement. */
export function setManagedCliPreference(db: BridgeDb, identity: ConversationIdentity, cli: CliKind): void {
  db.runInTransaction(() => {
    if (hasLegacyRolloutFence(db.raw)) throw new RolloutAdmissionError();
    writeCliPreference(db, identity, cli, "bridge_admit(?)");
  });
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

/** undefined is an unauthorised actor; null is authorised without a chat. */
export function resolveAuthorizedTelegramChatKey(
  update: TelegramUpdate,
  allowedUserIds: ReadonlySet<string>,
  destinations: Pick<TelegramChatDestinations, "canonical">,
): string | null | undefined {
  if (!isAuthorizedInteractiveUpdate(update, allowedUserIds)) return undefined;
  const message = update.message ?? update.callback_query?.message;
  return message?.chat.type === "supergroup" && message.message_thread_id == null
    ? destinations.canonical(message.chat.id) : resolveUpdateChatKey(update);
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
  handleInteractiveTurn?: (turn: InteractiveTurnInput, routing?: InteractiveProviderRouting) => Promise<ExecutionOutcome | void>;
  executePromptAsync?: BridgeEngine["executePromptAsync"];
  handleUpdate?: (update: TelegramUpdate, chatKey?: string) => Promise<ExecutionOutcome | void>;
  executeClaimedMessage(message: PendingMessage, routing?: InteractiveProviderRouting): Promise<ExecutionOutcome>;
  recoverPendingQueue?: (chatKey: string, activeContinuationId?: string, claimToken?: string) => Promise<boolean>;
}

export interface InteractiveDispatchDeps {
  surfaceIdentity?: string;
  engines: Record<string, InteractiveDispatchEngine>;
  fallbackChain: ProviderFallbackChain;
  deferCapacity?: boolean;
  fetchCodexCapacityResetAt?: () => Promise<string | null>;
  db: BridgeDb;
  notify: (msg: string) => Promise<void> | void;
  onCliSwitched?: (newCli: CliKind) => Promise<void> | void;
  legacyUpdate?: TelegramUpdate;
}

/**
 * Wake a capacity-held admission without manufacturing a second interactive
 * turn. Each engine observes the same durable queue and handler, so a fresh
 * queue claim re-enters the normal fallback chain.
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

export { capacityWaitNotice } from "./providers/capacityRetryTiming.js";

export function applyManualCliSwitchHandoff(db: BridgeDb, identity: ConversationIdentity, newCli: CliKind): void {
  db.runInTransaction(() => {
    // Authorize the explicit new selection before clearing its target
    // binding or the handoff owner's process-local fallback telemetry.
    // Handoff uses the supplied target, never the previous preference.
    setManagedCliPreference(db, identity, newCli);
    prepareProviderHandoff(db, identity, newCli, "manual_switch");
  });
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

/** Select initial provider and pass authorised candidates into the existing
 * Core Run owner. No adapter retries, Run re-entry or per-chat retry budget. */
function interactiveRoute(
  identity: ConversationIdentity, deps: InteractiveDispatchDeps, ordinaryKey?: string | null,
): { engine: InteractiveDispatchEngine; routing: InteractiveProviderRouting } {
  const { chatKey } = identity;
  const { db, fallbackChain, engines } = deps;
  const wake = ordinaryKey?.startsWith(RUN_CONTINUATION_PREFIX)
    ? listRunContinuations(db, identity.surfaceIdentity).find(item => item.id === ordinaryKey.slice(RUN_CONTINUATION_PREFIX.length))
    : undefined;
  const collaboration = ordinaryKey?.startsWith(WORKSTREAM_COLLABORATION_PREFIX) ? collaborationTaskExecution(db, ordinaryKey) : undefined;
  const independent = Boolean(ordinaryKey?.startsWith(WORKSTREAM_COLLABORATION_PREFIX) ||
    (wake && db.getActiveWorkstreamCollaborationForRun(wake.originRunId)));
  if (!independent) {
    fallbackChain.resetToHead(chatKey);
    fallbackChain.setActiveCli(chatKey, wake?.provider ?? getUserCliPreference(db, identity));
  }
  const selected = collaboration?.resumeProvider ?? collaboration?.provider;
  const preferred = getStoredCliPreference(db, identity);
  const explicitOpenCode = (wake?.provider ?? selected ?? preferred) === "opencode";
  if (explicitOpenCode && !fallbackChain.configuredChain().includes("opencode")) {
    throw new Error("OpenCode provider not configured; reconnect or explicitly select another provider");
  }
  const provider = wake?.provider ?? (independent
    ? (selected && engines[selected] && fallbackChain.configuredChain().includes(selected) ? selected
      : fallbackChain.getChain().find(candidate => candidate === preferred) ?? fallbackChain.getChain().find(candidate => candidate !== "opencode") ?? fallbackChain.configuredChain()[0])
    : fallbackChain.getActiveCli(chatKey)) as CliKind;
  const engine = engines[provider];
  if (!engine) throw new Error(`No engine configured for CLI ${provider}`);
  const deferCapacity = deps.deferCapacity === true;
  return { engine, routing: {
    providers: fallbackChain.configuredChain().filter((candidate): candidate is CliKind => isValidCliKind(candidate) && !!engines[candidate] && (provider === "opencode" ? candidate === provider : candidate !== "opencode")),
    available: candidate => fallbackChain.getChain().includes(candidate),
    engineForProvider: candidate => {
      const target = engines[candidate];
      if (!target?.executePromptAsync) throw new Error(`No Core provider engine configured for ${candidate}`);
      return { executePromptAsync: target.executePromptAsync.bind(target) };
    },
    deferCapacity, notify: deps.notify, fetchCodexCapacityResetAt: deps.fetchCodexCapacityResetAt,
    onFallback: async (reason, from, to) => {
      if (independent) return;
      fallbackChain.setActiveCli(chatKey, to);
      if (reason !== "capacity" || !deferCapacity) {
        const notice = reason === "auth_required"
          ? `${from} needs re-authentication. Falling back to ${to}…`
          : reason === "capacity" ? `Switching to ${to} (${from} at capacity)`
          : `Switching to ${to} after ${from} became unavailable.`;
        await Promise.resolve(deps.notify(notice)).catch(error => console.warn("[interactive] fallback notice failed", error));
      }
      if (deps.onCliSwitched) await Promise.resolve(deps.onCliSwitched(to)).catch(error => console.warn("[interactive] fallback notification failed", error));
    },
  } };
}

function dispatchClaimedInteractiveExecution(
  message: PendingMessage, chatKey: string, deps: InteractiveDispatchDeps,
): Promise<ExecutionOutcome> {
  const { engine, routing } = interactiveRoute({ surfaceIdentity: deps.surfaceIdentity ?? "telegram:interactive", chatKey }, deps, message.scheduledOccurrenceKey);
  return engine.executeClaimedMessage(message, routing);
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
): Promise<ExecutionOutcome> {
  const { engine, routing } = interactiveRoute({ surfaceIdentity: turn.surfaceIdentity, chatKey: turn.chatKey }, deps, turn.scheduledOccurrenceKey);
  return (async (): Promise<ExecutionOutcome> => {
    const contextualTurn = await loadPassiveContext(turn, engine);
    let outcome: ExecutionOutcome | void = undefined;
    await withPassiveSurroundingContext(contextualTurn.surroundingContext ?? [], async () => {
      if (deps.legacyUpdate && !engine.handleInteractiveTurn && engine.handleUpdate) {
        outcome = await engine.handleUpdate(deps.legacyUpdate, turn.chatKey);
      } else if (engine.handleInteractiveTurn) {
        outcome = await engine.handleInteractiveTurn(contextualTurn, routing);
      } else throw new Error("interactive engine does not accept neutral turns");
    });
    return outcome ?? "committed";
  })();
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
  const [rawAction, targetKind] = data.split(":");
  if (!isValidCliKind(targetKind)) return null;
  if (rawAction === "model" || rawAction === "acpm" || rawAction === "acpmd" || rawAction === "acpmp") {
    return { action: "model", targetKind };
  }
  if (rawAction === "effort" || rawAction === "acpe" || rawAction === "acped") {
    return { action: "effort", targetKind };
  }
  return null;
}

/** Keep Telegram controls on the engine callback path, outside conversational turns. */
export async function dispatchUnifiedTelegramUpdate(
  update: TelegramUpdate,
  chatKey: string,
  surfaceIdentity: string,
  engine: UnifiedTelegramUpdateEngine,
  dispatchMessage: (turn: InteractiveTurnInput) => Promise<ExecutionOutcome | void>,
  receiptId?: number,
): Promise<ExecutionOutcome | void> {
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
    return dispatchMessage(turn);
  }
}

/** Compatibility boundary for legacy Telegram callers. New surfaces pass a neutral turn. */
export function dispatchInteractiveWithFallback(
  update: TelegramUpdate,
  chatKey: string,
  deps: InteractiveDispatchDeps,
): Promise<ExecutionOutcome> {
  const turn = adaptTelegramUpdate(update, "telegram:interactive", chatKey);
  if (!turn) return Promise.resolve("failed");
  return dispatchInteractiveTurnWithFallback(turn, { ...deps, legacyUpdate: update });
}

export function dispatchClaimedInteractiveWithFallback(
  message: PendingMessage,
  chatKey: string,
  deps: InteractiveDispatchDeps,
): Promise<ExecutionOutcome> {
  return dispatchClaimedInteractiveExecution(message, chatKey, deps);
}
