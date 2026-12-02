import type { BridgeDb } from "./db.js";
import type { BridgeEngine, SurfaceNeutralTurnInput } from "./engine.js";
import type { BridgeEvent } from "./events/types.js";
import { ProviderFallbackChain, prepareProviderHandoff } from "./providerFallback.js";
import { RunRepository } from "./repositories/runRepository.js";
import { hasAuthoritativeRunOutcome } from "./runOutcome.js";
import { providerIdForBotName } from "./providers/registry.js";
import { decideProviderRecovery } from "./providers/recoveryVerdict.js";
import { capacityRetryOpportunity } from "./providers/capacityRetryTiming.js";
import { toUserMessage } from "./cli.js";
import { sanitizeProviderFailureText } from "./providers/providerFailureDetail.js";
import type { BotKind } from "./types.js";

export interface SurfaceNeutralProviderRouterOptions {
  db: BridgeDb;
  surfaceIdentity: string;
  initialProvider: BotKind;
  providerChain: readonly BotKind[];
  engineForProvider: (provider: BotKind) => Pick<BridgeEngine, "executeSurfaceNeutralTurn">;
  /**
   * Same routeability predicate interactive routing uses (see
   * canonicalProviderAvailability). Omitted only where every chain member is
   * known runnable, e.g. unit tests.
   */
  isProviderAvailable?: (provider: BotKind) => boolean;
}

export interface SurfaceNeutralProviderRouter extends Pick<BridgeEngine, "executeSurfaceNeutralTurn"> {
  /** Provider the next turn of this conversation starts with, after any fallback. */
  activeProvider(chatKey: string): BotKind | null;
}

/**
 * Provider-neutral fallback for non-messaging Runs.
 * BridgeEngine retains same-provider model fallback; this only advances to the
 * next configured CLI after that provider has exhausted its own model chain.
 */
