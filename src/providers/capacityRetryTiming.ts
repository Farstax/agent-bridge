/**
 * PURPOSE: Validate provider-owned capacity reset telemetry before it can
 * influence a durable retry. Unknown and malformed values stay unknown.
 */
const MIN_DELAY_SECONDS = 5;
const MAX_DELAY_SECONDS = 7 * 24 * 60 * 60;
const MAX_RESET_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
const RESET_GUARD_SECONDS = 5;

export function capacityRetryAfterSeconds(error: unknown, nowMs = Date.now()): number | null {
  const data = error && typeof error === "object" ? (error as { data?: unknown }).data : null;
  const reset = data && typeof data === "object" ? (data as { capacityResetsAt?: unknown }).capacityResetsAt : null;
  if (typeof reset !== "string") return null;
  const resetMs = Date.parse(reset);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs || resetMs - nowMs > MAX_RESET_WINDOW_MS) return null;
  return Math.min(MAX_DELAY_SECONDS, Math.max(MIN_DELAY_SECONDS, Math.ceil((resetMs - nowMs) / 1_000) + RESET_GUARD_SECONDS));
}

export interface CapacityRetryOpportunity {
  retryAfterSeconds?: number;
  hasUnknownCapacityTiming?: true;
}

export const BOUNDED_UNKNOWN_RETRY_SECONDS = 300;

/** Local congestion is not a provider quota failure. Recheck at the existing
 * continuation scan cadence without consuming provider retries or resetting
 * the task's lifetime. */
export const HOST_CAPACITY_RETRY_SECONDS = 5;

export function providerCapacityRetrySeconds(opportunity?: CapacityRetryOpportunity): number {
  return opportunity?.retryAfterSeconds ?? BOUNDED_UNKNOWN_RETRY_SECONDS;
}

/** The one quota-reset evidence selection: the rejection's own reset time, then
 * authorised Codex usage telemetry, otherwise explicitly unknown timing. */
export async function providerCapacityOpportunity(
  provider: string, error: unknown, fetchCodexResetAt?: () => Promise<string | null>, nowMs = Date.now(),
): Promise<CapacityRetryOpportunity> {
  const providerError = error instanceof Error && error.name === "RunOutcomeReconciliationError" && error.cause instanceof Error
    ? error.cause : error;
  let seconds = capacityRetryAfterSeconds(providerError, nowMs);
  if (seconds === null && provider === "codex" && fetchCodexResetAt) {
    seconds = capacityRetryAfterSeconds({ data: { capacityResetsAt: await fetchCodexResetAt().catch(() => null) } }, nowMs);
  }
  return seconds === null ? { hasUnknownCapacityTiming: true } : { retryAfterSeconds: seconds };
}

/** A single durable provider-capacity policy; transport supplies its retained input. */
export function providerCapacityWaitPolicy(opportunity: CapacityRetryOpportunity, mixedAuthAndCapacity: boolean):
  { afterSeconds: number; reason: string; capacityWait: true } {
  return {
    afterSeconds: providerCapacityRetrySeconds(opportunity),
    reason: mixedAuthAndCapacity
      ? "configured providers are temporarily at capacity or require authentication"
      : "all permitted providers are temporarily at capacity",
    capacityWait: true,
  };
}

export function combineCapacityRetryOpportunities(
  previous?: CapacityRetryOpportunity,
  current?: CapacityRetryOpportunity,
): CapacityRetryOpportunity {
  if (!previous) return current ?? { hasUnknownCapacityTiming: true };
  if (!current) return previous;

  const hasUnknown = Boolean(previous.hasUnknownCapacityTiming || current.hasUnknownCapacityTiming);
  const knownOpportunities: number[] = [];
  if (previous.retryAfterSeconds !== undefined && !previous.hasUnknownCapacityTiming) {
    knownOpportunities.push(previous.retryAfterSeconds);
  }
  if (current.retryAfterSeconds !== undefined && !current.hasUnknownCapacityTiming) {
    knownOpportunities.push(current.retryAfterSeconds);
  }

  const minKnown = knownOpportunities.length > 0 ? Math.min(...knownOpportunities) : undefined;

  if (!hasUnknown) {
    return minKnown !== undefined ? { retryAfterSeconds: minKnown } : { hasUnknownCapacityTiming: true };
  }

  if (minKnown !== undefined && minKnown < BOUNDED_UNKNOWN_RETRY_SECONDS) {
    return { retryAfterSeconds: minKnown };
  }

  return {
    retryAfterSeconds: BOUNDED_UNKNOWN_RETRY_SECONDS,
    hasUnknownCapacityTiming: true,
  };
}

export function capacityWaitNotice(
  retryAfterSeconds: number | undefined,
  unknownTiming: boolean | undefined,
  userTimeZone?: string,
  mixedAuthAndCapacity = false,
): string {
  const prefix = mixedAuthAndCapacity
    ? "Configured providers are temporarily at capacity or require authentication."
    : "All available providers are temporarily at capacity.";
  if (unknownTiming || retryAfterSeconds === undefined) {
    return `${prefix} I’ll retry automatically and continue your task when one becomes available.`;
  }
  const timeZone = userTimeZone || "UTC";
  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(Date.now() + retryAfterSeconds * 1_000));
  return `${prefix} I’ll retry automatically at ${when} (${timeZone}) and continue your task.`;
}

