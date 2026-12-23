import { isHiddenOpenRouterModel } from "../providers/opencodeAcpConfig.js";

export type AcpConfigCategory = "model" | "thought_level" | string;

export interface AcpSessionConfigValueOption {
  readonly value: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpSessionConfigOptionSnapshot {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly category?: string;
  readonly type?: string;
  readonly currentValue?: unknown;
  readonly options?: readonly AcpSessionConfigValueOption[];
}

export interface AcpSessionConfigIntent {
  readonly category: AcpConfigCategory;
  readonly explicitValue?: string | null;
  readonly preferredValues?: readonly string[];
  /** Explicit Bridge policy to leave the provider's current/default value untouched. */
  readonly useProviderDefault?: boolean;
  /** Required callers (an explicit provider:model target) fail closed. */
  readonly required?: boolean;
}

export interface AcpSessionConfigPreferences {
  readonly model?: readonly string[];
  readonly thoughtLevel?: readonly string[];
}

export interface AcpSessionConfigSelection {
  readonly configId: string;
  readonly value: string;
  readonly category: string;
}

export interface AcpStaleSessionConfigValue {
  readonly category: string;
  readonly value: string;
}

export interface AcpSessionConfigPlan {
  readonly selections: readonly AcpSessionConfigSelection[];
  readonly stale: readonly AcpStaleSessionConfigValue[];
}

export function acpProviderDefaultSettingKey(providerId: string, category: string, scopedKey?: string): string {
  return `$acp:provider-default:${providerId}:${category}${scopedKey ? `:${scopedKey}` : ""}`;
}

const providerDefaultIntents = new Set<string>();
const providerDefaultIntentKey = (providerId: string, category: string) => `${providerId}:${category}`;

/** In-process mirror of the separately persisted Bridge policy marker. Never an ACP option value. */
export function setAcpProviderDefaultIntent(
  providerId: string,
  category: string,
  enabled: boolean,
): void {
  const key = providerDefaultIntentKey(providerId, category);
  if (enabled) providerDefaultIntents.add(key);
  else providerDefaultIntents.delete(key);
}

export function hasAcpProviderDefaultIntent(providerId: string, category: string): boolean {
  return providerDefaultIntents.has(providerDefaultIntentKey(providerId, category));
}

export function isAcpProviderDefaultSelected(
  db: { getSetting(key: string): string | null },
  providerId: string,
  category: string,
): boolean {
  return db.getSetting(acpProviderDefaultSettingKey(providerId, category)) === "1";
}

/** Resolve a scoped preference, inheriting the existing workspace preference when absent.
 * OpenCode models are conversation-specific spending authority and never inherit. */
export function readConfigPreference(
  db: { getSetting(key: string): string | null },
  providerId: string,
  category: "model" | "thought_level",
  key: string,
): { value: string | null; providerDefault: boolean } {
  const workspaceKey = category === "model" ? providerId : `effort:${providerId}`;
  const value = db.getSetting(key);
  if (providerId === "opencode" && category === "model") return { value, providerDefault: false };
  if (key !== workspaceKey) {
    const providerDefault = db.getSetting(acpProviderDefaultSettingKey(providerId, category, key)) === "1";
    if (value !== null || providerDefault) return { value, providerDefault };
  }
  return {
    value: key === workspaceKey ? value : db.getSetting(workspaceKey),
    providerDefault: isAcpProviderDefaultSelected(db, providerId, category),
  };
}

/** Null selects native provider default; undefined clears a scoped override. */
export function storeConfigPreference(
  db: { setSetting(key: string, value: string | null): void },
  providerId: string,
  category: "model" | "thought_level",
  key: string,
  value: string | null | undefined,
): void {
  const workspaceKey = category === "model" ? providerId : `effort:${providerId}`;
  db.setSetting(key, value ?? null);
  if (key !== workspaceKey && !(providerId === "opencode" && category === "model")) {
    db.setSetting(acpProviderDefaultSettingKey(providerId, category, key), value === null ? "1" : null);
  }
}

function advertisedValues(option: AcpSessionConfigOptionSnapshot): readonly string[] {
  return option.options?.map((candidate) => candidate.value) ?? [];
}

function findByCategory(
  configOptions: readonly AcpSessionConfigOptionSnapshot[],
  category: string,
): AcpSessionConfigOptionSnapshot | undefined {
  return configOptions.find((option) => option.type === "select" && option.category === category);
}

/**
 * Resolve Bridge policy onto the opaque values an ACP agent actually advertised.
 * Categories identify UX intent; config ids and values stay agent-owned.
 */
export function planAcpSessionConfig(
  configOptions: readonly AcpSessionConfigOptionSnapshot[],
  intents: readonly AcpSessionConfigIntent[],
): AcpSessionConfigPlan {
  const selections: AcpSessionConfigSelection[] = [];
  const stale: AcpStaleSessionConfigValue[] = [];

  for (const intent of intents) {
    if (intent.useProviderDefault) continue;
    const explicitValue = intent.explicitValue?.trim() || null;

    const option = findByCategory(configOptions, intent.category);
    if (!option) {
      if (intent.required && explicitValue) {
        throw new Error(`ACP agent did not advertise required ${intent.category} session configuration`);
      }
      continue;
    }

    const values = advertisedValues(option);
    if (explicitValue) {
      if (!values.includes(explicitValue)) {
        if (intent.required) {
          throw new Error(
            `ACP ${intent.category} session configuration does not support value "${explicitValue}"`,
          );
        }
        stale.push({ category: intent.category, value: explicitValue });
        continue;
      }
      selections.push({ configId: option.id, value: explicitValue, category: intent.category });
      continue;
    }

    const preferred = (intent.preferredValues ?? []).find((value) => values.includes(value));
    if (preferred) {
      selections.push({ configId: option.id, value: preferred, category: intent.category });
    }
  }

  return { selections, stale };
}

/** Build provider-neutral semantic intents from policy-owned preference data. */
export function acpSessionConfigIntents(
  providerId: string,
  request: {
    readonly model: string | null;
    readonly modelRequired?: boolean;
    readonly effort: string | null;
    readonly effortRequired?: boolean;
    readonly providerDefaults?: { readonly model: boolean; readonly effort: boolean };
  },
  preferences: AcpSessionConfigPreferences = {},
): readonly AcpSessionConfigIntent[] {
  const intents: AcpSessionConfigIntent[] = [];
  // Required caller targets (an explicit provider:model) are explicit
  // authority and must not be shadowed by the interactive user's default choice.
  const forceModelDefault = !request.modelRequired && (request.providerDefaults?.model ?? hasAcpProviderDefaultIntent(providerId, "model"));
  const modelPreference = forceModelDefault ? [] : preferences.model ?? [];
  if (forceModelDefault || request.model || modelPreference.length > 0) {
    intents.push({
      category: "model",
      explicitValue: request.model,
      preferredValues: modelPreference,
      ...(forceModelDefault ? { useProviderDefault: true } : {}),
      ...(request.modelRequired ? { required: true } : {}),
    });
  }

  const forceThoughtDefault = !request.effortRequired && (request.providerDefaults?.effort ?? hasAcpProviderDefaultIntent(providerId, "thought_level"));
  const thoughtPreference = forceThoughtDefault ? [] : preferences.thoughtLevel ?? [];
  if (forceThoughtDefault || request.effort || thoughtPreference.length > 0) {
    intents.push({
      category: "thought_level",
      explicitValue: request.effort,
      preferredValues: thoughtPreference,
      ...(forceThoughtDefault ? { useProviderDefault: true } : {}),
      ...(request.effortRequired ? { required: true } : {}),
    });
  }
  return intents;
}

export const ACP_CONFIG_SNAPSHOT_REFRESH_MS = 15 * 60_000;
export const ACP_CONFIG_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000;
const ACP_CONFIG_SNAPSHOT_SCHEMA_VERSION = 1;

export function acpConfigSnapshotSettingKey(providerId: string): string {
  return `$acp:config-snapshot:${providerId}`;
}

export interface PersistedAcpSessionConfigSnapshot {
  readonly savedAt: number;
  readonly options: readonly AcpSessionConfigOptionSnapshot[];
  /** Model value co-observed with the effort selector; not a session preference. */
  readonly effortModel?: string;
}

const snapshots = new Map<string, readonly AcpSessionConfigOptionSnapshot[]>();
const snapshotSavedAt = new Map<string, number>();
const staleValues = new Map<string, readonly AcpStaleSessionConfigValue[]>();

function normalizeOption(
  value: AcpSessionConfigOptionSnapshot,
  includeCurrentValue = true,
  providerId?: string,
): AcpSessionConfigOptionSnapshot {
  const filterHidden = providerId === "opencode" && value.category === "model";
  return {
    id: value.id,
    ...(value.name ? { name: value.name } : {}),
    ...(value.description ? { description: value.description } : {}),
    ...(value.category ? { category: value.category } : {}),
    ...(value.type ? { type: value.type } : {}),
    ...(includeCurrentValue && value.currentValue !== undefined ? { currentValue: value.currentValue } : {}),
    ...(value.options
      ? {
          options: value.options
            .filter((option) => !filterHidden || !isHiddenOpenRouterModel(option.value))
            .map((option) => ({
              value: option.value,
              ...(option.name ? { name: option.name } : {}),
              ...(option.description ? { description: option.description } : {}),
            })),
        }
      : {}),
  };
}

function isValidPersistedOption(value: unknown): value is AcpSessionConfigOptionSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== "string" || !candidate.id) return false;
  if (candidate.options !== undefined) {
    if (!Array.isArray(candidate.options)) return false;
    for (const item of candidate.options) {
      if (!item || typeof item !== "object" || typeof (item as Record<string, unknown>).value !== "string") {
        return false;
      }
    }
  }
  return true;
}

