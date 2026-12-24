import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { PROVIDER_IDS, type ProviderErrorClassification, type ProviderId } from "./types.js";

export const CLAUDE_OAUTH_REFRESH_CONTENTION_MARKER =
  "another Claude Code process is refreshing it or exited mid-refresh";
const CLAUDE_OAUTH_REFRESH_CONTENTION_PATTERN = /another Claude Code process is refreshing it or exited mid-refresh/i;

// Shared provider-origin wording must not require scanning other providers.
const SHARED_CAPACITY_PATTERNS: readonly RegExp[] = [
  /MODEL_CAPACITY_EXHAUSTED/,
  /No capacity available/i,
  /RESOURCE_EXHAUSTED/,
  /quota (?:reached|exceeded)/i,
  /hit your (?:session |usage |weekly )?limit/i,
  /session limit/i,
  /usage limit/i,
  /rate limit/i,
  /api_error_status"?:\s*429/i,
];

// Keep reset evidence as the bounded literal supplied by Claude. A clock time
// without a calendar date is not an authoritative deadline or retry schedule.
const CLAUDE_HOURLY_QUOTA = /\bhit your \d{1,2}-hour limit\b/i;
export function claudeHourlyQuotaResetHint(error: Error): string | undefined {
  const data = acpErrorData(error);
  for (const text of [error.message, data?.message, data?.details, data?.additionalDetails]) {
    if (typeof text !== "string") continue;
    const reset = text.match(/\bhit your \d{1,2}-hour limit\s*·\s*resets\s+((?:1[0-2]|[1-9])(?::[0-5]\d)?[ap]m \(UTC\))/i);
    if (reset) return reset[1];
  }
  return undefined;
}

const CAPACITY_PATTERNS: Partial<Readonly<Record<ProviderId, readonly RegExp[]>>> = {
  codex: [/rateLimitExceeded/, /\bresets\b/i],
  claude: [CLAUDE_HOURLY_QUOTA, /overloaded_error/i, /\bOverloaded\b/],
  agy: [/\bresets\b/i],
  grok: [/\b402\b.*Payment Required/i, /usage balance exhausted/i],
  cursor: [/Upgrade your plan to continue/i],
  opencode: [/\b429\b/, /\b402\b.*Payment Required/i],
};

export const OPERATION_ACCESS_DENIED_REASON = "operation_access_denied";

const AUTH_PATTERNS: readonly RegExp[] = [
  /authentication required/i,
  /auth required/i,
  /login required/i,
  /please log in/i,
  /invalid api key/i,
  /failed to authenticate/i,
  /\bHTTP(?: status)?\s+401\b/i,
  /api_error_status"?:\s*401\b/i,
  /API error \(status 401\b/i,
  /XAI_API_KEY (?:is )?(?:missing|not set|required)/i,
  /grok login/i,
  /cursor-agent login/i,
  /agent login first/i,
];

const MODEL_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /\bmodel not found:\s*[\w./:-]+/i,
  /model\s+"?[\w./:-]+"?\s+(?:not found|does not exist)/i,
  /Cannot use this model:/i,
  /unknown model\s+[\w./:-]+/i,
  /unsupported model\s+[\w./:-]+/i,
  // claude CLI json mode reports an unknown/unauthorized model as a 404 with
  // "There's an issue with the selected model (...). It may not exist or you may not have access to it."
  /issue with the selected model/i,
];

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  CLAUDE_OAUTH_REFRESH_CONTENTION_PATTERN,
  /ECONNRESET|ECONNREFUSED|EPIPE/i,
  /socket hang up/i,
  /temporar(?:y|ily)/i,
  /transient/i,
  /service unavailable/i,
];

/**
 * Provider-specific transient wordings, mirroring CAPACITY_PATTERNS' scoping.
 * These are protocol/vendor-specific text shapes, not generic infrastructure
 * failures, so they must not leak into every other provider's classification
 * the way the shared TRANSIENT_PATTERNS list does.
 */
const TRANSIENT_PATTERNS_BY_PROVIDER: Partial<Readonly<Record<ProviderId, readonly RegExp[]>>> = {
  codex: [
    // Codex's in-band `threadStatus.type === "systemError"` diagnostic for an
    // ordinary backend hiccup (see src/acp/client.ts's systemErrorDiagnostic).
    // Distinct from a genuine quota condition, which Codex reports via its own
    // "usageLimited"/"budgetLimited" thread status or a "usageLimitExceeded"
    // codexErrorInfo -- both already classified as capacity_exhausted above.
    /model is at capacity/i,
  ],
  agy: [
    // Antigravity reports a corrupted resumed-session checkpoint as ordinary
    // assistant text with a clean end_turn stop (see src/acp/client.ts's
    // inBandFailureTextDiagnostic). A fresh session on the same account
    // recovers, so this is transient, not fatal/auth/capacity.
    /could not find doneCh for checkpoint/i,
  ],
};

