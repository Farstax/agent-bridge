import Database from "better-sqlite3";
import { realpathSync, statSync } from "node:fs";
import { MAX_QUEUE_DEPTH, WORKSTREAM_COLLABORATION_PREFIX, BridgeDb, type EventReceipt, type ExecutionLaneHandle } from "./db.js";
import { OutwardAcpSessionRepository, type OutwardAcpSessionRecord } from "./repositories/outwardAcpSessionRepository.js";
import { OUTWARD_ACP_SURFACE } from "./acpServer/recovery.js";
import { EventReceiptRepository } from "./repositories/eventReceiptRepository.js";
import { sanitizeProviderFailureText } from "./providers/providerFailureDetail.js";
import { configuredOutwardProviderChain, interactiveChainKinds } from "./providers/selection.js";
import { getStoredCliPreference } from "./interactiveBot.js";
import type { BotKind } from "./types.js";
import type { ConversationIdentity } from "./conversationIdentity.js";
import { BridgeOutwardAcpPromptExecutor } from "./acpServer/execution.js";
import { createOutwardWorkstream, updateOutwardWorkstream, titleParam, MANAGED_WORKSTREAM_LIMIT } from "./acpServer/workstreamLifecycle.js";
import { clearWorkstreamTaskSessions } from "./providers/sessionRuntime.js";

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

export interface TaskExecutionSelection {
  provider?: BotKind;
  model?: string;
  effort?: string;
  context?: "existing" | "fresh";
}

function checkedExecution(value: TaskExecutionSelection): TaskExecutionSelection {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["provider", "model", "effort", "context"].includes(key))) throw new Error("invalid task execution selection");
  if (value.provider !== undefined && (value.provider === ("custom-acp" as string) || !interactiveChainKinds().includes(value.provider))) throw new Error("unsupported task provider");
  for (const entry of [value.model, value.effort]) {
    if (entry !== undefined && (typeof entry !== "string" || !entry.trim() || entry !== entry.trim() || entry.length > 256)) throw new Error("invalid task model or effort");
  }
  if (value.context !== undefined && value.context !== "existing" && value.context !== "fresh") throw new Error("invalid task context");
  return { ...(value.provider ? { provider: value.provider } : {}), ...(value.model ? { model: value.model } : {}), ...(value.effort ? { effort: value.effort } : {}), ...(value.context ? { context: value.context } : {}) };
}

interface TaskPayload {
  version: 1;
  originRunId: string;
  operationId: string;
  source: Endpoint;
  destination: Endpoint;
  workspace: string;
  prompt: string;
  taskId?: number;
  questionId?: number;
  execution?: TaskExecutionSelection;
  /** Provider selected at admission for model/effort-only overrides; actual asking provider on a question. */
  effectiveProvider?: BotKind;
}

type OperationKind = "task" | "question" | "reply";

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

function operationPayload(authority: CollaborationRunAuthority, source: OutwardAcpSessionRecord,
  target: OutwardAcpSessionRecord, operationId: string, prompt: string): TaskPayload {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) throw new Error("invalid collaboration operation ID");
  if (!prompt.trim() || Buffer.byteLength(prompt, "utf8") > 16 * 1024) throw new Error("invalid collaboration text");
  return { version: 1, originRunId: authority.runId, operationId,
    source: endpoint(source), destination: endpoint(target), workspace: source.cwd, prompt };
}

function authorisedTarget(db: BridgeDb, source: OutwardAcpSessionRecord, targetSessionId: string): OutwardAcpSessionRecord {
  const target = new OutwardAcpSessionRepository(db.raw).get(targetSessionId);
  if (!target || target.archivedAt || target.cwd !== source.cwd || target.sessionId === source.sessionId) {
    throw new Error("collaboration destination is not an authorised active Workstream");
  }
  return target;
}

/** One durable admission for every operation; a reply closes its question only
 * in the same transaction that admits the independent queue row. */
