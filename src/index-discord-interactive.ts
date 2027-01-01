/**
 * PURPOSE: Interactive Discord bot — a single bot that routes messages to the
 * user's preferred CLI (codex | claude | antigravity) per channel, with
 * one-tap switching via Discord button components.
 *
 * Mirrors src/index-interactive.ts for Telegram, adapted for Discord's
 * push-based WebSocket transport and component interaction model.
 *
 * Environment variables (see .env.discord-interactive.example):
 *   DISCORD_BOT_TOKEN            — required
 *   DISCORD_APPLICATION_ID       — required
 *   DISCORD_GUILD_ID             — optional; instant slash command propagation
 *   DISCORD_ALLOWED_USER_IDS     — comma-separated Discord snowflake user IDs
 *   INTERACTIVE_CLI_CHAIN        — comma-separated fallback order (default: codex,claude,antigravity,grok,cursor)
 *   CODEX_ACP_COMMAND / CLAUDE_ACP_COMMAND / AGY_ACP_COMMAND — CLI binary paths
 *   DB_PATH                      — SQLite for session/lock/CLI-preference state
 *   BRIDGE_EXECUTION_MODE        — "safe" | "trusted"
 */

import dotenv from "dotenv";
import { isRolloutAdmissionRefusal, rolloutAllowsNativeDispatch } from "./rolloutAdmissionGate.js";
import { applyInteractiveModelControl, buildModelsText, buildModelKeyboard, readModelPreference, getBridgeProjectDir } from "./bridge.js";
import { openProductionDb } from "./db.js";
import { isShutdownRequested, requestServiceShutdown, shutdownCliProcessesAndWait } from "./cliSupervisor.js";
import { loadBotsConfig, resolveBusyMessageMode, resolveExecutionMode, resolveExecutionCapacityConfig, validateBusyMessageModeEnv } from "./config.js";
import { openExecutionCapacityCoordinator } from "./executionCapacity.js";
import { DiscordClient, discordModelComponents, resolveDiscordModelControl, MAX_DISCORD_MESSAGE_LENGTH, type DiscordUpdate } from "./discord.js";
import { BridgeEngine } from "./engine.js";
import { prepareInteractiveAcpConfigControl } from "./interactiveAcpConfig.js";
import { getAcpSessionConfigOption } from "./acp/sessionConfig.js";
import { defaultSoulPath, loadSoulContext, normalizeSoulMode } from "./soul.js";
import { ProviderFallbackChain } from "./providerFallback.js";
import "./interactiveCliAuthStartup.js";
import { getAvailableCliKinds } from "./interactiveCliAuth.js";
import {
  getUserCliPreference,
  buildCliStatusText,
  handleCliSwitchCallback,
  dispatchInteractiveTurnWithFallback,
  dispatchClaimedInteractiveWithFallback,
  resumeCapacityHeldQueue,
  switchManualCli,
  type CliKind,
} from "./interactiveBot.js";
import type { BridgeConfig, BotKind } from "./types.js";
import { adaptDiscordMessage, type InteractiveTurnInput } from "./interactiveIngress.js";
import { isBusyMessageModeSelection, resolveLaneBusyMessageMode, setLaneBusyMessageMode, type BusyMessageMode } from "./busyMessageMode.js";
import { resolveDiscordStartInteraction } from "./discordStart.js";
import { parseCliChain, interactiveChainKinds } from "./providers/selection.js";
import { deriveConversationOwnerKey } from "./conversationOwnerKey.js";
import { ScheduledRoutineRunner, buildScheduledInteractiveTurn } from "./scheduledRoutines.js";
import { RunContinuationRunner, buildDiscordRunContinuationTurn } from "./runContinuation.js";
import { fetchCodexCapacityResetAt } from "./codexUsage.js";

import { nativeActorIds } from "./interactiveEnv.js";

dotenv.config({
  path: process.env.BRIDGE_ENV_FILE || ".env.discord-interactive",
  override: false,
});


// ── Config ───────────────────────────────────────────────────────────────────

