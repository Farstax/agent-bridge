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
  type AcpSessionConfigOptionSnapshot,
} from "./acp/sessionConfig.js";
import {
  buildAcpTelegramConfigCallbackData,
  buildAcpTelegramModelPageCallbackData,
  resolveAcpTelegramConfigCallback,
  resolveAcpTelegramModelPageCallback,
} from "./acp/telegramConfigCallback.js";
import { isCursorRouteable } from "./providers/cursorAvailability.js";
import { isGrokRouteable } from "./providers/grokAvailability.js";
import { formatOpenRouterModelEntries, isOpenRouterModelMode } from "./providers/openrouterModels.js";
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
  return identity && (kind === "opencode" || identity.surfaceIdentity === "acp:outward" || identity.surfaceIdentity === "discord:interactive")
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
  const next = value === "reset" && kind !== "opencode" && identity?.surfaceIdentity !== "acp:outward" && identity?.surfaceIdentity !== "discord:interactive" ? null : value;
  storeConfigPreference(db, kind, "model", modelPreferenceKey(kind, identity), next);
}

/** Resolve current provider-owned model controls for native messaging surfaces.
 * Caller authenticates the actor and supplies the selected provider and lane. */
export function applyInteractiveModelControl(db: BridgeDb, kind: string, identity: ConversationIdentity, data: string):
  | { page: number; filter?: string; selected?: string | null }
  | { error: string } | null {
  const nav = resolveAcpTelegramModelPageCallback(data);
  const selection = resolveAcpTelegramConfigCallback(data);
  if (!nav && selection?.category !== "model") return null;
  if ((nav ?? selection)?.providerId !== kind) return { error: "Provider changed. Run /models again." };
  const option = getAcpSessionConfigOption(kind, "model");
  if (!option) return { error: "That model list has expired. Run /models again." };
  if (nav) return { page: nav.page, filter: nav.filter };
  const next = selection!.value;
  if (!selection!.useProviderDefault && (next === null || isAcpSessionConfigValueStale(kind, "model", next)))
    return { error: "That provider option is no longer available. Open the settings again." };
  if (isOpenRouterModelMode(kind) && (!next || !next.startsWith("openrouter/")))
    return { error: "OpenRouter requires selecting an advertised OpenRouter model. Run /models again." };
  applyModelSelection(db, kind, next, identity);
  return { page: findModelKeyboardPage(kind, next), selected: next };
}

export const TELEGRAM_MODELS_PAGE_SIZE = 10;

export interface ModelMenuOptions {
  readonly page?: number;
  readonly filter?: string;
  /** Explicit observed catalogue for read-only outward projection. */
  readonly observedOption?: AcpSessionConfigOptionSnapshot;
}

interface AcpModelDisplayEntry {
  readonly value: string;
  readonly label: string;
  readonly displayName: string;
  readonly group?: string;
  readonly description?: string;
  readonly searchText: string;
}

function resolveAcpModelDisplayEntries(
  kind: string,
  option: AcpSessionConfigOptionSnapshot | null,
): { openRouter: boolean; allowProviderDefault: boolean; entries: AcpModelDisplayEntry[] } {
  const openRouter = isOpenRouterModelMode(kind);
  if (openRouter) {
    const entries = formatOpenRouterModelEntries(option?.options ?? []).map((entry) => ({
      value: entry.value,
      label: entry.label,
      displayName: entry.displayName,
      group: entry.group,
      searchText: `${entry.label} ${entry.displayName} ${entry.group} ${entry.tier} ${entry.value}`.toLowerCase(),
    }));
    return { openRouter: true, allowProviderDefault: false, entries };
  }
  const entries = (option?.options ?? []).map((candidate) => ({
    value: candidate.value,
    label: candidate.name ?? candidate.value,
    displayName: candidate.name ?? candidate.value,
    ...(candidate.description ? { description: candidate.description } : {}),
    searchText: `${candidate.name ?? ""} ${candidate.value} ${candidate.description ?? ""}`.toLowerCase(),
  }));
  return { openRouter: false, allowProviderDefault: true, entries };
}

function normalizeModelFilter(filter?: string): string {
  return String(filter ?? "").trim().replace(/\s+/g, " ");
}

