import * as acp from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import { deleteConversationDirectory, ensureConversationDirectory } from "../conversationDirectory.js";
import type { OutwardAcpSessionRecord, NewOutwardAcpSession } from "../repositories/outwardAcpSessionRepository.js";
import type { ConversationIdentity } from "../conversationIdentity.js";
import type { RunContextOccupancy } from "../repositories/runRepository.js";
import { WorkstreamChangeLog, type AutoRotateReason } from "../repositories/workstreamChangeLog.js";
import type { BridgeDb } from "../db.js";
import type { BotKind } from "../types.js";
import { applyManualCliSwitchHandoff, getStoredCliPreference, setManagedCliPreference, type CliKind } from "../interactiveBot.js";
import { acceptedContinuationObjective, ordinaryWakeBindingAuthorised, hasPendingCapacityWait, listRunContinuations, outwardSelectionRevision, outwardSelectionRevisionKey } from "../runContinuation.js";
import { listScheduledRoutines, outwardRoutineOwnerKey } from "../scheduledRoutines.js";
import { prepareProviderHandoff } from "../providerFallback.js";
import { lookupProviderSession } from "../providers/sessionRuntime.js";
import { cancelCollaborationResumptions, collaborationBindingIdentity, retireCollaborationContext } from "../workstreamCollaboration.js";
import { OUTWARD_ACP_SURFACE } from "./recovery.js";

export const MANAGED_WORKSTREAM_LIMIT = 100;

export function createOutwardWorkstream(sessions: { create(session: NewOutwardAcpSession): unknown }, cwd: string, maxActive?: number, title?: string): string {
  const sessionId = randomUUID();
  const conversationId = `acp:${randomUUID()}`;
  const executionCwd = ensureConversationDirectory(cwd, { surfaceIdentity: "acp:outward", chatKey: conversationId });
  try { sessions.create({ sessionId, conversationId, cwd, executionCwd, maxActive, title }); }
  catch (error) { deleteConversationDirectory(cwd, { surfaceIdentity: "acp:outward", chatKey: conversationId }, executionCwd); throw error; }
  return sessionId;
}

/** The existing idle-lane fence owns Workstream mutations, not provider execution. */
export function withIdleOutwardWorkstreamLane<T>(db: BridgeDb, session: OutwardAcpSessionRecord, operation: () => T): T {
  if (hasPendingCapacityWait(db, OUTWARD_ACP_SURFACE, session.conversationId)) {
    throw new acp.RequestError(-32002, "outward ACP Workstream has a deferred task", { sessionId: session.sessionId });
  }
  const lane = db.acquireLock(OUTWARD_ACP_SURFACE, session.conversationId);
  if (!lane) {
    throw new acp.RequestError(-32002, "outward ACP session is busy", { sessionId: session.sessionId });
  }
  try {
    if (db.listRunningRuns(OUTWARD_ACP_SURFACE).some((run) => run.chat_id === session.conversationId)) {
      throw new acp.RequestError(-32002, "outward ACP session is busy", { sessionId: session.sessionId });
    }
    return db.runWithLockFence(lane, operation);
  } finally {
    db.unlock(lane);
  }
}

/** Return the number of pending wakes that can be carried across this binding
 * change, or null when rotation must not proceed. A Workstream-wide generation
 * must not turn an unrelated fallback wake into a deliberate provider switch. */