const token = process.env.DISCORD_BOT_TOKEN;
if (!token) throw new Error("DISCORD_BOT_TOKEN is required");

const applicationId = process.env.DISCORD_APPLICATION_ID;
if (!applicationId) throw new Error("DISCORD_APPLICATION_ID is required");

const allowedUserIds = new Set(nativeActorIds("discord:interactive"));
const engineAllowedUserIds = new Set<string>(allowedUserIds);

const dbPath = process.env.DB_PATH || `${getBridgeProjectDir()}/.data/bridge.sqlite`;
const executionMode = resolveExecutionMode("codex", process.env);
validateBusyMessageModeEnv(process.env);
const busyMessageMode = resolveBusyMessageMode(process.env);
const executionCapacity = resolveExecutionCapacityConfig(process.env);
const config: BridgeConfig = {
  allowedUserIds: engineAllowedUserIds,
  serviceEnvFile: null,
  serviceKind: null,
  pollIntervalMs: 1_000,
  executionMode,
  busyMessageMode,
  dbPath,
  bots: loadBotsConfig(process.env),
};

const soulContext = loadSoulContext({
  mode: normalizeSoulMode(process.env.AGENT_BRIDGE_SOUL_MODE),
  path: process.env.AGENT_BRIDGE_SOUL_PATH || defaultSoulPath(getBridgeProjectDir()),
});
if (soulContext) console.log(`[discord-interactive] loaded SOUL.md context (${soulContext.length} chars)`);

const db = openProductionDb(dbPath, {
  serviceId: "discord:interactive",
  installationId: process.env.AGENT_BRIDGE_INSTALLATION_ID,
  requireInstallationIdentity: process.env.NODE_ENV === "production" && Boolean(process.env.AGENT_BRIDGE_INSTALLATION_ID?.trim()),
  databaseRole: "interactive",
});
const executionCapacityDb = openExecutionCapacityCoordinator(executionCapacity, dbPath, db, {
  serviceId: "discord:interactive",
  installationId: process.env.AGENT_BRIDGE_INSTALLATION_ID,
  requireInstallationIdentity: process.env.NODE_ENV === "production" && Boolean(process.env.AGENT_BRIDGE_INSTALLATION_ID?.trim()),
  databaseRole: "interactive",
});

// ── Fallback chain ────────────────────────────────────────────────────────────

const cliChain = parseCliChain(
  process.env.INTERACTIVE_CLI_CHAIN,
  { allowed: interactiveChainKinds(), fallback: ["codex", "claude", "antigravity", "grok", "cursor"] },
);
const fallbackChain = new ProviderFallbackChain(cliChain, db, "discord:interactive", (cli) => getAvailableCliKinds().has(cli as CliKind));
let scheduledRoutineRunner: ScheduledRoutineRunner | null = null;
let runContinuationRunner: RunContinuationRunner | null = null;
// ── DiscordClient ─────────────────────────────────────────────────────────────

const updatesInFlight = new Set<Promise<void>>();
const UPDATE_REFUSAL = "Workspace update in progress. Please try again after the update completes.";
const client = new DiscordClient({
  token,
  applicationId,
  guildId: process.env.DISCORD_GUILD_ID,
  onUpdate: (update: DiscordUpdate) => {
    if (isShutdownRequested()) return;
    const operation = handleDiscordUpdate(update).catch((err) => console.error("[discord-interactive] update handling failed", err));
    updatesInFlight.add(operation);
    void operation.then(() => updatesInFlight.delete(operation), () => updatesInFlight.delete(operation));
  },
  onReady: () => {
    if (isShutdownRequested()) return;
    console.log("[discord-interactive] gateway ready");
    registerCommands().catch((err) =>
      console.warn("[discord-interactive] command registration failed", err),
    );
    if (isShutdownRequested()) return;
    scheduledRoutineRunner?.start();
    runContinuationRunner?.start();
  },
  onError: (err) => console.error("[discord-interactive] gateway error", err),
});

// ── Engines ───────────────────────────────────────────────────────────────────