function acceptOperation(db: BridgeDb, kind: OperationKind, payload: TaskPayload, question?: EventReceipt): EventReceipt {
  const idempotencyKey = WORKSTREAM_COLLABORATION_PREFIX + JSON.stringify([payload.source.chatKey, payload.operationId]);
  const prior = db.getEventReceiptByIdempotencyKey(idempotencyKey);
  if (prior) {
    const accepted = JSON.parse(prior.payload_json) as TaskPayload;
    if (prior.source !== "workstream-collaboration" || prior.event_kind !== kind || prior.authority_scope !== payload.workspace ||
        JSON.stringify({ ...accepted, originRunId: payload.originRunId, effectiveProvider: undefined }) !== JSON.stringify({ ...payload, effectiveProvider: undefined }) ||
        (question && (question.status !== "completed" || question.result_reference !== String(prior.id)))) {
      throw new Error("collaboration operation ID already names different work");
    }
    return prior;
  }
  if (question && question.status !== "dispatching") throw new Error("question already answered or unavailable");
  if (kind !== "question") {
    if (db.getSetting("outward-stop-fence:" + payload.destination.chatKey)) throw new Error("destination Workstream is stopping");
    if (db.pendingMsgCount(payload.destination.surfaceIdentity, payload.destination.chatKey) >= MAX_QUEUE_DEPTH) {
      throw new Error("destination Workstream queue is full");
    }
  }
  const now = new Date().toISOString();
  const { receipt, created } = db.admitEventReceipt({
    event_id: payload.operationId, source: "workstream-collaboration", event_kind: kind,
    idempotency_key: idempotencyKey, received_at: now, occurred_at: now,
    payload_json: JSON.stringify(payload), authority_scope: payload.workspace,
  });
  if (!created || !db.claimEventReceiptDispatch(receipt.id)) throw new Error("collaboration receipt admission lost");
  if (kind !== "question") {
    db.enqueueMsg(payload.destination.surfaceIdentity, payload.destination.chatKey, {
      prompt: payload.prompt, chatId: payload.destination.sessionId, chatType: "acp",
      scheduledOccurrenceKey: WORKSTREAM_COLLABORATION_PREFIX + receipt.id,
    });
  }
  if (question) {
    db.finishEventReceipt(question.id, { status: "completed", result_reference: String(receipt.id), preservePayload: true });
    if (db.getEventReceipt(question.id)?.result_reference !== String(receipt.id)) throw new Error("question answer authority lost");
  }
  return db.getEventReceipt(receipt.id)!;
}

function taskReceipt(db: BridgeDb, taskId: number | undefined, workspace: string): { receipt: EventReceipt; payload: TaskPayload } {
  const receipt = taskId === undefined ? null : db.getWorkstreamCollaborationReceipt(WORKSTREAM_COLLABORATION_PREFIX + taskId);
  if (!receipt || receipt.event_kind !== "task" || receipt.authority_scope !== workspace ||
      !["run_created", "completed"].includes(receipt.status)) throw new Error("collaboration task unavailable");
  return { receipt, payload: JSON.parse(receipt.payload_json) as TaskPayload };
}

function sameEndpoint(a: Endpoint, b: Endpoint): boolean {
  return a.surfaceIdentity === b.surfaceIdentity && a.chatKey === b.chatKey && a.sessionId === b.sessionId;
}

/** Accept once in the same transaction as the durable queue row. */
export function delegateWorkstream(db: BridgeDb, authority: CollaborationRunAuthority, input: {
  operationId: string; targetSessionId: string; prompt: string; execution?: TaskExecutionSelection;
}, env: NodeJS.ProcessEnv = process.env): EventReceipt {
  return db.runInTransaction(() => {
    const source = activeSource(db, authority);
    const target = authorisedTarget(db, source, input.targetSessionId);
    const execution = input.execution ? checkedExecution(input.execution) : undefined;
    const chain = configuredOutwardProviderChain(env);
    if (execution?.provider && !chain.includes(execution.provider)) throw new Error("task provider is not configured for this workspace");
    const selected = getStoredCliPreference(db, endpoint(target));
    const effectiveProvider = !execution?.provider && (execution?.model || execution?.effort)
      ? chain.find(provider => provider === selected) ?? chain[0] : undefined;
    return acceptOperation(db, "task", { ...operationPayload(authority, source, target, input.operationId, input.prompt),
      ...(execution && Object.keys(execution).length ? { execution } : {}),
      ...(effectiveProvider ? { effectiveProvider } : {}) });
  });
}

