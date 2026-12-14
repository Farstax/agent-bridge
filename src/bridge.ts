/**
 * PURPOSE: Common helper and layout generation functions for Telegram interaction.
 * INPUTS: DB client, configuration settings, and messages context.
 * OUTPUTS: Working directories, layouts and parsed targets.
 * NEIGHBORS: src/index.ts, src/cli.ts, src/db.ts
 * LOGIC: Provides interface checks, text extraction helpers, inline keyboard markup setups, and path resolves.
 */

import type { TelegramMessage, BridgeConfig, BotKind, RouteableBotKind } from "./types.js";
import type { ConversationIdentity } from "./conversationIdentity.js";
import {
  runCli, runCliAsync, parseCliResult, buildCliInvocation, buildExecutionOptions,
  isCapacityExhaustedError, getNextFallbackModel, toUserMessage, scrubOutputDir,
} from "./cli.js";
import { abortCliProcess, abortCliProcessAndWait, shutdownCliProcesses } from "./cliSupervisor.js";
import { validateBridgeConfig, parseModelPreference } from "./config.js";
import { BridgeDb } from "./db.js";
import {
  getAcpSessionConfigOption,
  hasAcpProviderDefaultIntent,
  hasAcpSessionConfigSnapshot,
  readConfigPreference,
  storeConfigPreference,
  isAcpSessionConfigValueStale,
} from "./acp/sessionConfig.js";
import { buildAcpTelegramConfigCallbackData } from "./acp/telegramConfigCallback.js";
import { isCursorRouteable } from "./providers/cursorAvailability.js";
import { isGrokRouteable } from "./providers/grokAvailability.js";
import { isAcpBackedBot } from "./providers/registry.js";
import { classifyAnyProviderError, classifyProviderError, isFallbackEligibleProviderError } from "./providers/errorClassification.js";
import { resolveCustomAcpWorkingDir } from "./providers/externalAcpLaunch.js";

export function getBridgeProjectDir(): string {
  return process.env.BRIDGE_PROJECT_DIR || process.cwd();
}

