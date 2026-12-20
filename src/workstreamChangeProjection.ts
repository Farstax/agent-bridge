import type { BridgeDb } from "./db.js";
import { OUTWARD_ACP_SURFACE } from "./acpServer/recovery.js";
import { queuedHistoryRevisions } from "./repositories/workstreamHistoryRevision.js";
import { OutwardAcpSessionRepository, type OutwardAcpSessionRecord } from "./repositories/outwardAcpSessionRepository.js";
import { WorkstreamChangeLog, type WorkstreamEvent } from "./repositories/workstreamChangeLog.js";
import { listRunContinuations, type RunContinuation } from "./repositories/runContinuationRecord.js";

export type WorkstreamState = WorkstreamEvent["data"]["state"];

export function workstreamRunState(db: BridgeDb, session: OutwardAcpSessionRecord, continuations: readonly RunContinuation[]) {
  const latest = db.getLatestRunForConversation({ surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId });
  const allWaits = [...continuations].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  const lastWait = allWaits.at(-1);
  const wait = allWaits.find((item) => item.state === "pending" || item.state === "claimed");
  const run = wait && latest?.status !== "running" ? db.getRun(wait.originRunId) : latest;
  let state: WorkstreamState = "idle";
  if (latest?.status === "running") state = "running";
  else if (wait) state = "waiting";
  else if (lastWait?.state === "cancelled" && latest?.run_id === lastWait.originRunId) state = "cancelled";
  else if (lastWait?.state === "expired" && (latest?.run_id === lastWait.originRunId || latest?.run_id === lastWait.successorRunId)) state = "expired";
  else if (lastWait?.state === "failed" && (latest?.run_id === lastWait.originRunId || latest?.run_id === lastWait.successorRunId)) state = "failed";
  else if (run?.status === "failed") state = "failed";
  else if (run?.status === "cancelled") state = "cancelled";
  else if (run?.outcome_status === "blocked") state = "attention";
  return { state, run: run as typeof latest };
}

export function outwardEventSession(db: BridgeDb, surface: string | undefined | null, conversationId: string) {
  if (surface !== OUTWARD_ACP_SURFACE || !db.raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'outward_acp_sessions'").get()) return null;
  const session = db.raw.prepare("SELECT session_id FROM outward_acp_sessions WHERE conversation_id = ?")
    .pluck().get(conversationId) as string | undefined;
  return session ? new OutwardAcpSessionRepository(db.raw).get(session) : null;
}

function currentWorkstreamState(db: BridgeDb, session: OutwardAcpSessionRecord) {
  return workstreamRunState(db, session, listRunContinuations(db, OUTWARD_ACP_SURFACE)
    .filter((item) => item.chatKey === session.conversationId && (item.outward?.sessionId ?? item.outwardSessionId) === session.sessionId));
}

export function workstreamEventFacts(db: BridgeDb, session: OutwardAcpSessionRecord, runId?: string) {
  return {
    workstreamId: session.sessionId, ...(runId === undefined ? {} : { runId }),
    state: currentWorkstreamState(db, session).state, historyRevision: queuedHistoryRevisions(db, [session])[0],
  };
}

/** An outer Run transaction owns the before/after projection of nested wake
 * mutations. Delegated wake writers use the same projection when standalone. */
const observing = new WeakMap<BridgeDb, Set<string>>();

export function recordWorkstreamStateChange<T>(
  db: BridgeDb, session: OutwardAcpSessionRecord | null, operation: () => T,
): T {
  if (!session) return operation();
  const active = observing.get(db) ?? new Set<string>();
  const id = session.sessionId;
  if (active.has(id)) return operation();
  observing.set(db, active);
  active.add(id);
  try {
    return db.runInTransaction(() => {
      const { state: from } = currentWorkstreamState(db, session);
      const result = operation();
      const { state: to, run } = currentWorkstreamState(db, session);
      if (to !== from) {
        new WorkstreamChangeLog(db.raw).append(session.cwd, {
          name: "workstream.state.changed", data: {
            workstreamId: id, ...(run ? { runId: run.run_id } : {}), state: to, from, to,
            queued: db.pendingMsgQueuedCount(OUTWARD_ACP_SURFACE, session.conversationId),
            historyRevision: queuedHistoryRevisions(db, [session])[0],
          },
        });
      }
      return result;
    });
  } finally {
    active.delete(id);
    if (!active.size) observing.delete(db);
  }
}
