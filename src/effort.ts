/**
 * PURPOSE: Standard effort-level config and CLI argument mapping.
 * INPUTS: Bot kind, BridgeDb settings and environment defaults.
 * OUTPUTS: Validated effort levels, Telegram keyboards/text, CLI args.
 * NEIGHBORS: src/cli.ts, src/commands.ts, src/engine.ts
 */

import {
  getAcpSessionConfigOption,
  hasAcpProviderDefaultIntent,
  readConfigPreference,
  storeConfigPreference,
  type AcpSessionConfigOptionSnapshot,
} from "./acp/sessionConfig.js";
import { buildAcpTelegramConfigCallbackData } from "./acp/telegramConfigCallback.js";
import type { BridgeDb } from "./db.js";
import type { ConversationIdentity } from "./conversationIdentity.js";
import type { BotKind, RouteableBotKind } from "./types.js";
import { isAcpBackedBot } from "./providers/registry.js";

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
type BridgeEffortLevel = typeof EFFORT_LEVELS[number];
/**
 * ACP-backed providers own their thought-level value vocabulary, so an effort
 * value is intentionally an opaque string at the provider boundary. Native
 * Bridge-managed providers are still normalized against EFFORT_LEVELS.
 */
export type EffortLevel = string;
type AgyEffortVariant = "low" | "medium" | "high";

export const DEFAULT_EFFORT_LEVEL: BridgeEffortLevel = "medium";

const ENV_KEYS: Record<BotKind, string> = {
  codex: "CODEX_EFFORT",
  claude: "CLAUDE_EFFORT",
  antigravity: "ANTIGRAVITY_EFFORT",
  grok: "GROK_EFFORT",
  cursor: "CURSOR_EFFORT",
  opencode: "OPENCODE_EFFORT",
};

function isAcpEffortKind(kind: RouteableBotKind): boolean {
  return isAcpBackedBot(kind);
}

const AGY_GEMINI_EFFORT_VARIANTS: Readonly<Record<string, readonly AgyEffortVariant[]>> = {
  "gemini-3.8-flash": ["low", "medium", "high"],
  "gemini-3.7-flash": ["low", "medium", "high"],
  "gemini-3.6-flash": ["low", "medium", "high"],
  "gemini-3.5-flash": ["low", "medium", "high"],
  "gemini-3.1-pro": ["low", "high"],
};

