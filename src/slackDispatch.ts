import { rolloutAllowsNativeDispatch, isRolloutAdmissionRefusal } from "./rolloutAdmissionGate.js";
/**
 * PURPOSE: Receipt-driven admission, one-shot dispatch and restart recovery for
 * Slack events (#943). The only execution it triggers is the injected
 * `dispatch`, which is the existing provider-fallback dispatch; this module owns
 * no execution, queue or delivery logic.
 * INPUTS: authenticated events_api envelopes, durable receipts.
 * OUTPUTS: acknowledgements (after durable admission), terminal receipt states.
 * NEIGHBORS: src/slackIngress.ts, src/index-slack-interactive.ts
 */
import type { BridgeDb, EventReceipt } from "./db.js";
import type { ProviderFallbackChain } from "./providerFallback.js";
import {
  switchManualCli,
  buildCliStatusText,
  getUserCliPreference,
  handleCliSwitchCallback,
  type CliKind,
} from "./interactiveBot.js";
import { EVENT_RECEIPT_CORRELATION_PREFIX, type InteractiveTurnInput } from "./interactiveIngress.js";
import {
  SLACK_RECEIPT_SOURCE,
  admitSlackTurn,
  classifySlackEnvelope,
  slackSurfaceIdentity,
  turnFromReceipt,
  type SlackVerifiedContext,
} from "./slackIngress.js";

export const SLACK_RESTART_NOTICE = "Agent Bridge restarted while handling this message and could not confirm it finished. It was not re-run. Send it again if you still need it.";
export const SLACK_AMBIGUOUS_NOTICE = "This message may not have completed. It was not re-run. Send it again if you still need it.";
export const MAX_RESTART_NOTICES = 20;
/** Slack retries within minutes; settled receipts are kept for diagnosis, then removed. */
export const RECEIPT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export interface SlackReceiptRuntimeDeps {
  db: BridgeDb;
  context: SlackVerifiedContext;
  authorityScope: string;
  /** Existing provider-fallback dispatch for one normalised turn. */
  dispatch: (turn: InteractiveTurnInput) => Promise<unknown>;
  /** Surface-local commands that create no Run (for example `!cli`); true when handled. */
  handleCommand?: (turn: InteractiveTurnInput) => Promise<boolean>;
  /** Native-coordinate notice (channel, thread ts). */
  notify: (channel: string, thread: string | undefined, text: string) => Promise<void>;
  log?: (message: string) => void;
  onAdmissionDegraded?: (reason: "storage" | "backlog") => void;
  onAdmissionRecovered?: () => void;
}

export interface SlackEnvelopeArgs {
  ack: (response?: Record<string, unknown>) => Promise<void>;
  body: any;
}