export function createSurfaceNeutralProviderRouter(
  options: SurfaceNeutralProviderRouterOptions,
): SurfaceNeutralProviderRouter {
  const ordered = [
    options.initialProvider,
    ...options.providerChain.filter((provider) => provider !== options.initialProvider),
  ];
  const probe = options.isProviderAvailable ?? (() => true);
  const fallback = new ProviderFallbackChain(
    ordered,
    options.db,
    options.surfaceIdentity,
    (provider) => probe(provider as BotKind),
  );
  // Routing state is per admitted Turn, not a sticky failed-chain cursor.

  return {
    activeProvider(chatKey: string): BotKind | null {
      // Read-only peek: a status/list poll must never mutate shared per-chat
      // routing state while a real attempt may be concurrently executing or
      // about to advance (#1114 P0). This also covers the uninitialised-chat
      // case correctly: chatActiveIdx defaults to the configured head either
      // way, so an unavailable head is never advertised as nextProvider
      // before the first turn.
      return fallback.peekActiveCli(chatKey) as BotKind | null;
    },
    async executeSurfaceNeutralTurn(input: SurfaceNeutralTurnInput) {
      fallback.resetToHead(input.chatKey);
      fallback.setActiveCli(input.chatKey, options.initialProvider);
      const tried = new Set<string>();

      // A recovery stays inside the admitted Run and the existing finite fallback chain.
      // Each provider can receive at most one fresh, inspection-first recovery attempt.
      let attemptMode: "initial" | "recovery" | "fallback" = "initial";
      const failures: string[] = [];
      let provider = fallback.getActiveCli(input.chatKey) as BotKind;
      for (;;) {
        // The chain returns its head when nothing is routeable; a non-messaging
        // Run must fail clearly instead of invoking an unusable provider.
        if (!probe(provider)) {
          console.error(`[surface-neutral-router] no available provider in chain ${ordered.join(",")} surface=${options.surfaceIdentity ?? "unknown"}`);
          throw new Error("no available provider in the configured chain");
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
              throw new Error("outward Run provider attribution lost its active Run");
            }
          });
        }
        tried.add(provider);
        const engine = options.engineForProvider(provider);
        let attemptEvents: BridgeEvent[] = [];
        const providerInput: SurfaceNeutralTurnInput = {
          ...input,
          prompt: failures.length === 0 ? input.prompt : [
            "[Agent Bridge provider recovery]",
            "Original objective follows below. Inspect previous tool actions, repository state, artifacts and durable outcomes before any side effect.",
            "Preserve verified progress and perform only unfinished work. Do not retry an action whose result is uncertain without inspecting it first.",
            ...(failures.length <= 3 ? failures : [failures[0], ...failures.slice(-2)])
              .map((failure) => "Previous provider error: " + failure),
            "",
            input.prompt,
          ].join("\n"),
          // The original continuation session is mandatory only for its admitted
          // first attempt. A successor provider must never inherit that requirement.
          requireBoundProviderSession: input.requireBoundProviderSession === true
            && attemptMode === "initial" && provider === options.initialProvider,
          freshProviderSession: attemptMode !== "initial"
            || (input.requireBoundProviderSession === true && provider !== options.initialProvider),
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
              attemptEvents = [event];
              return;
            }
            attemptEvents.push(event);
          },
        };
        try {
          const result = await engine.executeSurfaceNeutralTurn(providerInput);
          const completed = [...attemptEvents].reverse().find(
            (event): event is Extract<BridgeEvent, { type: "run.completed" }> => event.type === "run.completed",
          );
          for (const event of attemptEvents) {
            if (event.type === "run.failed" || event.type === "run.cancelled" || event.type === "run.completed") continue;
            input.collect(event);
          }
          if (completed) {
            input.collect({ ...completed, text: result.text, sessionId: result.sessionId });
          }
          return result;
        } catch (error) {
          // Same authoritative verdict as interactive routing; this router only
          // advances along the chain it was constructed with.
          // Retry only a provider-origin failure and always hand off with
          // inspection-first context if earlier tool effects are uncertain.
          const failure = error instanceof Error ? error : new Error(String(error));
          const decision = decideProviderRecovery(providerIdForBotName(provider), failure);
          // A completed/blocked outcome is not an abandoned attempt. Keep a
          // scheduled continuation when only its final presentation was lost;
          // for an actual provider failure, preserve the existing stale-wake
          // cleanup and inspection-first successor behaviour.
          const settled = hasAuthoritativeRunOutcome(options.db, input.runId, input.ordinaryWorkstreamId);
          const recoverable = decision.reason !== null && !settled && input.mayContinueRecovery?.() !== false;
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
          const handoff = (target: BotKind, reason: string): void => {
            const identity = { surfaceIdentity: options.surfaceIdentity, chatKey: input.chatKey };
            if (options.db.getRun(input.runId)?.status === "running") {
              options.db.runWithLockFence(input.laneHandle, () =>
                prepareProviderHandoff(options.db, identity, target, reason, input.runId));
            } else {
              prepareProviderHandoff(options.db, identity, target, reason);
            }
          };
          if (attemptMode !== "recovery" && decision.freshSessionRetry) {
            handoff(provider, "provider_recovery");
            for (const event of attemptEvents) {
              if (event.type === "run.diagnostic") input.collect(event);
            }
            attemptMode = "recovery";
            continue;
          }
          // Both routes use the same finite untried-provider selection; a
          // concurrent read-only status peek cannot shift this Run's budget.
          const next = fallback.nextUntriedAvailable(input.chatKey, tried) as BotKind | null;
          if (decision.capacityExhausted) input.onProviderCapacity?.(capacityRetryOpportunity(failure));
          input.onProviderRecoveryDecision?.(decision.reason, next === null, next && next !== provider
            ? { fromProvider: provider, toProvider: next } : undefined);
          if (!next) {
            for (const event of attemptEvents) input.collect(event);
            throw error;
          }
          handoff(next, `fallback_from_${provider}`);
          fallback.setActiveCli(input.chatKey, next);
          provider = next;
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