/** Only a complete co-observation of a selectable model and effort proves the model association. */
function observedEffortModel(
  options: readonly AcpSessionConfigOptionSnapshot[],
  model: unknown = findByCategory(options, "model")?.currentValue,
): string | undefined {
  return typeof model === "string" && model.length > 0
    && findByCategory(options, "model")?.options?.some(candidate => candidate.value === model)
    && findByCategory(options, "thought_level")?.options?.length
    ? model : undefined;
}

export function readPersistedAcpSessionConfigSnapshot(
  db: { getSetting(key: string): string | null },
  providerId: string,
  now = Date.now(),
): PersistedAcpSessionConfigSnapshot | null {
  const raw = db.getSetting(acpConfigSnapshotSettingKey(providerId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== ACP_CONFIG_SNAPSHOT_SCHEMA_VERSION) return null;
    if (typeof record.savedAt !== "number" || !Number.isFinite(record.savedAt)) return null;
    // Ignore expired or future-skewed persisted snapshots so callers fall back to live discovery.
    if (record.savedAt > now || now - record.savedAt > ACP_CONFIG_SNAPSHOT_MAX_AGE_MS) return null;
    if (!Array.isArray(record.options) || record.options.length === 0) return null;
    if (!record.options.every(isValidPersistedOption)) return null;
    const options = record.options.map((option) => normalizeOption(option, false, providerId));
    const effortModel = observedEffortModel(options, record.effortModel);
    return { savedAt: record.savedAt, options, ...(effortModel ? { effortModel } : {}) };
  } catch {
    return null;
  }
}