function filterModelDisplayEntries(
  entries: readonly AcpModelDisplayEntry[],
  filter?: string,
): AcpModelDisplayEntry[] {
  const normalized = normalizeModelFilter(filter).toLowerCase();
  if (!normalized) return [...entries];
  const tokens = normalized.split(" ").filter(Boolean);
  return entries.filter((entry) => tokens.every((token) => entry.searchText.includes(token)));
}

function paginateEntries<T>(entries: readonly T[], requestedPage?: number): {
  page: number;
  totalPages: number;
  items: T[];
} {
  const totalPages = Math.max(1, Math.ceil(entries.length / TELEGRAM_MODELS_PAGE_SIZE));
  const page = typeof requestedPage === "number" && Number.isSafeInteger(requestedPage)
    ? Math.max(0, Math.min(requestedPage, totalPages - 1))
    : 0;
  const start = page * TELEGRAM_MODELS_PAGE_SIZE;
  return {
    page,
    totalPages,
    items: entries.slice(start, start + TELEGRAM_MODELS_PAGE_SIZE),
  };
}

export function findModelKeyboardPage(
  kind: string,
  value: string | null | undefined,
  filter?: string,
): number {
  if (!value || !isAcpConfigKind(kind)) return 0;
  const { entries } = resolveAcpModelDisplayEntries(kind, getAcpSessionConfigOption(kind, "model"));
  const filtered = filterModelDisplayEntries(entries, filter);
  const index = filtered.findIndex((entry) => entry.value === value);
  return index >= 0 ? Math.floor(index / TELEGRAM_MODELS_PAGE_SIZE) : 0;
}

