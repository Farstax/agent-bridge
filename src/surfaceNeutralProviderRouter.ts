import type { BridgeDb } from "./db.js";
import type { BridgeEngine, StagedCliResult, SurfaceNeutralTurnInput } from "./engine.js";
import type { BridgeEvent } from "./events/types.js";
import { ProviderFallbackChain, prepareProviderHandoff } from "./providerFallback.js";
import { RunRepository } from "./repositories/runRepository.js";
import { hasAuthoritativeRunOutcome, missingOutcomeRetries, resetAbandonedRunDisposition, RunOutcomeReconciliationError } from "./runOutcome.js";
import { isAcpBackedBot, providerIdForBotName } from "./providers/registry.js";
import { decideProviderRecovery, isInvalidProviderSessionError, type ProviderRecoveryDecision } from "./providers/recoveryVerdict.js";
import { buildAcpFailureDiagnosticEvent, hasAcpFailureDiagnostic } from "./providers/acpFailureDiagnostic.js";
import { providerCapacityOpportunity } from "./providers/capacityRetryTiming.js";
import { CLAUDE_OAUTH_REFRESH_RETRY_DELAY_MS, TRANSIENT_RETRY_DELAY_MS } from "./providers/acpTransientRetry.js";
import { claudeHourlyQuotaResetHint, isClaudeOAuthRefreshContention, isConfirmedProviderQuota } from "./providers/errorClassification.js";
import { toUserMessage } from "./cli.js";
import { sanitizeProviderFailureText } from "./providers/providerFailureDetail.js";
import { persistProviderSession } from "./providers/sessionRuntime.js";
import { prependProviderFallbackContinuation } from "./promptWrapping.js";
import type { BotKind, RouteableBotKind } from "./types.js";
import { mergeProviderFailureEvidence, readProviderFailureEvidence, type ProviderFailureEvidence } from "./providers/failureEvidence.js";

export type AlternateProviderModel = { model: string; from: string | null };
/** Native execution reports the error and configured model alternative, never chooses recovery. */
export type NativeProviderFailureReport = (error: Error, alternateModel: AlternateProviderModel | null) => ProviderRecoveryDecision & { recoverable: boolean };

export interface SurfaceNeutralProviderRouterOptions<P extends RouteableBotKind = BotKind> {
  db: BridgeDb;
  surfaceIdentity: string;
  initialProvider: P;
  providerChain: readonly P[];
  engineForProvider: (provider: P) => Pick<BridgeEngine, "executeSurfaceNeutralTurn">;
  /**
   * Same routeability predicate interactive routing uses (see
   * canonicalProviderAvailability). Omitted only where every chain member is
   * known runnable, e.g. unit tests.
   */
  isProviderAvailable?: (provider: P) => boolean;
  /** Authorised Codex usage telemetry, consulted only when the rejection itself
   * carries no reset time. Every surface supplies the same production reader. */
  fetchCodexCapacityResetAt?: () => Promise<string | null>;
}

export interface SurfaceNeutralProviderRouter<P extends RouteableBotKind = BotKind> extends Pick<BridgeEngine, "executeSurfaceNeutralTurn"> {
  /** Provider the next turn of this conversation starts with, after any fallback. */
  activeProvider(chatKey: string): P | null;
}

/**
 * The Core's finite provider-attempt loop for an admitted Run, irrespective
 * of transport. Native execution reports failures and executes the selected attempt.
 */