function rotationCarryCount(db: BridgeDb, session: OutwardAcpSessionRecord, provider: BotKind, bound: string | null): number | null {
  const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
  const wakes = listRunContinuations(db, OUTWARD_ACP_SURFACE).filter(wake =>
    wake.chatKey === identity.chatKey && (wake.state === "pending" || wake.state === "claimed"));
  if (wakes.some(wake => wake.capacityWait)) return null;
  const ordinary = wakes.filter(wake => collaborationBindingIdentity(db, identity, wake.originRunId).chatKey === identity.chatKey);
  const affected = ordinary.filter(wake => wake.provider === provider);
  if (affected.some(wake => wake.state === "claimed")) return null;
  if (!bound || !affected.length) return 0;
  const revision = outwardSelectionRevision(db, identity.chatKey);
  if (getStoredCliPreference(db, identity) !== provider || revision >= Number.MAX_SAFE_INTEGER ||
      ordinary.some(wake => wake.provider !== provider && wake.selectionRevision !== undefined && wake.selectionRevision >= revision)) return null;
  for (const wake of affected) {
    const origin = db.getRun(wake.originRunId);
    if (wake.state !== "pending" || wake.rolloutRecoveryOnly || wake.rolloutProvenance || wake.successorRunId ||
        db.getActiveWorkstreamCollaborationForRun(wake.originRunId) ||
        wake.outwardSessionId !== session.sessionId || wake.selectionRevision === undefined || wake.selectionRevision > revision ||
        !origin || origin.status !== "done" || origin.surface_identity !== identity.surfaceIdentity ||
        origin.chat_id !== identity.chatKey || origin.bot !== provider || !ordinaryWakeBindingAuthorised(db, wake, origin.session_id, bound) ||
        !acceptedContinuationObjective(db, wake)) return null;
  }
  return affected.length;
}

/** Refuse before containment and again under the mutation fence. */
export function assertOutwardSessionRotatable(db: BridgeDb, session: OutwardAcpSessionRecord, provider: BotKind): number {
  const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
  const count = rotationCarryCount(db, session, provider, lookupProviderSession(db, identity, provider));
  if (count === null) {
    throw new acp.RequestError(-32002, "Rotate cannot proceed while a continuation depends on this session. Let it finish before rotating.",
      { sessionId: session.sessionId, blocker: "pending_continuation" });
  }
  return count;
}

function advanceBindingGeneration(db: BridgeDb, chatKey: string): void {
  const revision = outwardSelectionRevision(db, chatKey);
  if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("outward selection revision exhausted");
  db.setSetting(outwardSelectionRevisionKey(chatKey), String(revision + 1));
}

export function rotateOutwardProviderSession(db: BridgeDb, session: OutwardAcpSessionRecord, provider: BotKind): number {
  const count = assertOutwardSessionRotatable(db, session, provider);
  const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
  prepareProviderHandoff(db, identity, provider, "manual_rotate");
  if (count) advanceBindingGeneration(db, identity.chatKey);
  return count;
}

export function autoRotationReason(
  context: RunContextOccupancy | null, provider: BotKind, now: number,
): AutoRotateReason | null {
  if (!context) return null;
  if (context.used >= 150_000) return "context_red";
  const cacheWindowMs = (provider === "antigravity" ? 30 : 60) * 60_000;
  return context.used >= 100_000 && now - context.observedAt > cacheWindowMs ? "context_amber_cold" : null;
}

/** Call only inside the lane-fenced Run admission transaction. */
export function autoRotateOutwardProviderSession(db: BridgeDb, session: OutwardAcpSessionRecord, provider: BotKind): void {
  const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
  let bound: string | null;
  try {
    bound = lookupProviderSession(db, identity, provider);
  } catch {
    // This optional lookup cannot decide whether an otherwise valid Run is admitted.
    return;
  }
  if (!bound) return;
  const count = rotationCarryCount(db, session, provider, bound);
  if (count === null) return;
  const context = db.latestRunContext(identity, provider, bound);
  const reason = autoRotationReason(context, provider, Date.now());
  if (!reason) return;
  prepareProviderHandoff(db, identity, provider, "auto_rotate");
  if (count) advanceBindingGeneration(db, identity.chatKey);
  new WorkstreamChangeLog(db.raw).recordRotation(session.cwd, session.sessionId, "auto", provider, context, reason, count);
}

/** Durable per-Workstream selection when still in chain, otherwise chain head. */
export function selectedOutwardWorkstreamProvider(db: BridgeDb, providerChain: readonly BotKind[], session: OutwardAcpSessionRecord): BotKind {
  const stored = getStoredCliPreference(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId });
  return stored === "opencode" || (stored && providerChain.includes(stored as BotKind)) ? stored as BotKind : providerChain[0];
}