function isBridgeEffortLevel(value: string | null | undefined): value is BridgeEffortLevel {
  return !!value && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** Native Bridge effort validation. ACP values are validated by their live catalogue. */
export function isEffortLevel(value: string | null | undefined): value is EffortLevel {
  return isBridgeEffortLevel(value);
}

/**
 * Canonical native-effort mutation shared by every adapter. "reset" restores
 * the provider default. Returns the effective level, or null when `value` is
 * not a supported Bridge effort level (nothing is written).
 */
export function applyEffortSelection(
  db: { setSetting(key: string, value: string | null): void },
  kind: RouteableBotKind,
  value: string,
  identity?: ConversationIdentity,
): EffortLevel | null {
  const next = value === "reset" ? resolveDefaultEffort(kind) : value;
  if (!isEffortLevel(next)) return null;
  storeEffortPreference(db, kind, value === "reset" ? undefined : next, identity);
  return next;
}

/** The one writer of the persisted effort preference; `null` restores the provider default. */
export function storeEffortPreference(
  db: { setSetting(key: string, value: string | null): void },
  kind: RouteableBotKind,
  value: string | null | undefined,
  identity?: ConversationIdentity,
): void {
  storeConfigPreference(db, kind, "thought_level", effortSettingKey(kind, identity), value);
}

export function effortSettingKey(kind: RouteableBotKind, identity?: ConversationIdentity): string {
  return identity?.surfaceIdentity === "acp:outward"
    ? `effort:${kind}:${JSON.stringify([identity.surfaceIdentity, identity.chatKey])}`
    : `effort:${kind}`;
}

export function normalizeEffort(value: string | null | undefined): BridgeEffortLevel {
  const raw = String(value || "").trim().toLowerCase();
  return isBridgeEffortLevel(raw) ? raw : DEFAULT_EFFORT_LEVEL;
}

export function resolveDefaultEffort(kind: RouteableBotKind, env: NodeJS.ProcessEnv = process.env): EffortLevel {
  if (isAcpEffortKind(kind)) {
    const advertised = getAcpSessionConfigOption(kind, "thought_level")?.currentValue;
    if (typeof advertised === "string" && advertised.trim()) return advertised;
    const envKey = kind in ENV_KEYS ? ENV_KEYS[kind as BotKind] : undefined;
    const configured = (envKey ? env[envKey] : undefined)?.trim();
    if (isBridgeEffortLevel(configured)) return configured;
    // Reset is an out-of-band provider-default action. Before a live snapshot
    // exists, use a known-valid local sentinel only for presentation; the
    // persisted reset marker makes the subsequent ACP request omit effort.
    return DEFAULT_EFFORT_LEVEL;
  }
  const envKey = kind in ENV_KEYS ? ENV_KEYS[kind as BotKind] : undefined;
  return normalizeEffort(envKey ? env[envKey] : undefined);
}

export function resolveEffort(
  kind: RouteableBotKind,
  db: Pick<BridgeDb, "getSetting">,
  env: NodeJS.ProcessEnv = process.env,
  identity?: ConversationIdentity,
): EffortLevel | null {
  return resolveEffortPreference(kind, db, env, identity).value;
}

export function resolveEffortPreference(
  kind: RouteableBotKind,
  db: Pick<BridgeDb, "getSetting">,
  env: NodeJS.ProcessEnv = process.env,
  identity?: ConversationIdentity,
): { value: EffortLevel | null; providerDefault: boolean } {
  const { value, providerDefault } = readConfigPreference(db, kind, "thought_level", effortSettingKey(kind, identity));
  if (isAcpEffortKind(kind)) {
    // Operator env preference is applied separately during live ACP negotiation.
    return { value: providerDefault ? null : value?.trim() || null, providerDefault };
  }
  return { value: normalizeEffort(value || resolveDefaultEffort(kind, env)), providerDefault: false };
}

export function buildEffortKeyboard(
  kind: RouteableBotKind,
  currentEffort: EffortLevel | null,
  providerDefaultSelected = isAcpEffortKind(kind) && hasAcpProviderDefaultIntent(kind, "thought_level"),
  workstream = false,
  observedOption?: AcpSessionConfigOptionSnapshot,
) {
  if (isAcpEffortKind(kind)) {
    const option = observedOption ?? getAcpSessionConfigOption(kind, "thought_level");
    const candidates = option?.options ?? [];
    const providerCurrent = !workstream && typeof option?.currentValue === "string"
      ? option.currentValue
      : null;
    const selected = providerDefaultSelected ? null : currentEffort ?? providerCurrent;
    return {
      inline_keyboard: [
        ...(candidates.length > 0
          ? [candidates.map((candidate) => ({
              text: candidate.value === selected
                ? `✓ ${candidate.name ?? candidate.value}`
                : candidate.name ?? candidate.value,
              callback_data: buildAcpTelegramConfigCallbackData(kind, "thought_level", candidate.value),
            }))]
          : []),
        [{
          text: providerDefaultSelected ? "✓ Use provider default" : "Use provider default",
          callback_data: buildAcpTelegramConfigCallbackData(kind, "thought_level", null),
        }],
      ],
    };
  }
  return {
    inline_keyboard: [
      EFFORT_LEVELS.map((level) => ({
        text: level === currentEffort ? `✓ ${level}` : level,
        callback_data: `effort:${kind}:${level}`,
      })),
      [{ text: "Reset to Default", callback_data: `effort:${kind}:reset` }],
    ],
  };
}

export function buildEffortText(
  kind: RouteableBotKind,
  currentEffort: EffortLevel | null,
  providerDefaultSelected = isAcpEffortKind(kind) && hasAcpProviderDefaultIntent(kind, "thought_level"),
  workstream = false,
  observedOption?: AcpSessionConfigOptionSnapshot,
): string {
  if (isAcpEffortKind(kind)) {
    const option = observedOption ?? getAcpSessionConfigOption(kind, "thought_level");
    if (!option) {
      return [
        `Effort for ${kind}: provider-controlled`,
        "The live ACP session has not advertised a reasoning selector yet.",
      ].join("\n");
    }
    const providerCurrent = !workstream && typeof option.currentValue === "string" ? option.currentValue : "provider default";
    const available = (option.options ?? [])
      .map((candidate) => {
        const label = candidate.name && candidate.name !== candidate.value
          ? `${candidate.name} (${candidate.value})`
          : candidate.value;
        return candidate.description ? `${label}: ${candidate.description}` : label;
      });
    return [
      `Effort for ${kind}: ${providerDefaultSelected ? (workstream ? "provider default" : `provider default (${providerCurrent})`) : currentEffort ?? providerCurrent}`,
      "Default: provider-controlled",
      option.description ?? "Available values come from the active ACP agent.",
      ...(available.length > 0 ? ["Available:", ...available.map((value) => `- ${value}`)] : []),
    ].join("\n");
  }

  const support =
    kind === "cursor" ? "Cursor effort is unsupported by the qualified headless contract; this setting is recorded for parity only." :
    "A separate Agy effort CLI flag is unsupported; Agent Bridge maps effort to the selected Gemini model variant. Low/medium/high map directly; xhigh/max use high.";

  return [
    `Effort for ${kind}: ${currentEffort ?? DEFAULT_EFFORT_LEVEL}`,
    `Default: ${DEFAULT_EFFORT_LEVEL}`,
    support,
  ].join("\n");
}

/** Collapse a known concrete Agy Gemini effort variant to its model family. */
export function normalizeAgyModelFamily(model: string): string {
  const trimmed = model.trim();
  const normalized = trimmed.toLowerCase();
  for (const [family, variants] of Object.entries(AGY_GEMINI_EFFORT_VARIANTS)) {
    if (normalized === family || variants.some((variant) => normalized === `${family}-${variant}`)) {
      return family;
    }
  }
  return trimmed;
}

/**
 * Resolve Agent Bridge's provider-neutral effort setting to the concrete Agy
 * Gemini model slug. Model preference stays at the family level; Agy's
 * low/medium/high suffix is an execution setting, not a fallback model.
 * Unknown Gemini families are preserved unchanged until their effort variants
 * are explicitly qualified here.
 */
export function resolveAgyModelForEffort(
  model: string | null | undefined,
  effort: EffortLevel | null | undefined,
): string | null {
  if (model == null) return null;
  const trimmed = model.trim();
  const family = normalizeAgyModelFamily(trimmed);
  const variants = AGY_GEMINI_EFFORT_VARIANTS[family.toLowerCase()];
  if (!variants) return trimmed;

  const explicitVariant = variants.find((variant) => trimmed.toLowerCase() === `${family}-${variant}`);
  const normalizedEffort = isBridgeEffortLevel(effort) ? effort : null;
  if (normalizedEffort == null && explicitVariant) return `${family}-${explicitVariant}`;

  let desired: AgyEffortVariant =
    normalizedEffort === "low" ? "low" :
    normalizedEffort === "high" || normalizedEffort === "xhigh" || normalizedEffort === "max" ? "high" :
    "medium";

  if (!variants.includes(desired)) {
    desired = variants.includes("high") ? "high" : variants[0];
  }
  return `${family}-${desired}`;
}

export function appendEffortArgs(command: string, args: string[], effort: EffortLevel | null | undefined): string[] {
  if (!isBridgeEffortLevel(effort)) return args;

  const cmdName = command.split(/[\\/]/).pop()?.toLowerCase() || command.toLowerCase();
  const isCodex = cmdName.includes("codex");
  const isClaude = cmdName.includes("claude");
  const isAgy = cmdName.includes("agy") || cmdName.includes("antigravity");

  // Agy and Claude do not accept CLI effort flags. Claude configures effort
  // via ACP session configuration, and Antigravity resolves model family + effort before execution.
  if (isAgy || isClaude) return args;
  if (isCodex) {
    for (let i = 0; i < args.length - 1; i += 1) {
      if ((args[i] === "-c" || args[i] === "--config") && args[i + 1]?.startsWith("model_reasoning_effort=")) {
        return args;
      }
    }
    const next = [...args];
    const insertAt = next[0] === "exec" ? 1 : 0;
    next.splice(insertAt, 0, "-c", `model_reasoning_effort="${effort}"`);
    return next;
  }
  return args;
}
