import { CliTimeoutError, ProviderStallError } from "../cliSupervisor.js";
import {
  classifyAnyProviderError,
  classifyProviderError,
  isFallbackEligibleProviderError,
} from "./errorClassification.js";
import {
  mergeProviderFailureEvidence,
  readProviderFailureEvidence,
  type ProviderFailureEvidence,
} from "./failureEvidence.js";
import type { ProviderErrorClassification, ProviderId } from "./types.js";

export type ProviderFallbackReason =
  | "capacity"
  | "auth_required"
  | "provider_stall"
  | "provider_unavailable"
  | "provider_transport_failure";

export interface ProviderRecoveryDecision {
  readonly classification: ProviderErrorClassification;
  /** Capacity or model unavailability, possibly recognised through another provider's wording. */
  readonly capacityExhausted: boolean;
  /** Why another provider may take over, or null when no provider switch is permitted. */
  readonly reason: ProviderFallbackReason | null;
  readonly authRequired: boolean;
  /** The reason when it is a provider transport/availability failure rather than an auth/capacity category. */
  readonly transportReason: Exclude<ProviderFallbackReason, "capacity" | "auth_required"> | null;
  /** One silent same-provider fresh-session retry (tier 2) is permitted. */
  readonly freshSessionRetry: boolean;
}

/**
 * The single authoritative provider-failure recovery decision. Route owners
 * (BridgeEngine/interactive dispatch and the surface-neutral router) consume
 * this instead of keeping their own eligibility checks.
 *
 * Every recovery category requires provider-origin evidence.  After prompt
 * submission the successor receives the normal inspection-first handoff; it
 * must reconcile existing work instead of replaying effects.
 */
export function decideProviderRecovery(
  provider: ProviderId | null,
  error: Error,
  priorEvidence?: ProviderFailureEvidence | null,
): ProviderRecoveryDecision {
  // Classify the actual provider error even if missing-outcome reconciliation wrapped it.
  // Validation-only errors have no provider cause and must remain terminal.
  const providerError = error.name === "RunOutcomeReconciliationError" && error.cause instanceof Error
    ? error.cause : error;
  const classification = provider ? classifyProviderError(provider, providerError) : classifyAnyProviderError(providerError);
  const authRequired = classification.kind === "auth_required";
  const capacityExhausted = isFallbackEligibleProviderError(classification);
  // Only evidence on this failure establishes provenance; prior attempts
  // cannot turn a subsequent Bridge-local failure into a provider failure.
  const currentEvidence = mergeProviderFailureEvidence(
    readProviderFailureEvidence(error), readProviderFailureEvidence(providerError),
  );
  const evidence = currentEvidence && mergeProviderFailureEvidence(currentEvidence, priorEvidence);
  const localFailure = [error, providerError].some(failure =>
    ["ProviderExecutionCapacityError", "WorkspaceLockBusyError", "LostExecutionLeaseError",
      "ExecutionLockLostError", "PostExecutionHookError", "PreviewCleanupError",
      "AcpTransientRetryCancelledError", "MissingRunOutcomeError", "RunOutcomeReconciliationError"].includes(failure.name),
  );
  if (localFailure || (!currentEvidence && !(providerError instanceof ProviderStallError))) {
    // Host-wide capacity, lock ownership, and Bridge callbacks remain local.
    // Outcome reconciliation is terminal: the original work may have executed
    // and the logical execution must not be restarted across providers.
    return {
      classification,
      reason: null,
      capacityExhausted: false,
      authRequired: false,
      transportReason: null,
      freshSessionRetry: false,
    };
  }

  // ACP refusal is an intentional terminal response, not a provider failure
  // to route around, even if its selected answer is empty.
  if (providerError.name === "MissingAcpAnswerError"
    && (providerError as { stopReason?: string }).stopReason === "refusal") {
    return {
      classification, reason: null, capacityExhausted: false,
      authRequired: false, transportReason: null, freshSessionRetry: false,
    };
  }

  // A failed targeted retry is not a terminal category gate (including Claude OAuth contention).
  // Transport/availability reasons are evaluated independently of the auth and
  // capacity categories (a stalled provider still abandons its session even if
  // its text also looks like capacity wording).
  let transportReason: ProviderRecoveryDecision["transportReason"] = null;
  if (providerError instanceof ProviderStallError) transportReason = "provider_stall";
  // A timeout is normally ambiguous: the provider may have received work.
  // The ACP runtime can prove the narrower startup/setup case, where no
  // session/prompt was submitted and the existing fallback path is safe.
  else if (providerError instanceof CliTimeoutError) {
    transportReason = evidence ? "provider_transport_failure" : null;
  }
  else if (classification.kind === "transient") {
    transportReason = "provider_transport_failure";
  } else if (classification.kind === "fatal" && !/not a git repository/i.test(classification.reason)) {
    transportReason = "provider_unavailable";
  } else if (classification.kind === "unknown" && evidence) {
    transportReason = "provider_transport_failure";
  }
  const reason: ProviderFallbackReason | null = authRequired
    ? "auth_required"
    : capacityExhausted ? "capacity" : transportReason;

  return {
    classification,
    reason,
    capacityExhausted,
    authRequired,
    transportReason,
    // A fresh inspection-first attempt is for evidenced transport failures,
    // not quota/auth failures, unavailability or a stalled provider.
    freshSessionRetry: reason === "provider_transport_failure",
  };
}

const INVALID_PROVIDER_SESSION_RE = /No conversation found with session ID|thread not found|session not found|conversation not found|Unknown session:|does not support resume or load for an existing session/i;

function providerSessionErrorTexts(error: unknown, depth = 0, seen = new Set<unknown>()): string[] {
  if (depth > 4 || error == null || seen.has(error)) return [];
  if (typeof error === "string") return [error];
  seen.add(error);
  if (error instanceof Error) {
    const extra = error as Error & { cause?: unknown; data?: unknown };
    return [
      extra.message,
      ...providerSessionErrorTexts(extra.cause, depth + 1, seen),
      ...providerSessionErrorTexts(extra.data, depth + 1, seen),
    ];
  }
  if (typeof error === "object") {
    const record = error as Record<string, unknown>;
    return [
      ...(typeof record.details === "string" ? [record.details] : []),
      ...(typeof record.message === "string" ? [record.message] : []),
    ];
  }
  return [];
}

export function isInvalidProviderSessionError(error: unknown): boolean {
  return providerSessionErrorTexts(error).some((text) => INVALID_PROVIDER_SESSION_RE.test(text));
}