/** Durable provider selection without invoking or projecting provider execution. */
export function selectOutwardWorkstreamProvider(db: BridgeDb, providerChain: readonly BotKind[], session: OutwardAcpSessionRecord, provider: string): void {
  const target = providerChain.find((candidate) => candidate === provider);
  if (!target) {
    throw acp.RequestError.invalidParams({ field: "provider" }, "provider is not configured for this workspace");
  }
  // Desk has already authorised a Connected provider. Runtime availability
  // remains an execution-time concern, never a second selection gate.
  withIdleOutwardWorkstreamLane(db, session, () => {
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
    const stored = getStoredCliPreference(db, identity);
    if (stored !== target) {
      // First-use selection is not a manual handoff from another provider.
      if (!stored && !db.getLatestRunForConversation(identity)) {
        setManagedCliPreference(db, identity, target as CliKind);
      } else {
        applyManualCliSwitchHandoff(db, identity, target as CliKind);
      }
      advanceBindingGeneration(db, session.conversationId);
    }
  });

}

export function updateOutwardWorkstream(
  sessions: { update(sessionId: string, change: { title?: string; archived?: boolean }): OutwardAcpSessionRecord | null },
  db: BridgeDb, session: OutwardAcpSessionRecord, change: { title?: string; archived?: boolean },
): OutwardAcpSessionRecord | null {
  const { title, archived } = change;
  const modify = () => {
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
    const running = db.getLatestRunForConversation(identity)?.status === "running";
    const waiting = !running && listRunContinuations(db, OUTWARD_ACP_SURFACE).some(item =>
      item.chatKey === session.conversationId && (item.outward?.sessionId === session.sessionId || item.outwardSessionId === session.sessionId)
      && (item.state === "pending" || item.state === "claimed"));
    if (waiting || (archived === true && (running || db.pendingMsgQueuedCount(OUTWARD_ACP_SURFACE, session.conversationId) > 0))) {
      throw new acp.RequestError(-32002, "Workstream has active or queued work; Stop it before archiving");
    }
    // The client may have just paused routines, but another authorised
    // action could have resumed one since that readback. Check under the
    // existing Workstream lane transaction before deleting its directory.
    if (archived === true && listScheduledRoutines(db, OUTWARD_ACP_SURFACE, session.conversationId, outwardRoutineOwnerKey(session.sessionId))
        .some(routine => String(routine.delivery?.chatId) === session.sessionId && routine.enabled)) {
      throw new acp.RequestError(-32002, "Pause Workstream routines before archiving");
    }
    if (archived === false && session.executionCwd && session.archivedAt) {
      const recreated = ensureConversationDirectory(session.cwd, identity);
      if (recreated !== session.executionCwd) throw new Error("conversation directory ownership changed");
    }
    const updated = sessions.update(session.sessionId, { title, archived });
    if (updated && archived === true) {
      cancelCollaborationResumptions(db, identity);
      retireCollaborationContext(db, identity);
    }
    return updated;
  };
  return archived !== undefined ? withIdleOutwardWorkstreamLane(db, session, modify) : modify();
}

/** Directory deletion cannot roll back with SQLite. Retire it only after
 * archive state and any management receipt commit, rechecking under the lane
 * fence so a concurrent restore cannot lose its directory. Retry is harmless. */
export function cleanupArchivedWorkstream(
  sessions: { get(sessionId: string): OutwardAcpSessionRecord | null },
  db: BridgeDb, sessionId: string,
): void {
  const session = sessions.get(sessionId);
  if (!session?.archivedAt || !session.executionCwd) return;
  const cleanup = () => {
    const current = sessions.get(sessionId);
    if (current?.archivedAt && current.executionCwd) {
      deleteConversationDirectory(current.cwd, { surfaceIdentity: "acp:outward", chatKey: current.conversationId }, current.executionCwd);
    }
  };
  withIdleOutwardWorkstreamLane(db, session, cleanup);
}

const WORKSTREAM_TITLE_MAX = 200;

export function titleParam(params: Record<string, unknown>): string | undefined {
  if (params.title === undefined) return undefined;
  const title = typeof params.title === "string" ? params.title.trim() : "";
  // Control characters are rejected rather than stripped so stored titles
  // always equal what the owner submitted.
  if (!title || title.length > WORKSTREAM_TITLE_MAX || /[\u0000-\u001f\u007f]/.test(title)) {
    throw acp.RequestError.invalidParams({ field: "title" }, `title must be 1-${WORKSTREAM_TITLE_MAX} printable characters`);
  }
  return title;
}