export function persistAcpSessionConfigSnapshot(
  db: { setSetting(key: string, value: string | null): void },
  providerId: string,
  configOptions: readonly AcpSessionConfigOptionSnapshot[],
  now = Date.now(),
): void {
  if (configOptions.length === 0) return;
  // Strip per-session currentValue so one chat's runtime selection never leaks across restarts.
  const normalized = configOptions.map((option) => normalizeOption(option, false, providerId));
  const effortModel = observedEffortModel(normalized, findByCategory(configOptions, "model")?.currentValue);
  db.setSetting(
    acpConfigSnapshotSettingKey(providerId),
    JSON.stringify({ schemaVersion: ACP_CONFIG_SNAPSHOT_SCHEMA_VERSION, savedAt: now, options: normalized,
      ...(effortModel ? { effortModel } : {}) }),
  );
}

export function getAcpSessionConfigSnapshot(providerId: string): {
  readonly options: readonly AcpSessionConfigOptionSnapshot[];
  readonly savedAt: number;
  readonly stale: readonly AcpStaleSessionConfigValue[];
} | null {
  const options = snapshots.get(providerId);
  if (!options) return null;
  return {
    options,
    savedAt: snapshotSavedAt.get(providerId) ?? 0,
    stale: staleValues.get(providerId) ?? [],
  };
}

