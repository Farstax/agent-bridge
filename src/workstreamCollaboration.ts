import Database from "better-sqlite3";
import { realpathSync, statSync } from "node:fs";
import { MAX_QUEUE_DEPTH, WORKSTREAM_COLLABORATION_PREFIX, BridgeDb, type EventReceipt, type ExecutionLaneHandle } from "./db.js";
import { OutwardAcpSessionRepository, type OutwardAcpSessionRecord } from "./repositories/outwardAcpSessionRepository.js";
import { OUTWARD_ACP_SURFACE } from "./acpServer/recovery.js";
import { EventReceiptRepository } from "./repositories/eventReceiptRepository.js";
import { sanitizeProviderFailureText } from "./providers/providerFailureDetail.js";

export interface CollaborationRunAuthority {
  runId: string;
  provider: string;
  lane: ExecutionLaneHandle;
  sessionId: string;
}

interface Endpoint {
  surfaceIdentity: string;
  chatKey: string;
  sessionId: string;
}

interface TaskPayload {
  version: 1;
  originRunId: string;
  operationId: string;
  source: Endpoint;
  destination: Endpoint;
  workspace: string;
  prompt: string;
}

const endpoint = (session: OutwardAcpSessionRecord): Endpoint => ({
  surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId, sessionId: session.sessionId,
});

function canonicalWorkspace(cwd: string): boolean {
  try { return realpathSync(cwd) === cwd && statSync(cwd).isDirectory(); }
  catch { return false; }
}

/** Derive the outward client's workspace from the active Run, never from a
 * caller-supplied cwd or actor ID. Native surfaces need explicit grants. */
function activeSource(db: BridgeDb, authority: CollaborationRunAuthority): OutwardAcpSessionRecord {
  if (authority.lane.surface !== OUTWARD_ACP_SURFACE ||
      !db.hasActiveRunFence(authority.runId, authority.provider, authority.lane) ||
      db.getSetting("outward-stop-fence:" + authority.lane.chatKey) ||
      db.getSetting("outward-cancel:" + authority.runId)) {
    throw new Error("collaboration requires an active authorised outward Run");
  }
  const source = new OutwardAcpSessionRepository(db.raw).get(authority.sessionId);
  if (!source || source.archivedAt || source.conversationId !== authority.lane.chatKey ||
      !canonicalWorkspace(source.cwd)) throw new Error("collaboration source Workstream authority lost");
  return source;
}

export function discoverWorkstreams(db: BridgeDb, authority: CollaborationRunAuthority): Array<{ sessionId: string; title: string | null }> {
  return db.runInTransaction(() => {
    const source = activeSource(db, authority);
    return new OutwardAcpSessionRepository(db.raw).list(source.cwd)
      .filter(session => session.sessionId !== source.sessionId)
      .map(session => ({ sessionId: session.sessionId, title: session.title ?? null }));
  });
}

/** Accept once in the same transaction as the durable queue row. A retry
 * cannot become a second task after ordinary ACP receipt expiry. */
export function delegateWorkstream(db: BridgeDb, authority: CollaborationRunAuthority, input: {
  operationId: string; targetSessionId: string; prompt: string;
}): EventReceipt {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(input.operationId)) throw new Error("invalid collaboration operation ID");
  if (!input.prompt.trim() || Buffer.byteLength(input.prompt, "utf8") > 16 * 1024) throw new Error("invalid collaboration task text");
  return db.runInTransaction(() => {
    const source = activeSource(db, authority);
    const target = new OutwardAcpSessionRepository(db.raw).get(input.targetSessionId);
    if (!target || target.archivedAt || target.cwd !== source.cwd || target.sessionId === source.sessionId) {
      throw new Error("collaboration destination is not an authorised active Workstream");
    }
    const payload: TaskPayload = {
      version: 1, originRunId: authority.runId, operationId: input.operationId,
      source: endpoint(source), destination: endpoint(target), workspace: source.cwd, prompt: input.prompt,
    };
    const idempotencyKey = WORKSTREAM_COLLABORATION_PREFIX + JSON.stringify([source.conversationId, input.operationId]);
    const prior = db.getEventReceiptByIdempotencyKey(idempotencyKey);
    if (prior) {
      const accepted = JSON.parse(prior.payload_json) as TaskPayload;
      if (prior.source !== "workstream-collaboration" || prior.authority_scope !== source.cwd ||
          JSON.stringify({ ...accepted, originRunId: authority.runId }) !== JSON.stringify(payload)) {
        throw new Error("collaboration operation ID already names different work");
      }
      return prior;
    }
    if (db.pendingMsgCount(OUTWARD_ACP_SURFACE, target.conversationId) >= MAX_QUEUE_DEPTH) {
      throw new Error("destination Workstream queue is full");
    }
    const now = new Date().toISOString();
    const { receipt, created } = db.admitEventReceipt({
      event_id: input.operationId, source: "workstream-collaboration", event_kind: "task",
      idempotency_key: idempotencyKey, received_at: now, occurred_at: now,
      payload_json: JSON.stringify(payload), authority_scope: source.cwd,
    });
    if (!created || !db.claimEventReceiptDispatch(receipt.id)) throw new Error("collaboration receipt admission lost");
    db.enqueueMsg(OUTWARD_ACP_SURFACE, target.conversationId, {
      prompt: input.prompt, chatId: target.sessionId, chatType: "acp",
      scheduledOccurrenceKey: WORKSTREAM_COLLABORATION_PREFIX + receipt.id,
    });
    return db.getEventReceipt(receipt.id)!;
  });
}