export function askWorkstream(db: BridgeDb, authority: CollaborationRunAuthority, operationId: string, prompt: string): EventReceipt {
  return db.runInTransaction(() => {
    const source = activeSource(db, authority);
    const active = db.getActiveWorkstreamCollaborationForRun(authority.runId);
    if (!active || !["task", "reply"].includes(active.event_kind)) throw new Error("questions require an active delegated task");
    const current = JSON.parse(active.payload_json) as TaskPayload;
    const task = taskReceipt(db, active.event_kind === "task" ? active.id : current.taskId, source.cwd);
    const target = authorisedTarget(db, source, task.payload.source.sessionId);
    if (!sameEndpoint(task.payload.destination, endpoint(source)) || !sameEndpoint(task.payload.source, endpoint(target))) {
      throw new Error("question task authority lost");
    }
    return acceptOperation(db, "question", { ...operationPayload(authority, source, target, operationId, prompt), taskId: task.receipt.id, effectiveProvider: authority.provider as BotKind });
  });
}

export function replyWorkstream(db: BridgeDb, authority: CollaborationRunAuthority, operationId: string, questionId: string, answer: string): EventReceipt {
  return db.runInTransaction(() => {
    const source = activeSource(db, authority);
    const question = db.getWorkstreamCollaborationReceipt(WORKSTREAM_COLLABORATION_PREFIX + questionId);
    if (!question || question.event_kind !== "question" || question.authority_scope !== source.cwd) throw new Error("question unavailable");
    const asked = JSON.parse(question.payload_json) as TaskPayload;
    const task = taskReceipt(db, asked.taskId, source.cwd);
    const target = authorisedTarget(db, source, asked.source.sessionId);
    const askingRun = db.getRun(asked.originRunId);
    if (!sameEndpoint(asked.destination, endpoint(source)) || !sameEndpoint(asked.source, endpoint(target)) ||
        !sameEndpoint(task.payload.source, asked.destination) || !sameEndpoint(task.payload.destination, asked.source) ||
        !askingRun || askingRun.surface_identity !== asked.source.surfaceIdentity || askingRun.chat_id !== asked.source.chatKey ||
        !["running", "done"].includes(askingRun.status)) throw new Error("question reply authority lost");
    if (!answer.trim() || Buffer.byteLength(answer, "utf8") > 16 * 1024) throw new Error("invalid collaboration reply");
    const prompt = [
      `[Workstream reply to task ${task.payload.operationId}, question ${asked.operationId}]`,
      "Original delegated objective:", task.payload.prompt, "Question:", asked.prompt, "Reply:", answer,
    ].join("\n");
    // The individual fields were bounded when admitted; allow their combined
    // prompt without increasing the ordinary single-field input limit.
    return acceptOperation(db, "reply", {
      ...operationPayload(authority, source, target, operationId, answer), prompt, taskId: task.receipt.id, questionId: question.id,
    }, question);
  });
}