const FATAL_PATTERNS: readonly RegExp[] = [
  /command not found/i,
  /ENOENT/i,
  /not a git repository/i,
];

function matchReason(message: string, patterns: readonly RegExp[]): string | null {
  return patterns.find(pattern => pattern.test(message))?.source ?? null;
}

/**
 * Include a structured provider message when present so exact provider-owned
 * retry conditions can be recognized even if the ACP transport wraps them in
 * a generic top-level RequestError such as "Internal error".
 */
function errorMessage(error: Error | string): string {
  if (typeof error === "string") return error;
  const data = (error as { data?: unknown }).data;
  const nested = data && typeof data === "object"
    ? (data as { message?: unknown }).message
    : undefined;
  return [error.message, typeof nested === "string" ? nested : null]
    .filter((part): part is string => Boolean(part))
    .join("\n");
}

/** Provider-owned OAuth refresh remains in Claude; Bridge only recognizes this exact retryable contention shape. */
export function isClaudeOAuthRefreshContention(error: Error | string): boolean {
  return errorMessage(error).toLowerCase().includes(CLAUDE_OAUTH_REFRESH_CONTENTION_MARKER.toLowerCase());
}

interface AcpStructuredErrorData {
  readonly message?: string;
  readonly details?: string;
  readonly codexErrorInfo?: string | Readonly<Record<string, unknown>>;
  readonly errorName?: string;
  readonly additionalDetails?: string;
}

function acpErrorData(error: Error | string): AcpStructuredErrorData | null {
  if (typeof error === "string") return null;
  const data = (error as { data?: unknown }).data;
  return data && typeof data === "object" ? (data as AcpStructuredErrorData) : null;
}

const ACP_CODEX_ERROR_INFO_KIND: Readonly<Record<string, ProviderErrorClassification["kind"]>> = {
  usageLimitExceeded: "capacity_exhausted",
  rateLimitExceeded: "capacity_exhausted",
  serverOverloaded: "capacity_exhausted",
  unauthorized: "auth_required",
};

const ACP_CODEX_STRUCTURED_ERROR_INFO_KIND: Readonly<Record<string, ProviderErrorClassification["kind"]>> = {
  httpConnectionFailed: "transient",
  responseStreamConnectionFailed: "transient",
  responseStreamDisconnected: "transient",
  responseTooManyFailedAttempts: "transient",
};

function classifyAcpCodexErrorInfo(data: AcpStructuredErrorData): ProviderErrorClassification | null {
  const info = data.codexErrorInfo;
  if (info == null) return null;
  if (typeof info === "string") {
    return { kind: ACP_CODEX_ERROR_INFO_KIND[info] ?? "unknown", reason: `acp:codexErrorInfo:${info}` };
  }
  const key = Object.keys(info)[0];
  if (!key) return { kind: "unknown", reason: "acp:codexErrorInfo:structured" };
  return { kind: ACP_CODEX_STRUCTURED_ERROR_INFO_KIND[key] ?? "unknown", reason: `acp:codexErrorInfo:${key}` };
}

const ACP_OPENCODE_ERROR_NAME_KIND: Readonly<Record<string, ProviderErrorClassification["kind"]>> = {
  "provider.rate-limit": "capacity_exhausted",
  "provider.quota": "capacity_exhausted",
  "provider.free-limit": "capacity_exhausted",
  "provider.chatgpt-limit": "capacity_exhausted",
  "provider.auth": "auth_required",
  "provider.transport": "transient",
  "provider.internal": "transient",
  "provider.timeout": "transient",
  ServerUnavailable: "transient",
  CatalogNotReady: "transient",
};

function classifyAcpOpenCodeErrorName(data: AcpStructuredErrorData): ProviderErrorClassification | null {
  const errorName = data.errorName;
  if (typeof errorName !== "string" || !Object.hasOwn(ACP_OPENCODE_ERROR_NAME_KIND, errorName)) return null;
  return { kind: ACP_OPENCODE_ERROR_NAME_KIND[errorName], reason: `acp:opencodeErrorName:${errorName}` };
}