export function buildModelKeyboard(
  kind: string,
  modelPreference: string[],
  currentModel?: string | null,
  providerDefaultSelected = isAcpConfigKind(kind) && hasAcpProviderDefaultIntent(kind, "model"),
  workstream = false,
  menuOptions?: ModelMenuOptions,
): any {
  if (isAcpConfigKind(kind)) {
    const option = menuOptions?.observedOption ?? getAcpSessionConfigOption(kind, "model");
    const { allowProviderDefault, entries: allEntries } = resolveAcpModelDisplayEntries(kind, option);
    const currentIsAdvertised = Boolean(
      currentModel
      && allEntries.some((candidate) => candidate.value === currentModel)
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
    if (workstream) {
      const modelButtons = allEntries.map((candidate) => [{
        text: selected === candidate.value ? `✓ ${candidate.label}` : candidate.label,
        callback_data: buildAcpTelegramConfigCallbackData(kind, "model", candidate.value),
      }]);
      return {
        inline_keyboard: [
          ...modelButtons,
          ...(allowProviderDefault ? [[{
            text: providerDefaultSelected ? "✓ Use provider default" : "Use provider default",
            callback_data: buildAcpTelegramConfigCallbackData(kind, "model", null),
          }]] : []),
        ],
      };
    }

    const filter = normalizeModelFilter(menuOptions?.filter);
    const filtered = filterModelDisplayEntries(allEntries, filter);
    const { page, totalPages, items } = paginateEntries(filtered, menuOptions?.page);
    const modelButtons = items.map((candidate) => [{
      text: selected === candidate.value ? `✓ ${candidate.label}` : candidate.label,
      callback_data: buildAcpTelegramConfigCallbackData(kind, "model", candidate.value),
    }]);
    const navRow: Array<{ text: string; callback_data: string }> = [];
    if (totalPages > 1) {
      if (page > 0) {
        const prevCallback = buildAcpTelegramModelPageCallbackData(kind, page - 1, filter);
        if (prevCallback) navRow.push({ text: `◀ Prev (${page}/${totalPages})`, callback_data: prevCallback });
      }
      if (page + 1 < totalPages) {
        const nextCallback = buildAcpTelegramModelPageCallbackData(kind, page + 1, filter);
        if (nextCallback) navRow.push({ text: `Next ▶ (${page + 2}/${totalPages})`, callback_data: nextCallback });
      }
    }
    return {
      inline_keyboard: [
        ...modelButtons,
        ...(navRow.length > 0 ? [navRow] : []),
        ...(allowProviderDefault && !filter ? [[{
          text: providerDefaultSelected ? "✓ Use provider default" : "Use provider default",
          callback_data: buildAcpTelegramConfigCallbackData(kind, "model", null),
        }]] : []),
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

export function buildModelsText(
  kind: string,
  { db, config, identity, page, filter, observedOption }: {
    db: BridgeDb;
    config: BridgeConfig;
    identity?: ConversationIdentity;
    page?: number;
    filter?: string;
    observedOption?: AcpSessionConfigOptionSnapshot;
  },
): string {
  const bot = (kind in config.bots ? config.bots[kind as BotKind] : undefined) ?? { command: "", modelPreference: [], token: "" };
  const workstream = identity?.surfaceIdentity === "acp:outward";
  const preference = readModelPreference(db, kind, identity);
  if (isAcpConfigKind(kind)) {
    const option = observedOption ?? getAcpSessionConfigOption(kind, "model");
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
    const { openRouter, entries: allEntries } = resolveAcpModelDisplayEntries(kind, option);
    const savedEntry = saved ? allEntries.find((candidate) => candidate.value === saved) : undefined;
    const savedAdvertised = Boolean(
      savedEntry
      && (workstream || !isAcpSessionConfigValueStale(kind, "model", saved)),
    );
    const current = kind === "opencode"
      ? (savedEntry && openRouter ? `${savedEntry.displayName} (${savedEntry.value})` : saved ?? "no model selected")
      : providerDefaultSelected
      ? `provider default${!workstream && typeof option.currentValue === "string" ? ` (${option.currentValue})` : ""}`
      : savedAdvertised
        ? saved!
        : !workstream && typeof option.currentValue === "string"
          ? option.currentValue
          : "provider default";
    const normalizedFilter = workstream ? "" : normalizeModelFilter(filter);
    const filtered = filterModelDisplayEntries(allEntries, normalizedFilter);
    const stale = saved && !savedAdvertised && !providerDefaultSelected
      ? `\nStored override ${saved} is no longer advertised${kind === "opencode" ? "; select an available model before running" : " and is ignored"}.`
      : "";

    if (!workstream && normalizedFilter && filtered.length === 0) {
      return [
        `[${kind} model settings]`,
        "",
        `Current: ${current}`,
        `No models match "${normalizedFilter}" (${allEntries.length} available).`,
        "Try /models or /models <search> with a different term.",
        ...(stale ? [stale.trim()] : []),
      ].join("\n");
    }

    const { page: safePage, totalPages, items } = workstream
      ? { page: 0, totalPages: 1, items: allEntries }
      : paginateEntries(filtered, page);
    const paginated = !workstream && (allEntries.length > TELEGRAM_MODELS_PAGE_SIZE || normalizedFilter.length > 0);
    const start = safePage * TELEGRAM_MODELS_PAGE_SIZE + 1;
    const end = start + items.length - 1;
    const listHeading = normalizedFilter
      ? `Filter "${normalizedFilter}" (${start}-${end} of ${filtered.length}, page ${safePage + 1}/${totalPages}):`
      : totalPages > 1
        ? `Showing ${start}-${end} of ${allEntries.length} models (page ${safePage + 1}/${totalPages}):`
        : "Available:";
    const available = items.length > 0
      ? [
          listHeading,
          ...items.map((candidate) => {
            if (openRouter) {
              return `- [${candidate.group}] ${candidate.label}`;
            }
            const label = candidate.displayName !== candidate.value
              ? `${candidate.displayName} (${candidate.value})`
              : candidate.value;
            return `- ${candidate.description ? `${label}: ${candidate.description}` : label}`;
          }),
        ].join("\n")
      : "Available: provider-controlled";
    const filterTip = paginated
      ? (openRouter
        ? "Tip: use /models <search> to filter (e.g. /models free, /models anthropic)."
        : "Tip: use /models <search> to filter.")
      : null;
    return [
      `[${kind} model settings]`,
      "",
      `Current: ${current}`,
      ...(option.description ? [`${option.name ?? "Model"}: ${option.description}`] : []),
      available,
      ...(filterTip ? [filterTip] : []),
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
