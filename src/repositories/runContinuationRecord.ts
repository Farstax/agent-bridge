/** Durable continuation shape and shared readback. No execution/runtime dependencies. */
import type { BridgeDb } from "../db.js";
import type { RouteableBotKind } from "../types.js";

export const RUN_CONTINUATION_PREFIX = "run-continuation:v1:";
export const OUTWARD_RUN_ACCEPTED_TURN_PREFIX = "outward-run-accepted-turn:v1:";

/** Existing Workstream binding generation: deliberate selection or eligible same-provider rotation. */
export function outwardSelectionRevisionKey(chatKey: string): string {
  return `outward-selection-revision:v1:${JSON.stringify(chatKey)}`;
}

export function readOutwardSelectionRevision(setting: (key: string) => string | null | undefined, chatKey: string): number {
  const raw = setting(outwardSelectionRevisionKey(chatKey));
  if (raw === null || raw === undefined) return 0;
  const revision = Number(raw);
  if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(revision) || revision < 0) throw new Error("invalid outward selection revision");
  return revision;
}

export const CONTROLLED_ROLLOUT_INTERRUPTION = "interrupted_by_controlled_rollout";
/** Recorded when recovery proves that a Run's owning process has gone. */
export const OWNER_LOST_RUN_ERROR = "Process interrupted by bridge restart";
export const OWNER_LOST_AUDIT_REASON = "interrupted_owner";

/** The audit reason proving why an interrupted Run may be resumed, or null if it may not.
 * A lost owner resumes Desk Runs only; messaging surfaces tell the user instead. */
export function resumableInterruption(run: { status: string; error?: string | null; surface_identity?: string | null }): string | null {
  if (run.status !== "failed") return null;
  if (run.error === CONTROLLED_ROLLOUT_INTERRUPTION) return CONTROLLED_ROLLOUT_INTERRUPTION;
  return run.error === OWNER_LOST_RUN_ERROR && run.surface_identity === "acp:outward" ? OWNER_LOST_AUDIT_REASON : null;
}

export type RunContinuationState = "pending" | "claimed" | "completed" | "failed" | "expired" | "cancelled";


export interface RolloutProvenance {
  reconciledAt: string;
  reason: string;
  reconciliationAuditId: string;
  originRunId: string;
  surfaceIdentity: string;
  chatKey: string;
  provider: RouteableBotKind;
}

export interface RunContinuation {
  version: 1;
  id: string;
  originRunId: string;
  surfaceIdentity: string;
  chatKey: string;
  provider: RouteableBotKind;
  reason: string;
  requestedAt: string;
  dueAt: string;
  expiresAt: string;
  state: RunContinuationState;
  claimedAt?: string;
  claimRunId?: string;
  /** Unique acquisition generation within a continuation-runner process. */
  claimToken?: string;
  claimExpiresAt?: string;
  /** Original scanner authority transferred atomically to this exact queue row. */
  queuedClaim?: { messageId: number; token: string };
  completedAt?: string;
  error?: string;
  delivery?: { chatId: string | number; chatType: string; threadId?: string | number };
  /** Authenticated native origin, captured from the existing Run binding at request time. */
  nativeActor?: { actorId: string; workspace: string };
  rolloutProvenance?: RolloutProvenance;
  /** Qualified accepted origin captured before a controlled OSS rollout fence. */
  rolloutRecoveryOnly?: true;
  recoveryOriginalTurnId?: number;
  /** Ordinary continuation run admitted after its durable queue handoff. */
  successorRunId?: string;
  /**
   * Consecutive agent-initiated continuations in this chain, including this one.
   * A capacity wait carries its origin Run's depth unchanged. Absent on legacy records.
   */
  depth?: number;
  /** A settled capacity rejection may re-enter the existing fallback path. */
  capacityWait?: true;
  /** Prior work may have executed. False requires positive non-submission evidence; legacy capacity waits are unknown. */
  requiresInspection?: boolean;
  /** Durable retries preserve an inspection recovery already consumed by an uncertain attempt. */
  reconciliationUsed?: true;
  /** The initial capacity notice is a durable one-shot delivery decision. */
  capacityNoticeSent?: true;
  /** Original queue receipt retained through capacity recovery. */
  retainedPendingMessageIds?: number[];
  /** An ACP-v1 deferred Workstream payload. The existing settings-backed
   * continuation record owns the original admitted input; no second queue or
   * transcript database is introduced. */
  outward?: { sessionId: string; prompt: string; attachmentCount: number; receiptKey?: string; ordinaryContinuations?: true };
  /** Authorised ordinary Desk wake binds this persisted Workstream, never chatKey guessing. */
  outwardSessionId?: string;
  /** Selection generation captured when this outward wake was requested. */
  selectionRevision?: number;
  /** The task was retired due to capacity expiry and awaits final notification. */
  expiryDeliveryPending?: true;
}