/** Read selection from the original task receipt, including explicit replies. */
export function collaborationTaskExecution(db: BridgeDb, key: string): (TaskExecutionSelection & { sessionChatKey?: string; resumeProvider?: BotKind }) | undefined {
  const receipt = db.getWorkstreamCollaborationReceipt(key);
  if (!receipt) throw new Error("collaboration receipt unavailable");
  const payload = JSON.parse(receipt.payload_json) as TaskPayload;
  const root = receipt.event_kind === "reply" ? taskReceipt(db, payload.taskId, payload.workspace) : { receipt, payload };
  const question = receipt.event_kind === "reply" ? db.getWorkstreamCollaborationReceipt(WORKSTREAM_COLLABORATION_PREFIX + payload.questionId) : null;
  const asked = question ? JSON.parse(question.payload_json) as TaskPayload : null;
  const resumeProvider = asked ? asked.effectiveProvider ?? db.getRun(asked.originRunId)?.bot as BotKind | undefined : undefined;
  if (!root.payload.execution) return resumeProvider ? { resumeProvider } : undefined;
  const selection = checkedExecution(root.payload.execution);
  // Explicit configuration must not modify an ordinary provider session. Existing
  // mode may seed retained history; fresh mode never seeds that history.
  const isolated = selection.context === "fresh" || selection.provider || selection.model || selection.effort;
  return { ...selection, ...(resumeProvider ? { resumeProvider } : {}), ...(root.payload.effectiveProvider ? { provider: root.payload.effectiveProvider } : {}), ...(isolated ? { sessionChatKey: "workstream-task:" + JSON.stringify([root.payload.destination.chatKey, root.receipt.id]) } : {}) };
}

/** Resolve an active task before its receipt moves to the successor Run. */
export function collaborationBindingIdentity(db: BridgeDb, identity: ConversationIdentity, runId: string): ConversationIdentity {
  const receipt = db.getActiveWorkstreamCollaborationForRun(runId);
  if (!receipt) return identity;
  const scope = collaborationTaskExecution(db, WORKSTREAM_COLLABORATION_PREFIX + receipt.id)?.sessionChatKey;
  return scope ? { ...identity, chatKey: scope } : identity;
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
    if (receipt.event_kind === "reply") {
      const question = db.getWorkstreamCollaborationReceipt(WORKSTREAM_COLLABORATION_PREFIX + payload.questionId);
      if (!question || question.event_kind !== "question" || question.status !== "completed" ||
          question.result_reference !== String(receipt.id) || question.authority_scope !== payload.workspace) return false;
      const asked = JSON.parse(question.payload_json) as TaskPayload;
      const task = taskReceipt(db, payload.taskId, payload.workspace);
      if (asked.taskId !== task.receipt.id || !sameEndpoint(asked.source, payload.destination) ||
          !sameEndpoint(asked.destination, payload.source) || !sameEndpoint(task.payload.source, payload.source) ||
          !sameEndpoint(task.payload.destination, payload.destination)) return false;
    }
    return Boolean(payload.version === 1 && ["task", "reply"].includes(receipt.event_kind) && source && target && origin &&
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
export function listCollaborationMessages(db: BridgeDb, session: OutwardAcpSessionRecord): Array<{
  id: string; role: "assistant"; text: string; createdAt: string; state: "complete";
}> {
  return new EventReceiptRepository(db.raw)
    .listCollaborationMessages(session.cwd, session.sessionId, session.conversationId)
    .map(receipt => {
      const payload = JSON.parse(receipt.payload_json) as TaskPayload;
      if (receipt.event_kind === "question") {
        return {
          id: "collaboration-question:" + receipt.id,
          role: "assistant",
          text: `[Workstream question ${receipt.id} (${receipt.status === "completed" ? "answered" : "open"})] From ${payload.source.sessionId}, task ${payload.taskId}:\n${payload.prompt}`,
          createdAt: receipt.received_at,
          state: "complete",
        };
      }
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
          ...(payload.taskId ? [`Original task: ${payload.taskId}; question: ${payload.questionId}.`] : []),
          run ? `Settled Run: ${run.run_id}.` : "No settled Run reference available.",
          ...(evidence ? [`Provider/Run evidence (not independently verified):\n${evidence}`] : []),
        ].join("\n"),
        createdAt: run?.ended_at ?? receipt.received_at,
        state: "complete",
      };
    });
}

/** Agent management reuses ordinary session creation and the same fenced
 * Workstream controls as Desk; the receipt makes each command idempotent. */
