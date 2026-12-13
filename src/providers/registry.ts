import { basename } from "node:path";
import { loadBotsConfig } from "../config.js";
import {
  type ProviderAdapter,
  type ProviderId,
  PROVIDER_IDS,
  ROUTEABLE_PROVIDER_IDS,
} from "./types.js";
import type { AcpProviderPolicy } from "./acpRuntime.js";
import { agyAcpPolicy } from "./agyAcpPolicy.js";
import { claudeAcpPolicy } from "./claudeAcpPolicy.js";
import { codexAcpPolicy } from "./codexAcpPolicy.js";
import { grokAcpPolicy } from "./grokAcpPolicy.js";
import { cursorAcpPolicy } from "./cursorAcpPolicy.js";
import { opencodeAcpPolicy } from "./opencodeAcpPolicy.js";
import { hasCustomAcpConfiguration, resolveCustomAcpLaunch } from "./externalAcpLaunch.js";

const ADAPTERS: Readonly<Record<ProviderId, ProviderAdapter>> = {
  codex: {
    id: "codex",
    displayName: "Codex",
    capabilities: {
      interactive: true,
      fallbackTarget: true,
    },
  },
  claude: {
    id: "claude",
    displayName: "Claude Code",
    capabilities: {
      interactive: true,
      fallbackTarget: true,
    },
  },
  agy: {
    id: "agy",
    displayName: "Antigravity",
    capabilities: {
      interactive: true,
      fallbackTarget: true,
    },
  },
  grok: {
    id: "grok",
    displayName: "Grok Build",
    capabilities: {
      interactive: true,
      fallbackTarget: true,
    },
  },
  cursor: {
    id: "cursor",
    displayName: "Cursor",
    capabilities: {
      interactive: true,
      fallbackTarget: true,
    },
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode",
    capabilities: { interactive: true, fallbackTarget: false },
  },
  "custom-acp": {
    id: "custom-acp",
    displayName: "Custom ACP",
    capabilities: {
      interactive: true,
      fallbackTarget: true,
    },
  },
};

const customAcpPolicy: AcpProviderPolicy = {
  providerId: "custom-acp",
  registryAgentId: null,
  presentation: { provisionalAnswers: false },
  authenticateMethodId: (env) => resolveCustomAcpLaunch(env)?.authMethodId,
};

/** ACP-backed providers opt into one generic runtime with only provider-owned differences here. */
const ACP_POLICIES: Readonly<Partial<Record<ProviderId, AcpProviderPolicy>>> = {
  codex: codexAcpPolicy,
  claude: claudeAcpPolicy,
  grok: grokAcpPolicy,
  agy: agyAcpPolicy,
  cursor: cursorAcpPolicy,
  opencode: opencodeAcpPolicy,
  "custom-acp": customAcpPolicy,
};

/**
 * buildCliInvocation() uses CLI-kind vocabulary ("antigravity"), while the
 * provider registry uses "agy". Keep the vocabulary conversion in one place.
 */
const BOT_NAME_TO_PROVIDER_ID: Readonly<Record<string, ProviderId>> = {
  codex: "codex",
  claude: "claude",
  agy: "agy",
  antigravity: "agy",
  grok: "grok",
  cursor: "cursor",
  opencode: "opencode",
  "custom-acp": "custom-acp",
};

export function providerIdForBotName(bot: string): ProviderId | null {
  return BOT_NAME_TO_PROVIDER_ID[bot] ?? null;
}

export function getAcpProviderPolicy(id: ProviderId): AcpProviderPolicy | null {
  return ACP_POLICIES[id] ?? null;
}

/** Bot kinds that execute through the shared ACP runtime. */
export function isAcpBackedBot(bot: string, env: Record<string, string | undefined> = process.env): boolean {
  const id = providerIdForBotName(bot);
  if (id === "custom-acp" && !hasCustomAcpConfiguration(env)) return false;
  return id != null && getAcpProviderPolicy(id) != null;
}

/** Apply provider-owned exclusive environment metadata without shared provider-name branches. */
export function applyProviderChildEnvPolicy(
  id: ProviderId | null,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const policy of Object.values(ACP_POLICIES)) {
    for (const key of policy?.childEnv?.exclusiveKeys ?? []) delete out[key];
  }
  Object.assign(out, id ? ACP_POLICIES[id]?.childEnv?.overrides : undefined);
  return out;
}

/** Side questions use documented provider read-only modes, independent of tool-free support. */
export function supportsReadOnlyBtw(bot: string): boolean {
  const id = providerIdForBotName(bot);
  return id !== null && getAcpProviderPolicy(id)?.readOnlyBtw === true;
}

export function supportsToolFreeMode(bot: string): boolean {
  const id = providerIdForBotName(bot);
  if (!id) return false;
  return getAcpProviderPolicy(id)?.toolFree ?? ADAPTERS[id].capabilities.toolFree ?? false;
}

export function getProcessWatchForCommand(command: string): ProviderAdapter["processWatch"] {
  const executable = basename(command).toLowerCase();
  const commandText = command.toLowerCase();
  const adapter = getProviderAdapters().find((candidate) =>
    candidate.processWatch && candidate.executable && (
      candidate.executable === executable
      || commandText.includes(candidate.executable)
      || (candidate.id === "agy" && commandText.includes("antigravity"))
    ),
  );
  return adapter?.processWatch;
}

export function getProviderAdapter(id: ProviderId): ProviderAdapter {
  const adapter = ADAPTERS[id];
  if (!adapter) throw new Error(`Unknown provider id: ${id}`);
  return adapter;
}

export function getProviderAdapters(): readonly ProviderAdapter[] {
  return PROVIDER_IDS.map((id) => ADAPTERS[id]);
}

export function getRouteableProviderAdapters(): readonly ProviderAdapter[] {
  return ROUTEABLE_PROVIDER_IDS.map((id) => ADAPTERS[id]);
}

/** Resolve a native provider command or an ACP policy's explicit installed-command override. */
export function resolveProviderExecutable(
  id: ProviderId,
  env: Record<string, string | undefined> = process.env,
): string {
  if (id === "custom-acp") {
    const launch = resolveCustomAcpLaunch(env);
    if (!launch) throw new Error("CUSTOM_ACP_COMMAND is required before custom-acp is available");
    return launch.command;
  }
  const acp = getAcpProviderPolicy(id);
  if (acp?.resolveExecutable) return acp.resolveExecutable(env);
  const bot = id === "agy" ? "antigravity" : id;
  const bots = loadBotsConfig(env);
  return bots[bot as keyof typeof bots]?.command ?? "";
}

export function isProviderId(value: string): value is ProviderId {
  return (ROUTEABLE_PROVIDER_IDS as readonly string[]).includes(value);
}

export function assertProviderId(value: string): ProviderId {
  if (!isProviderId(value)) throw new Error(`Unknown provider id: ${value}`);
  return value;
}

export { PROVIDER_IDS, ROUTEABLE_PROVIDER_IDS } from "./types.js";
export type { ManagedProviderId, ProviderAdapter, ProviderCapabilities, ProviderErrorClassification, ProviderId } from "./types.js";