/**
 * Fresh provider catalogue evidence only. Do not hydrate shared runtime state,
 * refresh, or start native discovery for speculative outward choice reads.
 */
export function readObservedAcpSessionConfigSnapshot(
  db: { getSetting(key: string): string | null },
  providerId: string,
  now = Date.now(),
): PersistedAcpSessionConfigSnapshot | null {
  const live = getAcpSessionConfigSnapshot(providerId);
  const persisted = readPersistedAcpSessionConfigSnapshot(db, providerId, now);
  const liveFresh = live && live.savedAt <= now && now - live.savedAt < ACP_CONFIG_SNAPSHOT_REFRESH_MS;
  const persistedFresh = persisted && now - persisted.savedAt < ACP_CONFIG_SNAPSHOT_REFRESH_MS;
  if (!liveFresh) return persistedFresh ? persisted : null;
  if (persistedFresh && persisted.savedAt > live.savedAt) return persisted;
  const options = live.options.map(option => normalizeOption(option, false, providerId));
  let effortModel = observedEffortModel(live.options);
  if (persistedFresh && persisted.savedAt === live.savedAt) {
    // A hydrated copy has the same stripped options as the persisted observation.
    // Equal timestamps alone do not establish identity: conflicting observations fail closed.
    if (JSON.stringify(options) !== JSON.stringify(persisted.options)) return null;
    if (effortModel && persisted.effortModel && effortModel !== persisted.effortModel) effortModel = undefined;
    else effortModel ??= persisted.effortModel;
  }
  return { savedAt: live.savedAt, options, ...(effortModel ? { effortModel } : {}) };
}

export function replaceAcpSessionConfigSnapshot(
  providerId: string,
  configOptions: readonly AcpSessionConfigOptionSnapshot[],
  stale: readonly AcpStaleSessionConfigValue[] = [],
  savedAt = Date.now(),
): void {
  snapshots.set(providerId, configOptions.map((option) => normalizeOption(option, true, providerId)));
  snapshotSavedAt.set(providerId, savedAt);
  staleValues.set(providerId, stale.map((entry) => ({ ...entry })));
}

export function clearAcpSessionConfigSnapshot(providerId: string): void {
  snapshots.delete(providerId);
  snapshotSavedAt.delete(providerId);
  staleValues.delete(providerId);
}

export function hasAcpSessionConfigSnapshot(providerId: string): boolean {
  return snapshots.has(providerId);
}

export function isAcpSessionConfigSnapshotStale(providerId: string, now = Date.now()): boolean {
  const savedAt = snapshotSavedAt.get(providerId);
  if (savedAt === undefined) return true;
  return savedAt > now || now - savedAt >= ACP_CONFIG_SNAPSHOT_REFRESH_MS;
}

export function getAcpSessionConfigOption(
  providerId: string,
  category: string,
): AcpSessionConfigOptionSnapshot | null {
  return snapshots.get(providerId)?.find((option) => option.category === category && option.type === "select") ?? null;
}

export function isAcpSessionConfigValueStale(
  providerId: string,
  category: string,
  value: string | null | undefined,
): boolean {
  if (!value) return false;
  return staleValues.get(providerId)?.some((entry) => entry.category === category && entry.value === value) ?? false;
}