const CLI_KINDS: CliKind[] = interactiveChainKinds();
const engines = Object.fromEntries(
  CLI_KINDS.map((kind) => [
    kind,
    new BridgeEngine(
      {
        kind,
        surfaceIdentity: "discord:interactive",
        isolatedConversationDirectories: true,
        botConfig: { ...config.bots[kind as BotKind], token },
        allowedUserIds: engineAllowedUserIds,
        executionMode: resolveExecutionMode(kind as BotKind, process.env),
        busyMessageMode,
        pollIntervalMs: 1_000,
        soulContext,
        fullConfig: config,
        maxConcurrentExecutions: executionCapacity.maxConcurrentExecutions,
        executionCapacityDb: executionCapacityDb ?? undefined,
        hooks: {
          onRunInterrupted: async (run) => { await client.sendMessage({
            chat_id: run.chat_id,
            text: "⚠️ **Agent bridge restarted.** The active task was interrupted. You can reply with `provide update` or `continue` to resume.",
          }); },
        },
      },
      db,
      client,
    ),
  ]),
) as Record<CliKind, BridgeEngine>;

for (const engine of Object.values(engines)) {
  engine.setQueuedMessageHandler(async (queued) => {
    return dispatchClaimedInteractiveWithFallback(queued, queued.chatKey, {
      surfaceIdentity: "discord:interactive", engines, fallbackChain, deferCapacity: true, fetchCodexCapacityResetAt, db,
      notify: async (msg) => { await client.sendMessage({ chat_id: queued.chatKey, text: msg }); },
    });
  });
}

const startupQueueRecovery = engines.codex.recoverPendingQueues()
  .catch((error) => console.error("[discord-interactive] startup queue recovery failed", error));

const scheduledOwnerKey = deriveConversationOwnerKey("discord:interactive", engineAllowedUserIds);
const scheduledActorId = allowedUserIds.values().next().value;
if (scheduledOwnerKey && scheduledActorId) {
  scheduledRoutineRunner = new ScheduledRoutineRunner(
    db,
    "discord:interactive",
    async (routine, intendedAt, occurrenceKey) => {
      if (routine.ownerKey !== scheduledOwnerKey) {
        console.warn(`[scheduled-routines] owner mismatch for ${routine.id}; Discord occurrence skipped`);
        return;
      }
      if (routine.kind !== "companion") {
        await client.sendMessage({
          chat_id: routine.chatKey,
          text: `Scheduled autonomous routine **${routine.name}** was skipped because first-class autonomy supervision is not available on Discord.`,
        });
        return;
      }
      const turn = buildScheduledInteractiveTurn(routine, intendedAt, scheduledActorId, occurrenceKey);
      return await dispatchInteractiveTurnWithFallback(turn, {
        engines,
        fallbackChain,
        deferCapacity: true,
        fetchCodexCapacityResetAt,
        db,
        notify: async (msg) => { await client.sendMessage({ chat_id: routine.chatKey, text: msg }); },
      });
    },
  );
}

if (scheduledActorId) {
  runContinuationRunner = new RunContinuationRunner(
    db,
    "discord:interactive",
    async (continuation) => {
    if (continuation.capacityWait) {
      return resumeCapacityHeldQueue(continuation, { engines, fallbackChain, db });
      }
      const provider = continuation.provider as CliKind;
      if (!engines[provider]) throw new Error(`continuation provider is unavailable: ${provider}`);
      fallbackChain.setActiveCli(continuation.chatKey, provider);
      const turn = buildDiscordRunContinuationTurn(continuation, scheduledActorId);
      return dispatchInteractiveTurnWithFallback(turn, {
        engines,
        fallbackChain,
        deferCapacity: true,
        fetchCodexCapacityResetAt,
        db,
        notify: async (msg) => { await client.sendMessage({ chat_id: continuation.chatKey, text: msg }); },
      });
    },
    undefined,
    {
      recoverPendingQueue: (chatKey) => engines.codex.recoverPendingQueue(chatKey),
      recoverPendingQueues: () => engines.codex.recoverPendingQueues(),
      onCapacityExpired: async (continuation) => {
        await client.sendMessage({ chat_id: continuation.chatKey, text: "I could not retry your task before the provider recovery window expired. Please send it again when you are ready." });
      },
    },
  );
}

