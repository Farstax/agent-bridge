import { CliTimeoutError, ProviderStallError } from "../cliSupervisor.js";
import {
  classifyAnyProviderError,
  classifyProviderError,
  isFallbackEligibleProviderError,
  OPERATION_ACCESS_DENIED_REASON,
} from "./errorClassification.js";
import { readProviderFailureEvidence } from "./failureEvidence.js";
import type { ProviderErrorClassification, ProviderId } from "./types.js";

export type ProviderFallbackReason =
  | "capacity"
  | "auth_required"
  | "provider_stall"
  | "provider_unavailable"
  | "provider_transport_failure";

export interface ProviderRecoveryDecision {
  readonly classification: ProviderErrorClassification;
  /** Null is terminal; all other values authorize consideration of a successor. */
  readonly reason: ProviderFallbackReason | null;
}

/** Classify actual provider-origin evidence once. Core owns attempt accounting. */
export function decideProviderRecovery(provider: ProviderId | null, error: Error): ProviderRecoveryDecision {
  const providerError = error.name === "RunOutcomeReconciliationError" && error.cause instanceof Error
    ? error.cause : error;
  const classification = provider ? classifyProviderError(provider, providerError) : classifyAnyProviderError(providerError);
  const evidence = readProviderFailureEvidence(error) ?? readProviderFailureEvidence(providerError);
  const localFailure = [error, providerError].some(failure =>
    ["ProviderExecutionCapacityError", "WorkspaceLockBusyError", "LostExecutionLeaseError",
      "ExecutionLockLostError", "PostExecutionHookError", "PreviewCleanupError",
      "AcpTransientRetryCancelledError", "MissingRunOutcomeError", "RunOutcomeReconciliationError"].includes(failure.name),
  );
  if (localFailure || (!evidence && !(providerError instanceof ProviderStallError))
    || (providerError.name === "MissingAcpAnswerError" && ["refusal", "cancelled"].includes((providerError as { stopReason?: string }).stopReason ?? ""))) {
    return { classification, reason: null };
  }
  const reason: ProviderFallbackReason | null =
    providerError instanceof ProviderStallError ? "provider_stall"
    : classification.kind === "auth_required" ? "auth_required"
    : isFallbackEligibleProviderError(classification) ? "capacity"
    : providerError instanceof CliTimeoutError || classification.kind === "transient"
      || classification.kind === "unknown" ? "provider_transport_failure"
    : classification.kind === "fatal" && classification.reason !== OPERATION_ACCESS_DENIED_REASON
      && !/not a git repository/i.test(classification.reason) ? "provider_unavailable"
    : null;
  return { classification, reason };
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