export function createSurfaceNeutralProviderRouter<P extends RouteableBotKind = BotKind>(
  options: SurfaceNeutralProviderRouterOptions<P>,
): SurfaceNeutralProviderRouter<P> {
  const ordered = [
    options.initialProvider,
    ...options.providerChain.filter((provider) => provider !== options.initialProvider),
  ];
  const probe = options.isProviderAvailable ?? (() => true);
  const fallback = new ProviderFallbackChain(
    ordered,
    options.db,
    options.surfaceIdentity,
    (provider) => probe(provider as P),
  );
  // The router lives for its owning scope: an ACP Run or an autonomous
  // Episode. Preserve the active provider across Turns in that scope.

  return {
    activeProvider(chatKey: string): P | null {
      // Read-only peek: a status/list poll must never mutate shared per-chat
      // routing state while a real attempt may be concurrently executing or
      // about to advance (#1114 P0). This also covers the uninitialised-chat
      // case correctly: chatActiveIdx defaults to the configured head either
      // way, so an unavailable head is never advertised as nextProvider
      // before the first turn.
      return fallback.peekActiveCli(chatKey) as P | null;
    },
    async executeSurfaceNeutralTurn(input: SurfaceNeutralTurnInput) {
      const tried = new Set<string>();

      // A recovery stays inside the admitted Run and the existing finite fallback chain.
      // Proven pre-submission failures may use the finite availability chain.
      // A possibly executed objective has ONE reconciliation across all attempts.
      const reconciliation = input.reconciliation ?? { used: false };
      if (reconciliation.requiresInspection && reconciliation.used) {
        throw new RunOutcomeReconciliationError("Original intent remains unresolved: the recovery inspection allowance was already consumed.");
      }
      let attemptMode: "initial" | "retry" | "recovery" | "model" | "fallback" = "initial";
      let sameProviderRetried = false;
      let modelFallback: AlternateProviderModel | undefined;
      let providerRetryDelayMs: number | undefined;
      const failures: string[] = [];
      let provider = fallback.getActiveCli(input.chatKey) as P;
      let priorEvidence: ProviderFailureEvidence | null = reconciliation.requiresInspection ? { promptSubmitted: true } : null;
      let retained: { result: StagedCliResult; provider: P; events: BridgeEvent[] } | undefined;
      const settleResult = (result: StagedCliResult, events: BridgeEvent[]) => {
        if (result.stopReason !== "cancelled" && result.stopReason !== "refusal"
          && (result.objectiveUnconfirmed || retained?.result.objectiveUnconfirmed)
          && !hasAuthoritativeRunOutcome(options.db, input.runId, input.ordinaryWorkstreamId)) {
          const note = "Objective completion is unconfirmed: the provider finished, but Agent Bridge could not verify or record the outcome. Inspect the answer and prior work before treating the objective as complete or retrying it.";
          result = { ...result, text: `${result.text}\n\n${note}`.trim() };
        }
        const completed = [...events].reverse().find((event): event is Extract<BridgeEvent, { type: "run.completed" }> => event.type === "run.completed");
        for (const event of events) {
          if (event.type === "run.completed" || (event.type === "run.cancelled" && result.stopReason !== "cancelled")) continue;
          input.collect(event);
        }
        if (completed) input.collect({ ...completed, text: result.text, sessionId: result.sessionId });
        return result;
      };
      const settleRetained = () => {
        input.onProviderExecutionSettled?.();
        const saved = retained!;
        if (input.mayContinueRecovery?.() === false) throw new Error("recovery authority lost");
        if (options.db.getRun(input.runId)?.status === "running" && saved.provider !== provider) {
          options.db.runWithLockFence(input.laneHandle, () => {
            if (!new RunRepository(options.db.raw).updateRunningRunBot(input.runId, saved.provider)) throw new Error("Run provider attribution lost its active Run");
          });
        }
        return settleResult({ ...saved.result, retainedProvider: saved.provider }, saved.events.filter(event => event.type !== "run.diagnostic"));
      };
      for (;;) {
        // Availability can change after initial selection. Skip an unavailable
        // provider and keep searching the finite authorised chain.
        if (!probe(provider)) {
          const next = fallback.nextUntriedAvailable(input.chatKey, tried) as P | null;
          if (!next) {
            if (retained) return settleRetained();
            console.error(`[surface-neutral-router] no available provider in chain ${ordered.join(",")} surface=${options.surfaceIdentity ?? "unknown"}`);
            throw new Error("no available provider in the configured chain");
          }
          provider = next;
          sameProviderRetried = false;
          modelFallback = undefined;
          providerRetryDelayMs = undefined;
          attemptMode = "fallback";
          fallback.setActiveCli(input.chatKey, next);
        }
        // An outcome/continuation helper runs *inside* the native provider
        // attempt, before buffered run.started events are published. Its
        // provider fence must already match this attempt, including after a
        // cross-provider fallback. Use the existing Run repository and lane
        // fence rather than adding another ACP lifecycle/settlement owner.
        const activeRun = options.db.getRun(input.runId);
        if (activeRun?.status === "running" && activeRun.bot !== provider) {
          options.db.runWithLockFence(input.laneHandle, () => {
            if (!new RunRepository(options.db.raw).updateRunningRunBot(input.runId, provider)) {
              throw new Error("Run provider attribution lost its active Run");
            }
          });
        }
        tried.add(provider);
        const engine = options.engineForProvider(provider);
        let attemptEvents: BridgeEvent[] = [];
        const report: { value?: { error: Error; decision: ReturnType<NativeProviderFailureReport>; alternateModel: AlternateProviderModel | null } } = {};
        const inspecting = priorEvidence?.promptSubmitted === true;
        const reportProviderFailure: NativeProviderFailureReport = (error, alternateModel) => {
          if (priorEvidence?.promptSubmitted && readProviderFailureEvidence(error)?.promptSubmitted !== false) reconciliation.used = true;
          const decision = { ...decideProviderRecovery(providerIdForBotName(provider), error), recoverable: false };
          decision.recoverable = decision.reason !== null && !reconciliation.used && input.mayContinueRecovery?.() !== false
            && !hasAuthoritativeRunOutcome(options.db, input.runId, input.ordinaryWorkstreamId);
          report.value = { error, decision, alternateModel };
          return decision;
        };
        const providerInput: SurfaceNeutralTurnInput = {
          ...input,
          sessionId: attemptMode === "retry" && retained?.provider === provider ? retained.result.sessionId : input.sessionId,
          prompt: failures.length === 0 ? input.prompt : prependProviderFallbackContinuation([
            "[Agent Bridge provider recovery]",
            ...(failures.length <= 3 ? failures : [failures[0], ...failures.slice(-2)])
              .map((failure) => "Previous provider error: " + failure),
            "Sanitised original error: " + failures[0],
            "",
            input.prompt,
          ].join("\n")),
          // The original continuation session is mandatory only for its admitted
          // first attempt. A successor provider must never inherit that requirement.
          requireBoundProviderSession: input.requireBoundProviderSession === true
            && (attemptMode === "initial" || attemptMode === "retry") && provider === options.initialProvider,
          freshProviderSession: (attemptMode !== "initial" && attemptMode !== "retry")
            || (input.requireBoundProviderSession === true && provider !== options.initialProvider),
          reconciliation,
          reconcileMissingOutcome: async invoke => {
            if (inspecting || reconciliation.used || missingOutcomeRetries() === 0 || input.mayContinueRecovery?.() === false) return null;
            priorEvidence = { promptSubmitted: true };
            try {
              const result = await invoke();
              reconciliation.used = true;
              return result;
            } catch (error) {
              if (readProviderFailureEvidence(error)?.promptSubmitted !== false) reconciliation.used = true;
              throw error;
            }
          },
          providerRetryDelayMs,
          modelFallback,
          reportProviderFailure,
          eventContext: { ...input.eventContext, bot: provider },
          // BridgeEngine emits run.started for every actual CLI process,
          // including same-provider model fallback and fresh-session retries.
          // A new process supersedes the abandoned attempt for this one
          // durable Run, so retain only bounded lifecycle events from the
          // latest real attempt. Text deltas remain streaming/non-terminal.
          collect: (event) => {
            if (event.type === "text.delta") {
              input.collect(event);
              return;
            }
            if (event.type === "run.started") {
              input.onProviderExecutionStarted?.();
              // Persist actual process evidence for interrupted-owner reconciliation.
              // Keep non-terminal attempt diagnostics, not an abandoned attempt's
              // terminal Run event. The logical Run settles only once.
              const prior = attemptEvents.filter(item => item.type === "run.diagnostic");
              if (event.process) { input.collect(event); attemptEvents = prior; }
              else attemptEvents = [event, ...prior];
              return;
            }
            attemptEvents.push(event);
          },
        };
        try {
          if (input.mayContinueRecovery?.() === false) throw new Error("recovery authority lost");
          const result = await engine.executeSurfaceNeutralTurn(providerInput);
          if (inspecting) reconciliation.used = true;
          // Engine staged a real answer and retained its artifacts, but its
          // reporting-only exchange failed. Route that provider error, not
          // the already executed original objective as an unexecuted prompt.
          if (report.value?.decision.recoverable) {
            retained = { result, provider, events: attemptEvents };
            throw report.value.error;
          }
          if (retained && result.stopReason !== "cancelled" && !hasAuthoritativeRunOutcome(options.db, input.runId, input.ordinaryWorkstreamId)) {
            result.text = retained.result.text + "\n\n" + result.text;
          }
          return settleResult(result, attemptEvents);
        } catch (error) {
          // Same authoritative verdict as interactive routing; this router only
          // advances along the chain it was constructed with.
          // Retry only a provider-origin failure and always hand off with
          // inspection-first context if earlier tool effects are uncertain.
          const failure = error instanceof Error ? error : new Error(String(error));
          const decision = report.value?.error === failure ? report.value.decision : reportProviderFailure(failure, null);
          // A completed/blocked outcome is not an abandoned attempt. Keep a
          // scheduled continuation when only its final presentation was lost;
          // for an actual provider failure, preserve the existing stale-wake
          // cleanup and inspection-first successor behaviour.
          const settled = hasAuthoritativeRunOutcome(options.db, input.runId, input.ordinaryWorkstreamId);
          const recoverable = decision.recoverable && input.mayContinueRecovery?.() !== false;
          const currentEvidence = readProviderFailureEvidence(failure);
          const quota = isConfirmedProviderQuota(decision.classification);
          if (input.onProviderFailure && currentEvidence && (quota || decision.classification.kind === "auth_required")) {
            const resetHint = quota && provider === "claude"
              ? claudeHourlyQuotaResetHint(failure.cause instanceof Error ? failure.cause : failure) : undefined;
            input.onProviderFailure(failure, {
              provider, reason: quota ? "provider_quota" : "provider_auth_required",
              promptSubmitted: currentEvidence.promptSubmitted, ...(resetHint ? { resetHint } : {}),
              ...(currentEvidence.claudeAuthDegradedReason ? { authDetail: toUserMessage(failure) } : {}),
            });
          }
          const possiblyExecuted = currentEvidence?.promptSubmitted !== false;
          const priorMayHaveExecuted = priorEvidence !== null && priorEvidence.promptSubmitted !== false;
          const unresolved = (): RunOutcomeReconciliationError =>
            new RunOutcomeReconciliationError(`Original intent remains unresolved after provider failure: ${toUserMessage(failure)}. Inspect prior results before repeating work.`, { cause: failure });
          if (decision.reason !== null && reconciliation.used && !settled && input.mayContinueRecovery?.() !== false) {
            if (retained) {
              for (const event of attemptEvents) if (event.type === "run.diagnostic") input.collect(event);
              return settleRetained();
            }
            await input.onProviderRecoveryDecision?.(null, false);
            for (const event of attemptEvents) input.collect(event);
            throw failure instanceof RunOutcomeReconciliationError || failure.name === "MissingRunOutcomeError" ? failure : unresolved();
          }
          if (!recoverable) {
            input.onProviderRecoveryDecision?.(null, false);
            for (const event of attemptEvents) input.collect(event);
            throw error;
          }
          // The ACP runtime supplies provenance; ordinary local errors do not
          // acquire recovery eligibility. Do not replay a failed task verbatim:
          // a fresh native session receives inspection-first context instead.
          const originalError = failure.name === "RunOutcomeReconciliationError" && failure.cause instanceof Error
            ? failure.cause : failure;
          const summarizedError = toUserMessage(originalError);
          const errorContext = originalError.message.includes(":")
            && summarizedError === originalError.message.split(":")[0]
            ? sanitizeProviderFailureText(originalError.message)
            : summarizedError;
          failures.push(errorContext.slice(0, 1_000));
          const handoff = (target: P, reason: string): void => {
            const identity = { surfaceIdentity: options.surfaceIdentity, chatKey: input.taskSelection?.sessionChatKey ?? input.chatKey };
            if (options.db.getRun(input.runId)?.status === "running") {
              options.db.runWithLockFence(input.laneHandle, () =>
                prepareProviderHandoff(options.db, identity, target, reason, input.runId, true));
            } else {
              prepareProviderHandoff(options.db, identity, target, reason, undefined, true);
            }
          };
          // A provider engine may end and recreate its supervisor lifecycle
          // between attempts (outward ACP). Only the logical Run owns retry
          // admission. A genuinely pre-launch failure has nothing to contain.
          const beforeRecovery = async () => {
            if (input.mayContinueRecovery?.() === false) throw error;
            await input.beforeProviderRecovery?.();
          };
          const invalidSession = isInvalidProviderSessionError(failure);
          const canRetryProvider = !sameProviderRetried && decision.reason === "provider_transport_failure"
            && (!invalidSession || !providerInput.requireBoundProviderSession);
          const alternative = report.value?.alternateModel;
          const canTryModel = decision.reason === "capacity" && !(decision.classification.kind === "capacity_exhausted" && decision.classification.accountWide) && !modelFallback && alternative
            && provider !== "opencode" && !providerInput.requireBoundProviderSession
            && !(input.taskSelection?.provider === provider && input.taskSelection.model);
          if (probe(provider) && (canRetryProvider || canTryModel)) {
            priorEvidence = mergeProviderFailureEvidence(priorEvidence, currentEvidence ?? { promptSubmitted: true });
            await beforeRecovery();
            if (input.mayContinueRecovery?.() === false) throw error;
            if (canTryModel) {
              modelFallback = alternative;
              providerRetryDelayMs = undefined;
              attemptMode = "model";
              const providerId = providerIdForBotName(provider);
              if (providerId && isAcpBackedBot(provider) && !hasAcpFailureDiagnostic(failure)) {
                attemptEvents.push(buildAcpFailureDiagnosticEvent(providerId, failure, providerInput.eventContext, process.env, {
                  retryEligible: true, promptSubmitted: currentEvidence?.promptSubmitted,
                }));
              }
            } else {
              sameProviderRetried = true;
              providerRetryDelayMs = possiblyExecuted || invalidSession ? undefined
                : providerIdForBotName(provider) === "claude" && isClaudeOAuthRefreshContention(failure)
                  ? CLAUDE_OAUTH_REFRESH_RETRY_DELAY_MS : TRANSIENT_RETRY_DELAY_MS;
              attemptMode = possiblyExecuted || invalidSession || providerInput.freshProviderSession
                || (providerInput.requireBoundProviderSession && decision.classification.kind === "unknown") ? "recovery" : "retry";
            }
            if (attemptMode === "retry") {
              if (options.db.getRun(input.runId)?.status === "running") {
                options.db.runWithLockFence(input.laneHandle, () => resetAbandonedRunDisposition(options.db, input.runId));
              }
            } else handoff(provider, "provider_recovery");
            for (const event of attemptEvents) {
              if (event.type === "run.diagnostic") input.collect(event);
            }
            continue;
          }
          // Both routes use the same finite untried-provider selection; a
          // concurrent read-only status peek cannot shift this Run's budget.
          const next = fallback.nextUntriedAvailable(input.chatKey, tried) as P | null;
          // Preserve submission knowledge across provider changes. Once any
          // attempt may have started work, the next authorized attempt must
          // inspect before acting and its failure can consume reconciliation.
          priorEvidence = mergeProviderFailureEvidence(priorEvidence, currentEvidence ?? { promptSubmitted: true });
          // No remaining provider can run. Release before quota telemetry or
          // terminal presentation; a real fallback keeps the exact claim.
          if (!next && !retained) input.onProviderExecutionSettled?.();
          const deferQuota = decision.reason === "capacity" && !reconciliation.used
            && input.deferCapacity === true && Boolean(input.onProviderCapacity);
          if (decision.reason === "capacity" && !reconciliation.used && (next || !retained)) {
            input.onProviderCapacity?.(
              await providerCapacityOpportunity(provider, failure, options.fetchCodexCapacityResetAt),
              { requiresInspection: priorMayHaveExecuted || possiblyExecuted },
            );
          }
          if (!next && retained) {
            for (const event of attemptEvents) if (event.type === "run.diagnostic") input.collect(event);
            return settleRetained();
          }
          if (!next && (priorMayHaveExecuted || possiblyExecuted) && !deferQuota) {
            await input.onProviderRecoveryDecision?.(null, false);
            for (const event of attemptEvents) input.collect(event);
            throw unresolved();
          }
          if (next) {
            await beforeRecovery();
            if (input.mayContinueRecovery?.() === false) throw error;
          }
          await input.onProviderRecoveryDecision?.(decision.reason, next === null, next && next !== provider
            ? { fromProvider: provider, toProvider: next } : undefined);
          if (!next) {
            for (const event of attemptEvents) input.collect(event);
            throw error;
          }
          if (input.mayContinueRecovery?.() === false) throw error;
          if (decision.reason === "provider_stall" && !input.requireBoundProviderSession && options.db.getRun(input.runId)?.status === "running") {
            options.db.runWithLockFence(input.laneHandle, () => persistProviderSession(options.db,
              { surfaceIdentity: options.surfaceIdentity, chatKey: input.taskSelection?.sessionChatKey ?? input.chatKey }, provider, null));
          }
          handoff(next, `fallback_from_${provider}`);
          fallback.setActiveCli(input.chatKey, next);
          provider = next;
          sameProviderRetried = false;
          modelFallback = undefined;
          providerRetryDelayMs = undefined;
          attemptMode = "fallback";
          // The failed provider/model attempt was abandoned in favour of the
          // next configured CLI. Preserve its non-terminal diagnostics for
          // audit (especially prompt-submission evidence) without letting its
          // terminal event settle the single durable Run owned by the eventual
          // successful attempt.
          for (const event of attemptEvents) {
            if (event.type === "run.diagnostic") input.collect(event);
          }
        }
      }
    },
  };
}