// ── Slash command registration ────────────────────────────────────────────────

async function registerCommands(): Promise<void> {
  await client.setMyCommands({
    commands: buildDiscordInteractiveCommands(),
  });
}

function buildDiscordInteractiveCommands() {
  return [
    {
      name: "cli",
      description: "Show the active CLI or switch to another",
      type: 1,
      options: [{
        name: "to",
        description: "CLI to switch to",
        type: 3,
        required: false,
        choices: [
          { name: "codex", value: "codex" },
          { name: "claude", value: "claude" },
          { name: "antigravity", value: "antigravity" },
        ],
      }],
    },
    { name: "reset",  description: "Reset session and clear pending work", type: 1 },
    { name: "models", description: "Show available models",            type: 1 },
    {
      name: "start",
      description: "Start a bounded run from explicit context",
      type: 1,
      options: [{ name: "payload", description: "URL-safe bounded context", type: 3, required: false }],
    },
    { name: "stop",   description: "Abort the running CLI execution",  type: 1 },
    { name: "queue_mode", description: "Set busy-message handling", type: 1 },
  ];
}

// ── Button components ─────────────────────────────────────────────────────────

function buildCliComponents(activeCli: CliKind) {
  return [{
    type: 1,
    components: CLI_KINDS.map((cli) => ({
      type: 2,
      label: cli === activeCli ? `✓ ${cli}` : cli,
      style: cli === activeCli ? 1 : 2,
      custom_id: `cli:${cli}`,
      disabled: cli === activeCli,
    })),
  }];
}

function queueModeText(mode: BusyMessageMode): string {
  return `Busy-message mode: ${mode}. This applies to new messages while this lane is busy.`;
}

function buildQueueModeComponents(active: BusyMessageMode) {
  const modes: BusyMessageMode[] = ["augment", "interrupt", "queue"];
  return [{
    type: 1,
    components: modes.map((mode) => ({ type: 2, style: 2, label: mode === active ? `✓ ${mode}` : mode, custom_id: `queue_mode:${mode}` })),
  }, {
    type: 1,
    components: [{ type: 2, style: 2, label: "Use configured default", custom_id: "queue_mode:reset" }],
  }];
}

// ── Update router ─────────────────────────────────────────────────────────────

async function handleDiscordUpdate(update: DiscordUpdate): Promise<void> {
  if (update.type === "MESSAGE_CREATE") {
    await handleMessage(update.data);
    return;
  }
  if (update.type === "INTERACTION_CREATE") {
    await handleInteraction(update.data);
    return;
  }
}

// ── Message handler ───────────────────────────────────────────────────────────

function describeDiscordMessageForLog(d: any, reason?: string) {
  const content = String(d.content ?? "").trim();
  return {
    id: d.id ? String(d.id) : undefined,
    channelId: d.channel_id ? String(d.channel_id) : undefined,
    guildId: d.guild_id ? String(d.guild_id) : undefined,
    authorId: d.author?.id ? String(d.author.id) : undefined,
    authorBot: Boolean(d.author?.bot),
    content: content ? "text" : "empty",
    contentLength: content.length,
    attachmentCount: Array.isArray(d.attachments) ? d.attachments.length : 0,
    reason,
  };
}