function manageWorkstream(db: BridgeDb, authority: CollaborationRunAuthority, args: string[], env: NodeJS.ProcessEnv): string {
  return db.runInTransaction(() => {
    const source = activeSource(db, authority);
    const [command, operationId, targetOrTitle, titleOrProvider, providerArg] = args;
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) throw new Error("invalid collaboration operation ID");
    const creating = command === "create";
    const archiving = command === "archive";
    const title = archiving ? undefined : titleParam({ title: creating ? targetOrTitle : titleOrProvider });
    const provider = creating ? titleOrProvider : providerArg;
    const chain = configuredOutwardProviderChain(env);
    if (provider && !chain.includes(provider as BotKind)) throw new Error("provider is not configured for this workspace");
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const payload = { version: 1, source: endpoint(source), workspace: source.cwd, command, operationId,
      ...(creating ? {} : { targetSessionId: targetOrTitle }), title, provider };
    const idempotencyKey = WORKSTREAM_COLLABORATION_PREFIX + JSON.stringify([source.conversationId, operationId]);
    const prior = db.getEventReceiptByIdempotencyKey(idempotencyKey);
    if (prior) {
      if (prior.source !== "workstream-collaboration" || prior.event_kind !== command || prior.status !== "completed" ||
          prior.payload_json !== JSON.stringify(payload) || !prior.result_reference) throw new Error("collaboration operation ID already names different work");
      return JSON.stringify({ sessionId: prior.result_reference });
    }
    const control = new BridgeOutwardAcpPromptExecutor({ db, providerChain: chain, lookupSession: id => sessions.get(id),
      createEngine: () => { throw new Error("management cannot execute a provider"); } });
    const session = creating
      ? sessions.get(createOutwardWorkstream(sessions, source.cwd, MANAGED_WORKSTREAM_LIMIT))!
      : authorisedTarget(db, source, targetOrTitle);
    if (provider) control.selectProvider(session, provider);
    updateOutwardWorkstream(sessions, control, session, { title, ...(archiving ? { archived: true } : {}) });
    if (archiving) clearWorkstreamTaskSessions(db, endpoint(session));
    const now = new Date().toISOString();
    const { receipt, created } = db.admitEventReceipt({ event_id: operationId, source: "workstream-collaboration",
      event_kind: command, idempotency_key: idempotencyKey, received_at: now, occurred_at: now,
      payload_json: JSON.stringify(payload), authority_scope: source.cwd });
    if (!created || !db.claimEventReceiptDispatch(receipt.id)) throw new Error("management receipt authority lost");
    db.finishEventReceipt(receipt.id, { status: "completed", result_reference: session.sessionId, preservePayload: true });
    return JSON.stringify({ sessionId: session.sessionId });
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
    if (command === "inbox" && args.length === 1) {
      return JSON.stringify(db.runInTransaction(() => listCollaborationMessages(db, activeSource(db, authority))));
    }
    if ((command === "create" && (args.length === 3 || args.length === 4)) ||
        (command === "configure" && (args.length === 4 || args.length === 5)) ||
        (command === "archive" && args.length === 3)) return manageWorkstream(db, authority, args, env);
    const receipt = command === "delegate" && (args.length === 4 || args.length === 5)
      ? delegateWorkstream(db, authority, { operationId, targetSessionId, prompt, ...(args.length === 5 ? { execution: JSON.parse(args[4]) } : {}) }, env)
      : command === "ask" && args.length === 3
        ? askWorkstream(db, authority, operationId, targetSessionId)
        : command === "reply" && args.length === 4
          ? replyWorkstream(db, authority, operationId, targetSessionId, prompt) : null;
    if (!receipt) throw new Error("expected list, inbox, create OPERATION_ID TITLE [PROVIDER], configure OPERATION_ID SESSION_ID TITLE [PROVIDER], archive OPERATION_ID SESSION_ID, delegate OPERATION_ID SESSION_ID TASK_TEXT [EXECUTION_JSON], ask OPERATION_ID QUESTION, or reply OPERATION_ID QUESTION_ID ANSWER");
    return JSON.stringify({ operationId: receipt.event_id, receiptId: receipt.id, receiptStatus: receipt.status, runId: receipt.run_id });
  } finally { db.close(); }
}
