import { redactProviderApiKeySecrets } from "./apiKeyAuth.js";

const PROVIDER_FAILURE_CAUSE_DEPTH = 3;
const PROVIDER_FAILURE_DETAIL_MAX_CHARS = 1_200;
const STRUCTURED_DETAIL_FIELDS = ["message", "details", "additionalDetails"] as const;

type ErrorWithData = Error & {
  readonly cause?: unknown;
  readonly data?: unknown;
};

function normalizeError(error: unknown): ErrorWithData {
  return error instanceof Error ? error as ErrorWithData : new Error(String(error));
}

function uniquePush(parts: string[], value: unknown): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed || parts.includes(trimmed)) return;
  parts.push(trimmed);
}

export function isGenericProviderFailureMessage(message: string): boolean {
  const normalized = message.trim();
  return /^(?:(?:RequestError|Error|AcpError):\s*)?Internal error$/i.test(normalized)
    || /^(?:(?:RequestError|Error|AcpError):\s*)?(?:query stream error:\s*)?ACP connection closed$/i.test(normalized);
}

function unwrapGenericFailurePrefix(message: string): string | null {
  const match = message.trim().match(/^(?:(?:RequestError|Error|AcpError):\s*)?Internal error:\s*(.+)$/is);
  const detail = match?.[1]?.trim();
  return detail || null;
}

function structuredDetails(error: ErrorWithData): string[] {
  const parts: string[] = [];
  const data = error.data;
  if (!data || typeof data !== "object") return parts;
  for (const field of STRUCTURED_DETAIL_FIELDS) {
    uniquePush(parts, (data as Record<string, unknown>)[field]);
  }
  return parts;
}

/** Structured provider-owned details retained across ACP wrappers and causes. */
export function collectProviderFailureDetails(error: unknown): string[] {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < PROVIDER_FAILURE_CAUSE_DEPTH && current != null && !seen.has(current); depth += 1) {
    seen.add(current);
    const normalized = normalizeError(current);
    for (const detail of structuredDetails(normalized)) uniquePush(parts, detail);
    current = normalized.cause;
  }

  return parts;
}

/** First useful provider/cause detail for user presentation, excluding generic transport wrappers. */
export function actionableProviderFailureDetail(error: unknown): string | null {
  const normalizedTop = normalizeError(error);
  const structured = collectProviderFailureDetails(error)
    .find((detail) => !isGenericProviderFailureMessage(detail));
  if (structured) return structured;

  const wrappedTop = unwrapGenericFailurePrefix(normalizedTop.message);
  if (wrappedTop && !isGenericProviderFailureMessage(wrappedTop)) return wrappedTop;

  return null;
}

/** Bounded, redacted technical diagnostic retaining wrapper, structured detail, and cause chain. */
export function boundedProviderFailureDiagnostic(
  error: unknown,
  env: NodeJS.ProcessEnv,
  fallback: string,
): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < PROVIDER_FAILURE_CAUSE_DEPTH && current != null && !seen.has(current); depth += 1) {
    seen.add(current);
    const normalized = normalizeError(current);
    uniquePush(parts, `${normalized.name}: ${normalized.message}`);
    const structured = structuredDetails(normalized);
    for (const detail of structured) {
      if (!parts.some((part) => part.includes(detail))) uniquePush(parts, `provider: ${detail}`);
    }
    const errorName = normalized.data && typeof normalized.data === "object"
      ? (normalized.data as Record<string, unknown>).errorName
      : undefined;
    if (typeof errorName === "string" && errorName.trim() && !parts.some((part) => part.includes(errorName.trim()))) {
      uniquePush(parts, `providerErrorName: ${errorName.trim()}`);
    }
    current = normalized.cause;
  }

  const redacted = redactProviderApiKeySecrets(parts.join("\ncaused by: ") || fallback, env);
  return redacted.slice(0, PROVIDER_FAILURE_DETAIL_MAX_CHARS);
}

export function sanitizeProviderFailureText(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return redactProviderApiKeySecrets(text.trim(), env).slice(0, PROVIDER_FAILURE_DETAIL_MAX_CHARS);
}
