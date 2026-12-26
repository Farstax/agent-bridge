import { createHash } from "node:crypto";
import { getAcpSessionConfigOption, type AcpSessionConfigOptionSnapshot } from "./sessionConfig.js";

export type AcpTelegramConfigCategory = "model" | "thought_level";

export interface AcpTelegramConfigCallbackResolution {
  readonly providerId: string;
  readonly category: AcpTelegramConfigCategory;
  readonly useProviderDefault: boolean;
  /** Null only when a value callback is stale/unknown in the current live catalogue. */
  readonly value: string | null;
}

export interface AcpTelegramModelPageCallbackResolution {
  readonly providerId: string;
  readonly page: number;
  readonly filter: string;
}

const ACTIONS = {
  model: { value: "acpm", default: "acpmd", page: "acpmp" },
  thought_level: { value: "acpe", default: "acped" },
} as const;

const MAX_TELEGRAM_CALLBACK_BYTES = 64;

function valueToken(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/**
 * Keep ACP option values opaque and out of Telegram callback_data. ACP does not
 * bound provider-owned values to Telegram's 64-byte callback limit, and no
 * literal value may double as a Bridge reset sentinel.
 */
export function buildAcpTelegramConfigCallbackData(
  providerId: string,
  category: AcpTelegramConfigCategory,
  value: string | null,
): string {
  const action = value === null ? ACTIONS[category].default : ACTIONS[category].value;
  const callbackData = value === null
    ? `${action}:${providerId}`
    : `${action}:${providerId}:${valueToken(value)}`;
  if (Buffer.byteLength(callbackData, "utf8") > MAX_TELEGRAM_CALLBACK_BYTES) {
    throw new Error(`ACP Telegram callback exceeds ${MAX_TELEGRAM_CALLBACK_BYTES} bytes for provider ${providerId}`);
  }
  return callbackData;
}

/**
 * Decode a Bridge-owned ACP Telegram callback. Value callbacks resolve only
 * against the selected provider/category's current live ACP catalogue. A
 * recognised callback with value=null and useProviderDefault=false is stale.
 */
export function resolveAcpTelegramConfigCallback(
  data: string,
  observedOption?: AcpSessionConfigOptionSnapshot,
): AcpTelegramConfigCallbackResolution | null {
  const [action, providerId, token, ...extra] = data.split(":");
  if (!providerId || extra.length > 0) return null;

  let category: AcpTelegramConfigCategory;
  let useProviderDefault: boolean;
  if (action === ACTIONS.model.value) {
    category = "model";
    useProviderDefault = false;
  } else if (action === ACTIONS.model.default) {
    category = "model";
    useProviderDefault = true;
  } else if (action === ACTIONS.thought_level.value) {
    category = "thought_level";
    useProviderDefault = false;
  } else if (action === ACTIONS.thought_level.default) {
    category = "thought_level";
    useProviderDefault = true;
  } else {
    return null;
  }

  if (useProviderDefault) {
    if (token !== undefined) return null;
    return { providerId, category, useProviderDefault: true, value: null };
  }
  if (!token) return null;

  const option = observedOption === undefined ? getAcpSessionConfigOption(providerId, category)
    : observedOption.category === category && observedOption.type === "select" ? observedOption : null;
  const matchedValues = new Set(
    (option?.options ?? [])
      .filter((candidate) => valueToken(candidate.value) === token)
      .map((candidate) => candidate.value),
  );
  const value = matchedValues.size === 1 ? matchedValues.values().next().value ?? null : null;
  return { providerId, category, useProviderDefault: false, value };
}

function normalizeModelPageFilter(filter?: string): string {
  return String(filter ?? "").trim().replace(/\s+/g, " ");
}

/**
 * Encode a bounded Telegram pagination callback for `/models`. Returns null if
 * an unusually long filter cannot fit within Telegram's 64-byte callback limit.
 */
export function buildAcpTelegramModelPageCallbackData(
  providerId: string,
  page: number,
  filter?: string,
): string | null {
  if (!providerId || !Number.isSafeInteger(page) || page < 0) return null;
  const normalizedFilter = normalizeModelPageFilter(filter);
  const callbackData = normalizedFilter
    ? `${ACTIONS.model.page}:${providerId}:${page}:${normalizedFilter}`
    : `${ACTIONS.model.page}:${providerId}:${page}`;
  if (Buffer.byteLength(callbackData, "utf8") > MAX_TELEGRAM_CALLBACK_BYTES) {
    return null;
  }
  return callbackData;
}

/**
 * Decode a `/models` pagination callback while preserving colons inside filters
 * (such as `:free`).
 */
export function resolveAcpTelegramModelPageCallback(
  data: string,
): AcpTelegramModelPageCallbackResolution | null {
  const prefix = `${ACTIONS.model.page}:`;
  if (!data.startsWith(prefix)) return null;
  const rest = data.slice(prefix.length);
  const providerEnd = rest.indexOf(":");
  if (providerEnd <= 0) return null;
  const providerId = rest.slice(0, providerEnd);
  const afterProvider = rest.slice(providerEnd + 1);
  const pageEnd = afterProvider.indexOf(":");
  const pageRaw = pageEnd === -1 ? afterProvider : afterProvider.slice(0, pageEnd);
  if (!/^\d+$/.test(pageRaw)) return null;
  const page = Number(pageRaw);
  if (!Number.isSafeInteger(page) || page < 0) return null;
  const filter = pageEnd === -1 ? "" : normalizeModelPageFilter(afterProvider.slice(pageEnd + 1));
  return { providerId, page, filter };
}