export function getCliWorkingDir(bot?: RouteableBotKind): string {
  if (bot === "grok" && !isGrokRouteable()) {
    throw new Error("Grok Build is unavailable: authenticate it or resolve its runtime prerequisite");
  }
  if (bot === "cursor" && !isCursorRouteable()) {
    throw new Error("Cursor is unavailable: authenticate it or resolve its runtime prerequisite");
  }
  if (bot === "codex" && process.env.CODEX_PROJECT_DIR) return process.env.CODEX_PROJECT_DIR;
  if (bot === "antigravity" && (process.env.ANTIGRAVITY_PROJECT_DIR || process.env.GEMINI_PROJECT_DIR)) {
    return process.env.ANTIGRAVITY_PROJECT_DIR || process.env.GEMINI_PROJECT_DIR!;
  }
  if (bot === "claude" && process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  if (bot === "grok" && process.env.GROK_PROJECT_DIR) return process.env.GROK_PROJECT_DIR;
  if (bot === "cursor" && process.env.CURSOR_PROJECT_DIR) return process.env.CURSOR_PROJECT_DIR;
  if (bot === "custom-acp") return resolveCustomAcpWorkingDir(process.env);
  return process.env.BRIDGE_PROJECT_DIR || process.env.BRIDGE_ROOT_DIR || process.cwd();
}

export function isAuthorizedMessage(message: TelegramMessage, allowedUserIds: ReadonlySet<string>): boolean {
  return allowedUserIds.has(String(message?.from?.id ?? ""));
}

export function extractThreadId(messages: TelegramMessage[]): number | undefined {
  return messages[0]?.message_thread_id;
}

export function extractPromptText(message: TelegramMessage): string | null {
  const text = (message?.text || message?.caption || "").trim();
  if (!text) return null;
  if (text.startsWith("/")) return null;
  return text;
}

function isAcpConfigKind(kind: string): boolean {
  return isAcpBackedBot(kind);
}

/** Workstream model preferences are scoped; OpenCode model authority is always conversation-scoped. */
export function modelPreferenceKey(kind: string, identity?: ConversationIdentity): string {
  return identity && (kind === "opencode" || identity.surfaceIdentity === "acp:outward")
    ? `model:${kind}:${JSON.stringify([identity.surfaceIdentity, identity.chatKey])}`
    : kind;
}

export function readModelPreference(db: Pick<BridgeDb, "getSetting">, kind: string, identity?: ConversationIdentity) {
  return readConfigPreference(db, kind, "model", modelPreferenceKey(kind, identity));
}

/** The one writer of persisted model preferences. */
export function applyModelSelection(
  db: { setSetting(key: string, value: string | null): void },
  kind: string,
  value: string | null | undefined,
  identity?: ConversationIdentity,
): void {
  const next = value === "reset" && kind !== "opencode" && identity?.surfaceIdentity !== "acp:outward" ? null : value;
  storeConfigPreference(db, kind, "model", modelPreferenceKey(kind, identity), next);
}

export function buildModelKeyboard(
  kind: string,
  modelPreference: string[],
  currentModel?: string | null,
  providerDefaultSelected = isAcpConfigKind(kind) && hasAcpProviderDefaultIntent(kind, "model"),
  workstream = false,
): any {
  if (isAcpConfigKind(kind)) {
    const option = getAcpSessionConfigOption(kind, "model");
    const currentIsAdvertised = Boolean(
      currentModel
      && option?.options?.some((candidate) => candidate.value === currentModel)
      && (workstream || !isAcpSessionConfigValueStale(kind, "model", currentModel)),
    );
    const selected = kind === "opencode"
      ? (currentIsAdvertised ? currentModel : null)
      : providerDefaultSelected
      ? null
      : currentIsAdvertised
        ? currentModel
        : !workstream && typeof option?.currentValue === "string"
          ? option.currentValue
          : null;
    const modelButtons = (option?.options ?? []).map((candidate) => [{
      text: selected === candidate.value ? `✓ ${candidate.name ?? candidate.value}` : (candidate.name ?? candidate.value),
      callback_data: buildAcpTelegramConfigCallbackData(kind, "model", candidate.value),
    }]);
    return {
      inline_keyboard: [
        ...modelButtons,
        [{
          text: providerDefaultSelected ? "✓ Use provider default" : "Use provider default",
          callback_data: buildAcpTelegramConfigCallbackData(kind, "model", null),
        }],
      ],
    };
  }

  const modelButtons = modelPreference.map((m) => {
    const text = currentModel === m ? `✓ ${m}` : m;
    return [{ text, callback_data: `model:${kind}:${m}` }];
  });
  return {
    inline_keyboard: [
      ...modelButtons,
      [{ text: "Reset to Default", callback_data: `model:${kind}:reset` }],
    ],
  };
}

export function buildModelsText(kind: string, { db, config, identity }: { db: BridgeDb; config: BridgeConfig; identity?: ConversationIdentity }): string {
  const bot = (kind in config.bots ? config.bots[kind as BotKind] : undefined) ?? { command: "", modelPreference: [], token: "" };
  const workstream = identity?.surfaceIdentity === "acp:outward";
  const preference = readModelPreference(db, kind, identity);
  if (isAcpConfigKind(kind)) {
    const option = getAcpSessionConfigOption(kind, "model");
    const saved = preference.value ?? (workstream && kind !== "opencode" && !preference.providerDefault ? bot.modelPreference[0] : null);
    const providerDefaultSelected = preference.providerDefault;
    if (!option) {
      const available = hasAcpSessionConfigSnapshot(kind)
        ? "Available: provider-controlled (no selectable model configuration advertised)"
        : "Available: waiting for a live ACP session to advertise model options";
      return [
        `[${kind} model settings]`,
        "",
        `Current: ${providerDefaultSelected ? "provider default" : "provider-controlled"}`,
        available,
      ].join("\n");
    }
    const advertised = option.options ?? [];
    const savedAdvertised = Boolean(
      saved
      && advertised.some((candidate) => candidate.value === saved)
      && (workstream || !isAcpSessionConfigValueStale(kind, "model", saved)),
    );
    const current = kind === "opencode" ? saved ?? "no model selected" : providerDefaultSelected
      ? `provider default${!workstream && typeof option.currentValue === "string" ? ` (${option.currentValue})` : ""}`
      : savedAdvertised
        ? saved!
        : !workstream && typeof option.currentValue === "string"
          ? option.currentValue
          : "provider default";
    const available = advertised.length > 0
      ? [
          "Available:",
          ...advertised.map((candidate) => {
            const label = candidate.name && candidate.name !== candidate.value
              ? `${candidate.name} (${candidate.value})`
              : candidate.value;
            return `- ${candidate.description ? `${label}: ${candidate.description}` : label}`;
          }),
        ].join("\n")
      : "Available: provider-controlled";
    const stale = saved && !savedAdvertised && !providerDefaultSelected
      ? `\nStored override ${saved} is no longer advertised${kind === "opencode" ? "; select an available model before running" : " and is ignored"}.`
      : "";
    return [
      `[${kind} model settings]`,
      "",
      `Current: ${current}`,
      ...(option.description ? [`${option.name ?? "Model"}: ${option.description}`] : []),
      available,
      ...(stale ? [stale.trim()] : []),
      "",
      "Select a model below:",
    ].join("\n");
  }

  const current = preference.value || bot.modelPreference[0] || "default";
  const available = bot.modelPreference.length > 0 ? bot.modelPreference.join(", ") : "none configured";
  return `[${kind} model settings]\n\nCurrent: ${current}\nAvailable: ${available}\n\nSelect a model below:`;
}

// Compatibility barrel: preserve the historical bridge imports, but point each
// name at its stable owning module so internal callers can import owners directly.
export {
  runCli, runCliAsync, parseCliResult, buildCliInvocation, buildExecutionOptions,
  isCapacityExhaustedError, getNextFallbackModel, toUserMessage, scrubOutputDir,
  abortCliProcess, abortCliProcessAndWait, shutdownCliProcesses,
  validateBridgeConfig, parseModelPreference, BridgeDb,
  classifyAnyProviderError, classifyProviderError, isFallbackEligibleProviderError,
};
export { buildTelegramCommands, handleCommand, isBridgeCommand } from "./commands.js";
