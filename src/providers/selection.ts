/**
 * PURPOSE: Shared CLI/provider chain selection (Epic 11, issue #51).
 * Single owner of fallback-chain parsing for Companion Runtime
 * interactive provider chains. Chain vocabulary uses CLI kinds;
 * "antigravity" maps to provider id "agy".
 * NEIGHBORS: src/providers/registry.ts,
 * src/index-interactive.ts
 */

import { getRouteableProviderAdapters } from "./registry.js";
import { readProviderCredential } from "./runtimeEnvironment.js";
import type { ChainCliKind, ProviderId } from "./types.js";
import type { BotKind, RouteableBotKind } from "../types.js";

const PROVIDER_TO_CHAIN_KIND: Record<ProviderId, ChainCliKind> = {
  codex: "codex",
  claude: "claude",
  agy: "antigravity",
  grok: "grok",
  cursor: "cursor",
  opencode: "opencode",
  "custom-acp": "custom-acp",
};

/** CLI kinds usable in companion interactive chains, in registry order. */
export function interactiveChainKinds(): ChainCliKind[] {
  return getRouteableProviderAdapters()
    .filter((a) => a.capabilities.interactive)
    .map((a) => PROVIDER_TO_CHAIN_KIND[a.id]);
}

/**
 * Parses a comma-separated chain string: trims entries, drops empties and
 * entries outside `allowed`, and returns `fallback` when nothing survives.
 */
export function parseCliChain<K extends ChainCliKind>(
  raw: string | undefined,
  { allowed, fallback }: { allowed: readonly K[]; fallback: readonly K[] },
): K[] {
  const allowedSet = new Set<string>(allowed);
  const parsed = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is K => allowedSet.has(s));
  return parsed.length > 0 ? parsed : [...fallback];
}


/**
 * "custom-acp" has no fixed CLI binary: interactive chat surfaces load its
 * command/model per conversation via slash commands
 * (interactiveAcpConfig.ts). Outward ACP builds one BridgeEngine per
 * provider for the whole process from a static loadBotsConfig() lookup,
 * which has no "custom-acp" entry and no per-session config channel — so it
 * must never be selected here. Fail closed before admission rather than
 * construct a BridgeEngine with an undefined bot config (#1114 gap item 7).
 */
export function configuredOutwardProviderChain(env: NodeJS.ProcessEnv): readonly BotKind[] {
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
  return readProviderCredential("OPENROUTER_API_KEY", env) && !chain.includes("opencode") ? [...chain, "opencode"] : chain;
}