export function createSlackReceiptRuntime(deps: SlackReceiptRuntimeDeps) {
  const { db, context, authorityScope } = deps;
  const log = deps.log ?? (() => undefined);

  function claimReceipt(id: number): boolean {
    // The consequential SQL claim can lose to closure after this scan started.
    // Expected rollout refusal leaves the original received row untouched.
    try { return db.claimEventReceiptDispatch(id); }
    catch (error) { if (isRolloutAdmissionRefusal(error)) return false; throw error; }
  }

  async function dispatchReceipt(receipt: EventReceipt, stored: InteractiveTurnInput): Promise<void> {
    // Exactly one claimant may execute a receipt.
    if (!claimReceipt(receipt.id)) return;
    const turn: InteractiveTurnInput = { ...stored, scheduledOccurrenceKey: `${EVENT_RECEIPT_CORRELATION_PREFIX}${receipt.id}` };
    try {
      if (await deps.handleCommand?.(turn)) {
        db.finishEventReceipt(receipt.id, { status: "completed" });
        return;
      }
      const outcome = await deps.dispatch(turn);
      // The engine settles a receipt from its Run. Work the durable queue still
      // owns stays open until that Run settles it; a turn that created no Run
      // (a bridge command) has nothing left to wait for.
      const settled = db.getEventReceipt(receipt.id);
      if (settled && (settled.status === "dispatching" || settled.status === "run_created")) {
        const hasPending = db.hasPendingMessageForCorrelationKey(
          slackSurfaceIdentity(context.teamId, context.appId),
          `${EVENT_RECEIPT_CORRELATION_PREFIX}${receipt.id}`,
        );
        if (!hasPending) {
          const run = settled.run_id ? db.getRun(settled.run_id) : null;
          if (run) {
            if (run.status === "done") {
              db.finishEventReceipt(receipt.id, { status: "completed", result_reference: settled.run_id });
            } else if (run.status === "failed" || run.status === "cancelled") {
              db.finishEventReceipt(receipt.id, { status: run.status, result_reference: settled.run_id });
            }
          } else if (outcome === "failed" || outcome === "fenced") {
            db.finishEventReceipt(receipt.id, { status: "failed", error_class: "dispatch_failed" });
          } else if (outcome === "committed") {
            db.finishEventReceipt(receipt.id, { status: "completed" });
          }
        }
      }
    } catch (error) {
      // The provider may already have started: fence, never replay.
      db.finishEventReceipt(receipt.id, { status: "ambiguous", error_class: "dispatch_failed" });
      log(`dispatch failed receipt=${receipt.id} ${error instanceof Error ? error.name : "error"}`);
      await deps.notify(String(turn.delivery.chatId), turn.threadId, SLACK_AMBIGUOUS_NOTICE).catch(() => undefined);
    }
  }

  async function handleEnvelope(args: SlackEnvelopeArgs): Promise<void> {
    const decision = classifySlackEnvelope(args.body, context);
    if (decision.kind === "ignore") {
      log(`event.ignored reason=${decision.reason}`);
      await args.ack().catch(() => undefined);
      return;
    }
    if (!rolloutAllowsNativeDispatch(db.raw)) return; // Slack retries the unacknowledged envelope.
    let admission;
    try {
      admission = admitSlackTurn(db, decision, authorityScope);
    } catch (error) {
      if (isRolloutAdmissionRefusal(error)) return;
      // No durable intent exists, so the envelope must not be acknowledged.
      deps.onAdmissionDegraded?.("storage");
      log("admission failed; envelope not acknowledged");
      return;
    }
    if (admission.kind === "backlog_full") {
      deps.onAdmissionDegraded?.("backlog");
      log("undispatched backlog full; envelope not acknowledged");
      return;
    }
    deps.onAdmissionRecovered?.();
    await args.ack().catch(() => log("acknowledgement failed; the durable receipt is retained"));
    if (admission.kind === "duplicate") return;
    await dispatchReceipt(admission.receipt, admission.turn);
  }

  /**
   * Restart reconciliation. Work the durable queue still owns follows existing
   * queue recovery and is left untouched; other possibly-started work is fenced
   * and never replayed; never-started work runs once.
   */
  async function recoverInterruptedReceipts(): Promise<boolean> {
    if (!rolloutAllowsNativeDispatch(db.raw)) return false;
    let notices = 0;
    for (const receipt of db.listEventReceipts(SLACK_RECEIPT_SOURCE, ["dispatching", "run_created"])) {
      if (!rolloutAllowsNativeDispatch(db.raw)) return false;
      if (db.hasPendingMessageForCorrelationKey(slackSurfaceIdentity(context.teamId, context.appId), `${EVENT_RECEIPT_CORRELATION_PREFIX}${receipt.id}`)) continue;
      const run = receipt.run_id ? db.getRun(receipt.run_id) : null;
      if (run && run.status === "done") {
        db.finishEventReceipt(receipt.id, { status: "completed", result_reference: receipt.run_id });
        continue;
      }
      db.finishEventReceipt(receipt.id, { status: "ambiguous", result_reference: receipt.run_id, error_class: "restart_interrupted" });
      // A linked Run is reported by its own terminal state and orphan
      // reconciliation, so only unlinked work gets a notice here.
      const stored = receipt.run_id ? null : turnFromReceipt(receipt);
      if (stored && notices < MAX_RESTART_NOTICES) {
        notices += 1;
        await deps.notify(String(stored.delivery.chatId), stored.threadId, SLACK_RESTART_NOTICE).catch(() => undefined);
      }
    }
    db.pruneSettledEventReceipts(SLACK_RECEIPT_SOURCE, new Date(Date.now() - RECEIPT_RETENTION_MS).toISOString());
    return true;
  }

  async function recoverReceipts(): Promise<boolean> {
    if (!await recoverInterruptedReceipts()) return false;
    await recoverReceivedReceipts();
    return true;
  }

  /** Only initial recovery reconciles possibly-started dispatches. The
   * existing database probe re-drives exclusively never-started receipts. */
  async function recoverReceivedReceipts(): Promise<void> {
    if (!rolloutAllowsNativeDispatch(db.raw)) return;
    const redispatch: Promise<void>[] = [];
    for (const receipt of db.listEventReceipts(SLACK_RECEIPT_SOURCE, ["received"])) {
      if (!rolloutAllowsNativeDispatch(db.raw)) break;
      const stored = turnFromReceipt(receipt);
      if (!stored) {
        if (claimReceipt(receipt.id)) db.finishEventReceipt(receipt.id, { status: "failed", error_class: "payload_invalid" });
        continue;
      }
      redispatch.push(dispatchReceipt(receipt, stored));
    }
    // Join every dispatch before reporting failure. Initial recovery must
    // never classify a still-running sibling as interrupted on another pass.
    const results = await Promise.allSettled(redispatch);
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  return { handleEnvelope, recoverReceipts, recoverInterruptedReceipts, recoverReceivedReceipts };
}

/** `!cli` is a bridge command: it reports or switches the provider and creates no Run. */
export function createSlackCliCommandHandler(deps: {
  db: BridgeDb;
  surfaceIdentity: string;
  fallbackChain: Pick<ProviderFallbackChain, "setActiveCli">;
  available: () => ReadonlySet<CliKind>;
  hasEngine: (cli: CliKind) => boolean;
  notify: (channel: string, thread: string | undefined, text: string) => Promise<void>;
}): (turn: InteractiveTurnInput) => Promise<boolean> {
  return async (turn) => {
    const [command, requested] = turn.text.trim().split(/\s+/);
    if (command !== "/cli") return false;
    const channel = String(turn.delivery.chatId);
    const available = deps.available();
    const identity = { surfaceIdentity: deps.surfaceIdentity, chatKey: turn.chatKey };
    if (requested) {
      const target = handleCliSwitchCallback(`cli:${requested.toLowerCase()}`);
      if (!target || !available.has(target) || !deps.hasEngine(target)) {
        await deps.notify(channel, turn.threadId, `Unknown or unavailable CLI "${requested.slice(0, 40)}". ${buildCliStatusText(getUserCliPreference(deps.db, identity), available)}`);
        return true;
      }
      try {
        switchManualCli(deps.db, identity, target, deps.fallbackChain);
      } catch (error) {
        if (!isRolloutAdmissionRefusal(error)) throw error;
        await deps.notify(channel, turn.threadId, "Workspace update in progress. Check the current provider before retrying.");
        // The command was handled with a refusal, not a successful switch.
        // Complete its ingress receipt rather than replaying it.
        return true;
      }
    }
    await deps.notify(channel, turn.threadId, buildCliStatusText(getUserCliPreference(deps.db, identity), available));
    return true;
  };
}