/** Archiving the source prevents new requests, not already accepted work. */
export function authorisedOutwardCollaboration(
  db: BridgeDb, key: string, session: OutwardAcpSessionRecord, prompt?: string,
): boolean {
  try {
    const receipt = db.getWorkstreamCollaborationReceipt(key);
    if (!receipt || !["dispatching", "run_created"].includes(receipt.status)) return false;
    const payload = JSON.parse(receipt.payload_json) as TaskPayload;
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const source = sessions.get(payload.source.sessionId);
    const target = sessions.get(payload.destination.sessionId);
    const origin = db.getRun(payload.originRunId);
    return Boolean(payload.version === 1 && receipt.event_kind === "task" && source && target && origin &&
      receipt.authority_scope === payload.workspace && source.cwd === payload.workspace &&
      target.cwd === payload.workspace && canonicalWorkspace(payload.workspace) && !target.archivedAt &&
      payload.source.surfaceIdentity === OUTWARD_ACP_SURFACE &&
      source.conversationId === payload.source.chatKey &&
      origin.surface_identity === OUTWARD_ACP_SURFACE && origin.chat_id === source.conversationId &&
      payload.destination.surfaceIdentity === OUTWARD_ACP_SURFACE &&
      target.conversationId === payload.destination.chatKey &&
      target.sessionId === session.sessionId && target.conversationId === session.conversationId && target.cwd === session.cwd &&
      (prompt === undefined || payload.prompt === prompt));
  } catch { return false; }
}

/** Passive reports are a read-only projection of immutable terminal receipts.
 * The stable task receipt ID is also the report ID; reload cannot publish a
 * second logical message and reporting never admits another Run. */
export function listCollaborationReports(db: BridgeDb, session: OutwardAcpSessionRecord): Array<{
  id: string; role: "assistant"; text: string; createdAt: string; state: "complete";
}> {
  return new EventReceiptRepository(db.raw)
    .listCollaborationReports(session.cwd, session.sessionId, session.conversationId)
    .map(receipt => {
      const payload = JSON.parse(receipt.payload_json) as TaskPayload;
      const linked = receipt.result_reference ? db.getRun(receipt.result_reference) : null;
      const run = linked && linked.surface_identity === payload.destination.surfaceIdentity &&
        linked.chat_id === payload.destination.chatKey ? linked : null;
      const uncertain = receipt.status === "ambiguous" || (receipt.status === "failed" &&
        /interrupted|uncertain|ambiguous|fenced/i.test(receipt.error_class ?? ""));
      const disposition = uncertain ? "uncertain execution outcome"
        : receipt.status !== "completed" ? receipt.status
        : run?.outcome_status === "complete" || run?.outcome_status === "blocked"
          ? "provider claims " + run.outcome_status
          : "exchange completed; objective unverified";
      const reason = receipt.error_class ? sanitizeProviderFailureText(receipt.error_class) : "";
      const evidence = receipt.status === "completed" && run
        ? [run.outcome_detail, run.final_text_preview].filter(Boolean).join("\n") : reason;
      return {
        id: "collaboration-report:" + receipt.id,
        role: "assistant",
        text: [
          `[Workstream report] Task ${payload.operationId} from ${payload.destination.sessionId}: ${disposition}.`,
          run ? `Settled Run: ${run.run_id}.` : "No settled Run reference available.",
          ...(evidence ? [`Provider/Run evidence (not independently verified):\n${evidence}`] : []),
        ].join("\n"),
        createdAt: run?.ended_at ?? receipt.received_at,
        state: "complete",
      };
    });
}

/** Agent-facing commands use the same runtime-issued identity and lane
 * credentials as the existing context/outcome helpers. No identity or
 * filesystem scope is accepted as a command argument. */
export function requestWorkstreamCollaboration(args: string[], env: Record<string, string | undefined> = process.env): string {
  const required = (key: string): string => {
    const value = env[key]?.trim();
    if (!value) throw new Error(key + " is required");
    return value;
  };
  const authority: CollaborationRunAuthority = {
    runId: required("AGENT_BRIDGE_RUN_ID"),
    provider: required("AGENT_BRIDGE_PROVIDER"),
    sessionId: required("AGENT_BRIDGE_OUTWARD_SESSION_ID"),
    lane: {
      surface: required("AGENT_BRIDGE_SURFACE_IDENTITY"),
      chatKey: required("AGENT_BRIDGE_CHAT_KEY"),
      serviceId: required("AGENT_BRIDGE_LOCK_SERVICE_ID"),
      runId: required("AGENT_BRIDGE_LOCK_RUN_ID"),
      acquisitionId: required("AGENT_BRIDGE_LOCK_ACQUISITION_ID"),
    },
  };
  const raw = new Database(required("AGENT_BRIDGE_CONTEXT_DB"), { fileMustExist: true });
  raw.pragma("foreign_keys = ON");
  const db = new BridgeDb(raw, { serviceId: "workstream-collaboration-helper", runId: authority.runId, leaseMs: 90_000 });
  try {
    const [command, operationId, targetSessionId, prompt] = args;
    if (command === "list" && args.length === 1) return JSON.stringify(discoverWorkstreams(db, authority));
    if (command === "reports" && args.length === 1) {
      return JSON.stringify(db.runInTransaction(() => listCollaborationReports(db, activeSource(db, authority))));
    }
    if (command === "delegate" && args.length === 4) {
      const receipt = delegateWorkstream(db, authority, { operationId, targetSessionId, prompt });
      return JSON.stringify({ operationId: receipt.event_id, receiptId: receipt.id, receiptStatus: receipt.status, runId: receipt.run_id });
    }
    throw new Error("expected list, reports or delegate OPERATION_ID SESSION_ID TASK_TEXT");
  } finally { db.close(); }
}
