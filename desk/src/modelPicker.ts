import type { DeskCommandOption, Provider } from "./types";
import { modelTierBadge } from "./modelTier";

export type ModelFilterPill = "all" | "free" | "routers";

export interface NormalizedModelOption {
  token: string;
  selected: boolean;
  displayName: string;
  rawLabel: string;
  group: string;
  tier: "free" | "paid" | "unknown";
  router: boolean;
  searchText: string;
}

export interface ModelProviderGroup {
  name: string;
  options: NormalizedModelOption[];
  hasSelected: boolean;
}

export interface ModelPickerView {
  totalCount: number;
  freeCount: number;
  routerCount: number;
  isFlatFiltered: boolean;
  flatOptions: NormalizedModelOption[];
  routers: NormalizedModelOption[];
  free: NormalizedModelOption[];
  providerGroups: ModelProviderGroup[];
}

export function shouldUseGroupedModelPicker(
  provider: Provider | undefined,
  options: readonly DeskCommandOption[],
): boolean {
  if (options.length === 0) return false;
  if (provider === "opencode") return true;
  if (options.some((option) => Boolean(option.group || option.router || option.tier))) return true;
  return options.length > 12;
}

function cleanFallbackDisplayName(rawLabel: string): string {
  return rawLabel
    .replace(/^openrouter\//i, "")
    .replace(/\s*\(Check pricing\)\s*$/i, "")
    .replace(/(?:\s*\(free\))+\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim() || rawLabel;
}

function inferFallbackTier(provider: Provider | undefined, option: DeskCommandOption): "free" | "paid" | "unknown" {
  if (option.tier === "free" || option.tier === "paid") return option.tier;
  if (provider !== "opencode") return "unknown";
  if (/\(free\)\s*$/i.test(option.label) || /^free models router\b/i.test(cleanFallbackDisplayName(option.label))) {
    return "free";
  }
  if (modelTierBadge(provider, option.token, "") === "Free") return "free";
  return "paid";
}

function inferFallbackRouter(provider: Provider | undefined, option: DeskCommandOption, displayName: string): boolean {
  if (option.router !== undefined) return option.router;
  if (option.group === "Routers") return true;
  if (provider !== "opencode") return false;
  return /^(?:auto router|free models router|pareto code router|fusion|auto code|body builder)\b/i.test(displayName);
}

export function normalizeModelOptions(
  provider: Provider | undefined,
  options: readonly DeskCommandOption[],
): NormalizedModelOption[] {
  return options.map((option) => {
    const displayName = (option.displayName?.trim() || cleanFallbackDisplayName(option.label)).trim();
    const tier = inferFallbackTier(provider, option);
    const router = inferFallbackRouter(provider, option, displayName);
    const group = option.group?.trim() || (router ? "Routers" : "Models");
    return {
      token: option.token,
      selected: option.selected,
      displayName,
      rawLabel: option.label,
      group,
      tier,
      router,
      searchText: `${displayName} ${group} ${option.label}`.toLowerCase(),
    };
  });
}

function matchesQuery(option: NormalizedModelOption, terms: readonly string[]): boolean {
  return terms.every((term) => option.searchText.includes(term));
}

export function buildModelPickerView(
  options: readonly NormalizedModelOption[],
  filter: ModelFilterPill,
  query: string,
): ModelPickerView {
  const freeCount = options.filter((option) => option.tier === "free").length;
  const routerCount = options.filter((option) => option.router).length;
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matching = terms.length > 0 ? options.filter((option) => matchesQuery(option, terms)) : [...options];

  if (filter === "routers") {
    return {
      totalCount: options.length,
      freeCount,
      routerCount,
      isFlatFiltered: true,
      flatOptions: matching.filter((option) => option.router),
      routers: [],
      free: [],
      providerGroups: [],
    };
  }

  if (filter === "free") {
    return {
      totalCount: options.length,
      freeCount,
      routerCount,
      isFlatFiltered: true,
      flatOptions: matching.filter((option) => option.tier === "free"),
      routers: [],
      free: [],
      providerGroups: [],
    };
  }

  if (terms.length > 0) {
    return {
      totalCount: options.length,
      freeCount,
      routerCount,
      isFlatFiltered: true,
      flatOptions: matching,
      routers: [],
      free: [],
      providerGroups: [],
    };
  }

  const routers = matching.filter((option) => option.router);
  const free = matching.filter((option) => !option.router && option.tier === "free");
  const groupMap = new Map<string, NormalizedModelOption[]>();
  for (const option of matching) {
    if (option.router || option.tier === "free") continue;
    const list = groupMap.get(option.group) ?? [];
    list.push(option);
    groupMap.set(option.group, list);
  }
  const providerGroups: ModelProviderGroup[] = [...groupMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "en", { sensitivity: "base" }))
    .map(([name, groupOptions]) => ({
      name,
      options: groupOptions,
      hasSelected: groupOptions.some((option) => option.selected),
    }));

  // If a large non-OpenRouter catalogue has no distinct vendor groups, show it flat instead of one collapsed accordion.
  if (routers.length === 0 && free.length === 0 && providerGroups.length === 1 && providerGroups[0].name === "Models") {
    return {
      totalCount: options.length,
      freeCount,
      routerCount,
      isFlatFiltered: true,
      flatOptions: providerGroups[0].options,
      routers: [],
      free: [],
      providerGroups: [],
    };
  }

  return {
    totalCount: options.length,
    freeCount,
    routerCount,
    isFlatFiltered: false,
    flatOptions: [],
    routers,
    free,
    providerGroups,
  };
}