async function handleMessage(d: any): Promise<void> {
  const authorId = String(d.author?.id ?? "");
  if (!allowedUserIds.has(authorId)) {
    console.log("[discord-interactive] update.ignored", JSON.stringify(describeDiscordMessageForLog(d, "unauthorized_author")));
    return;
  }
  if (d.author?.bot) {
    console.log("[discord-interactive] update.ignored", JSON.stringify(describeDiscordMessageForLog(d, "bot_author")));
    return;
  }

  const content = String(d.content ?? "").trim();
  const hasAttachments = Array.isArray(d.attachments) && d.attachments.length > 0;
  if (!content && !hasAttachments) {
    console.log("[discord-interactive] update.ignored", JSON.stringify(describeDiscordMessageForLog(d, "empty_content")));
    return;
  }
  console.log("[discord-interactive] update.received", JSON.stringify(describeDiscordMessageForLog(d)));

  const channelId = String(d.channel_id ?? "");

  const turn = adaptDiscordMessage(d, "discord:interactive");
  if (!turn) return;
  const stop = content.toLowerCase() === "/stop" || content.toLowerCase() === "/cancel";
  if (!stop && !rolloutAllowsNativeDispatch(db.raw)) {
    await client.sendMessage({ chat_id: channelId, text: UPDATE_REFUSAL });
    return;
  }

  await dispatchInteractiveTurnWithFallback(turn, {
    engines,
    fallbackChain,
    deferCapacity: true,
    fetchCodexCapacityResetAt,
    db,
    notify: async (msg) => {
      await client.sendMessage({ chat_id: channelId, text: msg });
    },
    onCliSwitched: async (_newCli) => {
      // Slash command list doesn't change per-CLI on Discord — no-op
    },
  });
}

// ── Interaction handler ───────────────────────────────────────────────────────

async function refuseInteraction(d: any): Promise<void> {
  await client.answerCallbackQuery({ interaction_id: d.id, interaction_token: d.token, type: 4,
    data: { content: UPDATE_REFUSAL, flags: 64 } });
}

function selectedModelProvider(channelId: string): CliKind | null {
  const preferred = getUserCliPreference(db, { surfaceIdentity: "discord:interactive", chatKey: channelId });
  const available = fallbackChain.getChain();
  if (preferred === "opencode") return available.includes(preferred) ? preferred : null;
  return (available.includes(preferred) ? preferred : available.find(kind => kind !== "opencode")) as CliKind | undefined ?? null;
}

function modelMenu(kind: CliKind, channelId: string, userId: string, page = 0, filter?: string) {
  const identity = { surfaceIdentity: "discord:interactive", chatKey: channelId };
  const { value, providerDefault } = readModelPreference(db, kind, identity);
  const markup = getAcpSessionConfigOption(kind, "model")
    ? buildModelKeyboard(kind, [], value, providerDefault, false, { page, filter })
    : { inline_keyboard: [] };
  const text = buildModelsText(kind, { db, config, identity, page, filter });
  return { content: text.slice(0, MAX_DISCORD_MESSAGE_LENGTH), components: discordModelComponents(markup, token!, userId, channelId) };
}

