import type { AcpSessionConfigValueOption } from "../acp/sessionConfig.js";
import { isProviderApiKeyConfigured } from "./apiKeyAuth.js";
import { isHiddenOpenRouterModel } from "./opencodeAcpConfig.js";

export interface OpenRouterModelEntry {
  readonly value: string;
  readonly label: string;
  readonly displayName: string;
  readonly group: string;
  readonly tier: "free" | "paid";
  readonly router?: true;
}

const OPENROUTER_VENDOR_LABELS: Record<string, string> = {
  "aion-labs": "Aion Labs",
  allenai: "AllenAI",
  amazon: "Amazon",
  anthropic: "Anthropic",
  "arcee-ai": "Arcee AI",
  baidu: "Baidu",
  bytedance: "ByteDance",
  cohere: "Cohere",
  deepcogito: "Deep Cogito",
  deepseek: "DeepSeek",
  eleutherai: "EleutherAI",
  essentialai: "EssentialAI",
  google: "Google",
  "ibm-granite": "IBM Granite",
  inception: "Inception",
  inflection: "Inflection",
  kwaipilot: "KwaiPilot",
  liquid: "Liquid",
  meta: "Meta",
  "meta-llama": "Meta",
  microsoft: "Microsoft",
  minimax: "MiniMax",
  mistralai: "Mistral",
  moonshotai: "Moonshot AI",
  morph: "Morph",
  neversleep: "NeverSleep",
  nousresearch: "Nous Research",
  nvidia: "NVIDIA",
  openai: "OpenAI",
  perplexity: "Perplexity",
  qwen: "Qwen",
  rekaai: "Reka",
  relace: "Relace",
  sao10k: "Sao10K",
  stepfun: "StepFun",
  tencent: "Tencent",
  thedrummer: "TheDrummer",
  writer: "Writer",
  "x-ai": "xAI",
  xiaomi: "Xiaomi",
  "z-ai": "Z-AI",
};

function openRouterVendorGroup(value: string): string {
  const parts = value.split("/");
  if (parts.length < 3) return "Other";
  const rawVendor = parts[1].replace(/^~+/, "").toLowerCase();
  if (!rawVendor) return "Other";
  const known = OPENROUTER_VENDOR_LABELS[rawVendor];
  if (known) return known;
  return rawVendor
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function cleanOpenRouterDisplayName(rawLabel: string, value: string): string {
  const cleaned = rawLabel
    .replace(/^openrouter\//i, "")
    .replace(/\s*\(free\)\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || value.replace(/^openrouter\//i, "");
}

function isOpenRouterFreeModel(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.endsWith(":free") || lower === "openrouter/openrouter/free";
}

function isOpenRouterMetaRouter(value: string): boolean {
  return value.toLowerCase().startsWith("openrouter/openrouter/");
}

function openRouterSortRank(option: Pick<OpenRouterModelEntry, "router" | "tier">): number {
  if (option.router && option.tier === "free") return 0;
  if (option.router) return 1;
  if (option.tier === "free") return 2;
  return 3;
}

export function isOpenRouterModelMode(kind: string, env: Record<string, string | undefined> = process.env): boolean {
  return kind === "opencode" && isProviderApiKeyConfigured("opencode", env);
}

/**
 * Filter, enrich, and deterministically order OpenRouter model options for all
 * surfaces (outward ACP and Telegram): Free routers -> Paid routers -> Free
 * models -> Paid models grouped by vendor.
 */
export function formatOpenRouterModelEntries(
  options: readonly AcpSessionConfigValueOption[],
): OpenRouterModelEntry[] {
  const entries = options.flatMap((candidate): OpenRouterModelEntry[] => {
    const value = candidate.value;
    if (!value.startsWith("openrouter/") || isHiddenOpenRouterModel(value)) return [];
    const router = isOpenRouterMetaRouter(value);
    const free = isOpenRouterFreeModel(value);
    const displayName = cleanOpenRouterDisplayName(candidate.name ?? value, value);
    const group = router ? "Routers" : openRouterVendorGroup(value);
    return [{
      value,
      label: `${displayName} (${free ? "Free" : "Check pricing"})`,
      displayName,
      group,
      tier: free ? "free" : "paid",
      ...(router ? { router: true } : {}),
    }];
  });

  return entries.sort((a, b) => {
    const rankDiff = openRouterSortRank(a) - openRouterSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (!a.router && a.tier === "paid" && !b.router && b.tier === "paid") {
      const groupDiff = a.group.localeCompare(b.group, "en", { sensitivity: "base" });
      if (groupDiff !== 0) return groupDiff;
    }
    return a.displayName.localeCompare(b.displayName, "en", { sensitivity: "base" });
  });
}