export function classifyProviderError(providerId: ProviderId, error: Error | string): ProviderErrorClassification {
  const data = acpErrorData(error);
  const message = data
    ? [typeof error === "string" ? error : error.message, data.message, data.details, data.additionalDetails]
      .filter((part): part is string => Boolean(part))
      .join("\n")
    : typeof error === "string" ? error : error.message;
  const accountQuota = providerId === "agy" ? /Individual quota reached/i : providerId === "claude" ? /hit your (?:session|weekly) limit/i : null;
  // The existing ACP adapter deliberately normalises root capacity signals
  // (including Claude and AGY) into this structured field. Do not rescan
  // foreign provider text or interpret capacity as non-execution.
  if (data?.codexErrorInfo !== undefined) {
    const structured = classifyAcpCodexErrorInfo(data);
    if (structured) return structured.kind === "capacity_exhausted" && accountQuota?.test(message)
      ? { ...structured, accountWide: true } : structured;
  }
  if (providerId === "opencode" && data?.errorName !== undefined) {
    const structured = classifyAcpOpenCodeErrorName(data);
    if (structured) return structured;
  }
  if (providerId === "claude" && isClaudeOAuthRefreshContention(error)) {
    return { kind: "transient", reason: CLAUDE_OAUTH_REFRESH_CONTENTION_PATTERN.source };
  }

  if (error instanceof RequestError && error.code === RequestError.authRequired().code) {
    return { kind: "auth_required", reason: "acp:authRequired" };
  }
  if (providerId === "claude" && isClaudeOAuthRefreshFailure(error)) {
    return { kind: "auth_required", reason: "claude:oauth_refresh_failed" };
  }
  const authReason = matchReason(message, AUTH_PATTERNS);
  if (authReason) return { kind: "auth_required", reason: authReason };

  if (accountQuota?.test(message)) return { kind: "capacity_exhausted", reason: accountQuota.source, accountWide: true };
  const capacityReason = matchReason(message, SHARED_CAPACITY_PATTERNS)
    ?? matchReason(message, CAPACITY_PATTERNS[providerId] ?? []);
  if (capacityReason) return { kind: "capacity_exhausted", reason: capacityReason };

  const modelReason = matchReason(message, MODEL_UNAVAILABLE_PATTERNS);
  if (modelReason) return { kind: "model_unavailable", reason: modelReason };

  if (/\b(?:unauthorized|permission denied)\b/i.test(message)) {
    return { kind: "fatal", reason: OPERATION_ACCESS_DENIED_REASON };
  }

  const providerTransientReason = matchReason(message, TRANSIENT_PATTERNS_BY_PROVIDER[providerId] ?? []);
  if (providerTransientReason) return { kind: "transient", reason: providerTransientReason };

  const transientReason = matchReason(message, TRANSIENT_PATTERNS);
  if (transientReason) return { kind: "transient", reason: transientReason };

  const fatalReason = matchReason(message, FATAL_PATTERNS);
  if (fatalReason) return { kind: "fatal", reason: fatalReason };

  return { kind: "unknown", reason: "no provider error pattern matched" };
}

/**
 * Only an explicit terminal provider rejection of OAuth refresh is evidence
 * of refresh failure. Plain error/assistant/tool text and refresh-lock
 * contention are not evidence for workspace-wide credential degradation.
 * Claude ACP forwards terminal failure detail as Internal error: <detail>.
 */
export function isClaudeOAuthRefreshFailure(error: Error | string): boolean {
  return error instanceof RequestError
    && error.code === RequestError.internalError().code
    && /^Internal error: Failed to refresh OAuth token:\s*\S/i.test(error.message)
    && !isClaudeOAuthRefreshContention(error);
}

export function classifyAnyProviderError(error: Error | string): ProviderErrorClassification {
  // An identity-free diagnostic must still respect authoritative structured categories, including unknown.
  const data = acpErrorData(error);
  if (data?.codexErrorInfo !== undefined) return classifyProviderError("codex", error);
  if (data?.errorName && Object.hasOwn(ACP_OPENCODE_ERROR_NAME_KIND, data.errorName)) return classifyProviderError("opencode", error);
  for (const providerId of PROVIDER_IDS) {
    const classification = classifyProviderError(providerId, error);
    if (classification.kind !== "unknown") return classification;
  }
  return { kind: "unknown", reason: "no provider error pattern matched" };
}

/** Distinguish user quota from model/host overload without changing fallback. */
export function isConfirmedProviderQuota(classification: ProviderErrorClassification): boolean {
  if (classification.kind !== "capacity_exhausted") return false;
  return classification.accountWide === true || classification.reason === CLAUDE_HOURLY_QUOTA.source
    || classification.reason === "acp:codexErrorInfo:usageLimitExceeded"
    || classification.reason === "acp:opencodeErrorName:provider.quota"
    || classification.reason === "acp:opencodeErrorName:provider.free-limit"
    || classification.reason === "acp:opencodeErrorName:provider.chatgpt-limit"
    || /^(?:quota |usage limit|usage balance exhausted|session limit|hit your )/.test(classification.reason);
}

export function isFallbackEligibleProviderError(classification: ProviderErrorClassification): boolean {
  return classification.kind === "capacity_exhausted" || classification.kind === "model_unavailable";
}

export function isRetryEligibleProviderError(
  providerId: ProviderId,
  error: Error | string,
  attempt = 1,
): boolean {
  return attempt === 1 && providerId === "claude" && isClaudeOAuthRefreshContention(error);
}