async function handleInteraction(d: any): Promise<void> {
  const interactionType = d.type as number;

  if (interactionType === 3) {
    const customId = String(d.data?.custom_id ?? "");
    const userId = String(d.member?.user?.id ?? d.user?.id ?? "");
    if (!allowedUserIds.has(userId)) return;
    const channelId = String(d.channel_id ?? "");
    if (!rolloutAllowsNativeDispatch(db.raw)) { await refuseInteraction(d); return; }
    if (customId.startsWith("m:")) {
      const refusal = async (content: string) => client.answerCallbackQuery({
        interaction_id: d.id, interaction_token: d.token, type: 4, data: { content, flags: 64 },
      });
      const data = resolveDiscordModelControl(customId, token!, userId, channelId);
      if (!data) { await refusal("This model control has expired. Run /models again."); return; }
      let applied;
      try {
        applied = db.runInTransaction(() => {
          if (!rolloutAllowsNativeDispatch(db.raw)) throw new Error(UPDATE_REFUSAL);
          const kind = selectedModelProvider(channelId);
          if (!kind) return null;
          const result = applyInteractiveModelControl(db, kind, { surfaceIdentity: "discord:interactive", chatKey: channelId }, data);
          return { kind, result };
        });
      } catch {
        await refusal("Model settings could not be confirmed. Run /models again.");
        return;
      }
      if (!applied?.result) { await refusal("Invalid model choice."); return; }
      if ("error" in applied.result) { await refusal(applied.result.error); return; }
      await client.answerCallbackQuery({ interaction_id: d.id, interaction_token: d.token, type: 7,
        data: modelMenu(applied.kind, channelId, userId, applied.result.page, applied.result.filter) });
      return;
    }
    if (customId.startsWith("queue_mode:")) {
      const value = customId.slice("queue_mode:".length);
      if (!isBusyMessageModeSelection(value)) return;
      let effective;
      try {
        effective = setLaneBusyMessageMode(db, "discord:interactive", channelId, value, busyMessageMode);
      } catch (error) {
        if (!isRolloutAdmissionRefusal(error)) throw error;
        await refuseInteraction(d);
        return;
      }
      await client.answerCallbackQuery({ interaction_id: d.id, interaction_token: d.token, type: 7,
        data: { content: queueModeText(effective), components: buildQueueModeComponents(effective) } });
      return;
    }
    const newCli = handleCliSwitchCallback(customId);
    if (!newCli) return;
    try {
      switchManualCli(db, { surfaceIdentity: "discord:interactive", chatKey: channelId }, newCli, fallbackChain);
    } catch (error) {
      if (!isRolloutAdmissionRefusal(error)) throw error;
      await refuseInteraction(d);
      return;
    }

    await client.answerCallbackQuery({
      interaction_id: d.id,
      interaction_token: d.token,
      type: 7,
      data: {
        content: buildCliStatusText(newCli),
        components: buildCliComponents(newCli),
      },
    }).catch((err) => console.warn("[discord-interactive] button ACK failed", err));
    return;
  }

  if (interactionType === 2) {
    const commandName = String(d.data?.name ?? "");
    const userId = String(d.member?.user?.id ?? d.user?.id ?? "");
    if (!allowedUserIds.has(userId)) return;

    const channelId = String(d.channel_id ?? "");
    const readOnly = commandName === "queue_mode" ||
      (commandName === "cli" && !d.data?.options?.find((o: any) => o.name === "to")?.value);
    if (commandName !== "stop" && !readOnly && !rolloutAllowsNativeDispatch(db.raw)) {
      await refuseInteraction(d);
      return;
    }

    if (commandName === "queue_mode") {
      const effective = resolveLaneBusyMessageMode(db, "discord:interactive", channelId, busyMessageMode);
      await client.answerCallbackQuery({ interaction_id: d.id, interaction_token: d.token, type: 4,
        data: { content: queueModeText(effective), components: buildQueueModeComponents(effective) } });
      return;
    }

    if (commandName === "cli") {
      const toOption = d.data?.options?.find((o: any) => o.name === "to")?.value as string | undefined;
      if (toOption) {
        const newCli = handleCliSwitchCallback(`cli:${toOption}`);
        if (newCli) {
          try {
            switchManualCli(db, { surfaceIdentity: "discord:interactive", chatKey: channelId }, newCli, fallbackChain);
          } catch (error) {
            if (!isRolloutAdmissionRefusal(error)) throw error;
            await refuseInteraction(d);
            return;
          }
        }
      }
      const pref = getUserCliPreference(db, { surfaceIdentity: "discord:interactive", chatKey: channelId });
      await client.answerCallbackQuery({
        interaction_id: d.id,
        interaction_token: d.token,
        type: 4,
        data: {
          content: buildCliStatusText(pref),
          components: buildCliComponents(pref),
        },
      }).catch((err) => console.warn("[discord-interactive] /cli ACK failed", err));
      return;
    }

    if (commandName === "models") {
      await client.answerCallbackQuery({ interaction_id: d.id, interaction_token: d.token, type: 5 });
      let data;
      try {
        const kind = selectedModelProvider(channelId);
        if (!kind) throw new Error("No configured provider");
        await prepareInteractiveAcpConfigControl({
          kind, commandText: "/models", surfaceIdentity: "discord:interactive", chatKey: channelId, db,
          executionMode: resolveExecutionMode(kind, process.env),
        });
        data = rolloutAllowsNativeDispatch(db.raw) && selectedModelProvider(channelId) === kind
          ? modelMenu(kind, channelId, userId)
          : { content: "Settings changed or workspace update in progress. Run /models again.", components: [] };
      } catch {
        data = { content: "Unable to load live provider model settings. Run /models again.", components: [] };
      }
      await client.completeOriginalInteraction(String(d.token), data);
      return;
    }

    if (commandName === "start") {
      const resolution = resolveDiscordStartInteraction(d, {
        surfaceIdentity: "discord:interactive",
        chatKey: channelId,
        userId,
        username: d.member?.user?.username ?? d.user?.username,
        chatType: d.guild_id ? "supergroup" : "private",
      });
      if (resolution.kind === "rejected") {
        await client.answerCallbackQuery({
          interaction_id: d.id,
          interaction_token: d.token,
          type: 4,
          data: { content: "Invalid /start payload. Use lowercase letters, numbers, and hyphens, up to 64 characters.", flags: 64 },
        }).catch((err) => console.warn("[discord-interactive] /start rejection ACK failed", err));
        return;
      }
      await client.answerCallbackQuery({
        interaction_id: d.id,
        interaction_token: d.token,
        type: 4, data: { content: "Request received. Updates will follow in this channel.", flags: 64 },
      }).catch(() => console.warn("[discord-interactive] /start ACK failed"));
      if (!rolloutAllowsNativeDispatch(db.raw)) {
        await client.sendMessage({ chat_id: channelId, text: UPDATE_REFUSAL });
        return;
      }
      await dispatchInteractiveTurnWithFallback(resolution.turn, {
        engines,
        fallbackChain,
        deferCapacity: true,
        fetchCodexCapacityResetAt,
        db,
        notify: async (text) => { await client.sendMessage({ chat_id: channelId, text }); },
      });
      return;
    }

    await client.answerCallbackQuery({
      interaction_id: d.id,
      interaction_token: d.token,
      type: 4, data: { content: "Request received. Updates will follow in this channel.", flags: 64 },
    }).catch(() => console.warn("[discord-interactive] slash ACK failed"));

    const promptText = d.data?.options?.[0]?.value as string | undefined ?? commandName;
    const chatKey = channelId;
    const turn: InteractiveTurnInput = {
      surfaceIdentity: "discord:interactive",
      chatKey,
      actorId: userId,
      messageId: String(d.id ?? ""),
      text: `/${promptText}`,
      delivery: { chatId: channelId, chatType: d.guild_id ? "supergroup" : "private" },
      attachments: [],
    };

    if (commandName !== "stop" && !readOnly && !rolloutAllowsNativeDispatch(db.raw)) {
      await client.sendMessage({ chat_id: channelId, text: UPDATE_REFUSAL });
      return;
    }
    await dispatchInteractiveTurnWithFallback(turn, {
      engines,
      fallbackChain,
      deferCapacity: true,
      fetchCodexCapacityResetAt,
      db,
      notify: async (text) => { await client.sendMessage({ chat_id: channelId, text }); },
    });
  }
}

// ── Start ─────────────────────────────────────────────────────────────────────

const shutdown = async (signal: string) => {
  console.log(`[discord-interactive] ${signal} received, shutting down...`);
  requestServiceShutdown();
  scheduledRoutineRunner?.stop();
  runContinuationRunner?.stop();
  client.destroy();
  const containment = shutdownCliProcessesAndWait();
  await Promise.all([containment, startupQueueRecovery, scheduledRoutineRunner?.stopAndWait(), runContinuationRunner?.stopAndWait(), Promise.allSettled(updatesInFlight)]);
  db.close();
  process.exit(0);
};

process.on("SIGINT", () => { void shutdown("SIGINT"); });
process.on("SIGTERM", () => { void shutdown("SIGTERM"); });

console.log("[discord-interactive] connecting gateway...");
client.connect();

await new Promise(() => {});

// ── Utilities ─────────────────────────────────────────────────────────────────