export function parseRunContinuation(value: string): RunContinuation | null {
  try {
    const candidate = JSON.parse(value) as RunContinuation;
    if (
      candidate?.version !== 1
      || !candidate.id
      || !candidate.originRunId
      || !candidate.surfaceIdentity
      || !candidate.chatKey
      || !candidate.provider
      || !candidate.reason
      || !["pending", "claimed", "completed", "failed", "expired", "cancelled"].includes(candidate.state)
    ) return null;
    if (candidate.nativeActor !== undefined && (!candidate.delivery ||
      typeof candidate.nativeActor?.actorId !== "string" || !candidate.nativeActor.actorId ||
      typeof candidate.nativeActor.workspace !== "string" || !candidate.nativeActor.workspace)) return null;
    if (candidate.selectionRevision !== undefined && (!Number.isSafeInteger(candidate.selectionRevision) || candidate.selectionRevision < 0)) return null;
    if (candidate.depth !== undefined && (!Number.isSafeInteger(candidate.depth) || candidate.depth < 0)) return null;
    if (candidate.capacityWait !== undefined && candidate.capacityWait !== true) return null;
    if (candidate.requiresInspection !== undefined && typeof candidate.requiresInspection !== "boolean") return null;
    if (candidate.reconciliationUsed !== undefined && candidate.reconciliationUsed !== true) return null;
    if (candidate.rolloutRecoveryOnly !== undefined && candidate.rolloutRecoveryOnly !== true) return null;
    if (candidate.recoveryOriginalTurnId !== undefined
      && (!Number.isSafeInteger(candidate.recoveryOriginalTurnId) || candidate.recoveryOriginalTurnId < 1)) return null;
    if (candidate.rolloutRecoveryOnly && (candidate.surfaceIdentity !== "acp:outward" || !candidate.outwardSessionId
      || !candidate.recoveryOriginalTurnId || candidate.capacityWait)) return null;
    if (candidate.capacityNoticeSent !== undefined && candidate.capacityNoticeSent !== true) return null;
    if (candidate.expiryDeliveryPending !== undefined && candidate.expiryDeliveryPending !== true) return null;
    if (candidate.claimToken !== undefined && (typeof candidate.claimToken !== "string" || !candidate.claimToken)) return null;
    if (candidate.queuedClaim !== undefined && (!Number.isSafeInteger(candidate.queuedClaim.messageId) || candidate.queuedClaim.messageId < 1 || typeof candidate.queuedClaim.token !== "string" || !candidate.queuedClaim.token)) return null;
    if (candidate.retainedPendingMessageIds !== undefined && (!Array.isArray(candidate.retainedPendingMessageIds) || candidate.retainedPendingMessageIds.some((id) => !Number.isSafeInteger(id) || id < 1))) return null;
    if (candidate.successorRunId !== undefined && typeof candidate.successorRunId !== "string") return null;
    if (candidate.outwardSessionId !== undefined && (
      candidate.surfaceIdentity !== "acp:outward" || candidate.capacityWait === true ||
      typeof candidate.outwardSessionId !== "string" || !candidate.outwardSessionId ||
      candidate.outwardSessionId.length > 256
    )) return null;
    if (candidate.outward !== undefined && (
      candidate.surfaceIdentity !== "acp:outward" || candidate.capacityWait !== true ||
      typeof candidate.outward.sessionId !== "string" || !candidate.outward.sessionId ||
      candidate.outward.sessionId.length > 256 ||
      typeof candidate.outward.prompt !== "string" || candidate.outward.prompt.length > 160_000 ||
      !Number.isSafeInteger(candidate.outward.attachmentCount) ||
      candidate.outward.attachmentCount < 0 || candidate.outward.attachmentCount > 8 ||
      (candidate.outward.receiptKey !== undefined && (typeof candidate.outward.receiptKey !== "string" || candidate.outward.receiptKey.length > 512))
      || (candidate.outward.ordinaryContinuations !== undefined && candidate.outward.ordinaryContinuations !== true)
    )) return null;
    if (candidate.rolloutProvenance) {
      const p = candidate.rolloutProvenance;
      if (
        !p
        || typeof p.reconciledAt !== "string"
        || typeof p.reason !== "string"
        || typeof p.reconciliationAuditId !== "string"
        || typeof p.originRunId !== "string"
        || typeof p.surfaceIdentity !== "string"
        || typeof p.chatKey !== "string"
        || typeof p.provider !== "string"
      ) return null;
    }
    if ((candidate.outward || candidate.outwardSessionId) && candidate.surfaceIdentity === "acp:outward") return candidate;
    if (candidate.delivery) return candidate;
    if (candidate.surfaceIdentity.startsWith("telegram:")) {
      const match = /^(-?\d+)(?::(\d+))?$/.exec(candidate.chatKey);
      if (!match) return null;
      const chatId = match[1];
      const threadId = match[2];
      return {
        ...candidate,
        delivery: {
          chatId: Number(chatId),
          chatType: Number(chatId) < 0 ? "supergroup" : "private",
          ...(threadId === undefined ? {} : { threadId: Number(threadId) }),
        },
      };
    }
    if (candidate.surfaceIdentity.startsWith("discord:")) return { ...candidate, delivery: { chatId: candidate.chatKey, chatType: "private" } };
    return null;
  } catch {
    return null;
  }
}

export function listRunContinuations(db: BridgeDb, surfaceIdentity?: string): RunContinuation[] {
  const rows = db.raw.prepare("SELECT value FROM settings WHERE key LIKE ? ORDER BY key ASC")
    .all(`${RUN_CONTINUATION_PREFIX}%`) as Array<{ value: string }>;
  return rows
    .map((row) => parseRunContinuation(row.value))
    .filter((item): item is RunContinuation => !!item)
    .filter((item) => surfaceIdentity === undefined || item.surfaceIdentity === surfaceIdentity);
}

