import { parseReplyTarget, readReplyReference as readDeskReplyReference, type OutwardReplyReference as DeskReplyReference } from "../outwardReplyReferenceContract.js";
import { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES as MAX_TOTAL_FILE_BYTES } from "../outwardAttachmentMetadata.js";
const isDeskReplyTargetId = (value: unknown): value is string => parseReplyTarget(value) !== null;
import Busboy from "busboy";
import type { DeskSchedules, DeskScheduleAction, CollaborationPromptOrigin, ProviderContext, DeskChoiceContext, DeskAttachment, FallbackProvider } from "./types.js";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sameOrigin, sendJson } from "./deskHttp.js";
import { deskRequestEvidence } from "./localRequestEvidence.js";
import {
  attachmentResource,
  deskAcpConnectionId,
  deskAcpDiagnosticCode,
  dispatchGuard,
  deskAcpTerminalProviderQuota,
  recordDeskLatency,
  type DeskAcpClientProfile,
  type DeskAcpDiagnosticCode,
  type DeskAcpWorkspaceAttachment,
  type DeskAcpUpdate,
} from "./deskAcpClient.js";

const MAX_PROMPT_TEXT_BYTES = 128 * 1024;
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const FILE_EXTENSIONS = /\.(txt|md|markdown|json|csv|log|xml|yaml|yml|toml|js|jsx|ts|tsx|py|go|rs|java|c|h|cpp|sh|sql|html|css|png|jpe?g|pdf)$/i;

function reportDeskAcpFailure(workspaceId: string, stage: string, error?: unknown): { supportRef: string; diagnosticCode: DeskAcpDiagnosticCode } {
  const supportRef = `ref_${randomBytes(4).toString("hex")}`;
  const diagnosticCode = deskAcpDiagnosticCode(error);
  // Keep diagnostics actionable without retaining transport output, paths, credentials, or ACP content.
  console.error(JSON.stringify({ event: "desk_acp_unavailable", workspaceId, stage, diagnosticCode, supportRef }));
  return { supportRef, diagnosticCode };
}

type DeskProvider = FallbackProvider;
type WorkstreamStatus = "running" | "waiting" | "attention" | "failed" | "cancelled" | "expired" | "queued" | "idle";
interface BridgeStatus {
  context?: unknown;
  historyRevision?: string;
  state: string;
  queued?: number;
  selectedProvider: DeskProvider;
  hasProviderPreference?: boolean;
  nextProvider?: DeskProvider | null;
  providers: Array<{ id: DeskProvider; available: boolean }>;
  lastRun?: { runId?: string; outcome?: "complete" | "continue" | "blocked" | null; startedAt?: string; endedAt?: string | null; interrupted?: boolean } | null;
}
/** Hosting policy projects provider access; ACP still owns execution and selection. */
export interface DeskProviderAccess {
  /** Request the existing ACP list's optional provider projection, not a second probe. */
  includeProviderSnapshot?: boolean;
  snapshot(providers?: unknown): {
    providers: Array<{ id: string; label: string; available: boolean }>;
    access: { canStart: boolean; canManage: boolean; status: string };
  };
  initialProvider(status: { hasProviderPreference?: boolean; lastRun?: object | null; providers: readonly { id: string }[] }): string | undefined;
  refusal(provider: string | null | undefined): "provider_auth_required" | "provider_not_qualified" | null;
  knownProviders: readonly string[];
  label(provider: string): string;
}

interface BridgeWorkstream { sessionId: string; title?: string | null; archived?: boolean; createdAt: string; status?: BridgeStatus }
interface DeskArtifact { id: string; runId: string; turnIndex: number; name: string; mimeType: string; size: number; expiresAt: string; availability?: "expired" | "evicted" }

/** Optional host-owned route. The shared handler provides the established
 * owner and exact runtime authority, not host storage details. */
export type DeskExtraRoute = (context: {
  req: IncomingMessage;
  res: ServerResponse;
  suffix: string;
  ownerCurrent(): boolean;
  readJson(): Promise<Record<string, unknown>>;
  readAuthorizedArtifact(sessionId: string, artifactId: string): Promise<
    { ok: true; name: string; bytes: Buffer; runtimeCurrent(): boolean }
    | { ok: false; status: number; error: string }
  >;
}) => false | Promise<void>;

/** An optional host field may contribute one private resource to a prompt.
 * It is mutually exclusive with a reply reference and cannot replace user input. */
type DeskHostPromptResource = { type: "resource"; resource: { uri: string; mimeType: string; text: string } };
export interface DeskHostPromptPreparation {
  fieldName: string;
  accepts(value: string): boolean;
  prepare(sessionId: string, value: string, fileCount: number):
    { ok: true; resource: DeskHostPromptResource }
    | { ok: false; status: number; error: string };
}

/** A host-provided durable compatibility fence for the request.
 * A caller cannot omit it; authority must remain established before dispatch. */
export interface DeskPromptAdmissionFence {
  hasAdmission(sessionId: string, operationId: string): boolean;
  reserve(sessionId: string, operationId: string): boolean;
  finish(sessionId: string, operationId: string, status: "done" | "cancelled" | "failed" | "unknown"): void;
}

/** The host explicitly chooses its existing compatibility ledger or Core's atomic receipt owner.
 * Core mode has no local durable reserve/finish store. */
export type DeskPromptAdmission = { mode: "host"; fence: DeskPromptAdmissionFence } | { mode: "core" };

/** Live-only presentation events: never replayed on reconnect and never part of history. */
const TRANSIENT_EVENT_TYPES: ReadonlySet<string> = new Set(["provider_fallback", "commentary", "commentary_clear"]);
const MAX_COMMENTARY_CHARS = 280;

/** Defence in depth after Bridge's own eligibility/redaction: one short printable line or nothing. */
function boundedCommentary(value: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return null;
  const text = value.trim();
  return text.length > 0 && text.length <= MAX_COMMENTARY_CHARS ? text : null;
}

function projectedReplyFields(role: string, target: unknown, reply: unknown, canReply = true): { replyTarget?: DeskReplyReference; replyTo?: DeskReplyReference } {
  const replyTarget = canReply && role === "assistant" ? readDeskReplyReference(target) : undefined;
  const replyTo = role === "user" ? readDeskReplyReference(reply) : undefined;
  return { ...(replyTarget ? { replyTarget } : {}), ...(replyTo ? { replyTo } : {}) };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readProviderContext(value: unknown): ProviderContext | null {
  const { used, size, observedAt } = asObject(value);
  return typeof used === "number" && Number.isSafeInteger(used) && used >= 0
    && typeof size === "number" && Number.isSafeInteger(size) && size > 0
    && typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt > 0
    ? { used, size, observedAt } : null;
}

/** Project only the bounded metadata the Bridge owns, never bytes or unknown fields. */
function projectedArtifact(raw: unknown): DeskArtifact | null {
  const { id, runId, turnIndex, name, mimeType, size, expiresAt, availability } = asObject(raw);
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)
    || typeof runId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(runId)
    || typeof turnIndex !== "number" || !Number.isSafeInteger(turnIndex) || turnIndex < 0
    || typeof name !== "string" || name.length === 0 || name.length > 160 || name === "." || name === ".." || /[\\/\x00-\x1f\x7f]/.test(name)
    || typeof mimeType !== "string" || !/^(?:image\/(?:svg\+xml|png|jpeg|gif|webp)|application\/(?:pdf|json|xml|toml|msword|vnd\.[a-z0-9.+-]+)|text\/[a-z0-9.+-]+)$/.test(mimeType)
    || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > MAX_ARTIFACT_BYTES
    || typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))
    || (availability !== undefined && availability !== "expired" && availability !== "evicted")) return null;
  return { id, runId, turnIndex, name, mimeType, size, expiresAt, ...(availability !== undefined ? { availability } : {}) };
}

// Only the accepted user-history record can supply attachment metadata. Do not
// relay arbitrary provider fields or bytes, and keep bounded legacy readback usable.
function projectedAttachments(role: string, value: unknown): { attachments?: DeskAttachment[] } {
  if (role !== "user" || !Array.isArray(value) || value.length === 0 || value.length > MAX_FILES) return {};
  const attachments: DeskAttachment[] = [];
  let total = 0;
  for (const raw of value) {
    const { name, mimeType, size } = asObject(raw);
    if (typeof name !== "string" || name.length === 0 || name.length > 160
      || name === "." || name === ".." || /[\\/\x00-\x1f\x7f]/.test(name)
      || typeof mimeType !== "string" || mimeType.length > 127 || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mimeType)
      || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) return {};
    total += size;
    if (total > MAX_TOTAL_FILE_BYTES) return {};
    attachments.push({ name, mimeType, size });
  }
  return { attachments };
}

function statusName(status: unknown): WorkstreamStatus {
  switch (status) {
    case "running": case "waiting": case "attention": case "failed": case "cancelled": case "expired": return status;
    case "queued": return "queued";
    default: return "idle";
  }
}

/** Ordinary scheduled wakes are idle between Runs; only capacity waits block admission. */
function blocksDeferredCapacity(status: BridgeStatus): boolean {
  return statusName(status.state) === "waiting" && status.lastRun?.outcome !== "continue";
}

function messageFromUpdate(update: DeskAcpUpdate, timestamp: string, ids: Map<string, string>, turnIndex: number) {
  const data = asObject(update.update);
  const kind = String(data.sessionUpdate || "");
  let role: "user" | "assistant" | "activity" | null = null;
  let text = "";
  if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
    role = kind === "user_message_chunk" ? "user" : "assistant";
    text = String(asObject(data.content).text || "");
  } else if (kind === "tool_call" || kind === "tool_call_update") {
    role = "activity";
    const toolCall = asObject(data);
    text = String(toolCall.title || toolCall.kind || "Agent activity");
  } else if (kind === "plan") {
    role = "activity";
    const entries = Array.isArray(data.entries) ? data.entries : [];
    text = entries.map((entry) => {
      const item = asObject(entry);
      return `${item.status === "completed" ? "✓" : "•"} ${String(item.content || item.title || "Task")}`;
    }).join("\n");
  }
  if (!role || !text) return null;
  const toolCallId = String(data.toolCallId || "");
  const key = role === "activity" ? `${update.sessionId}:${turnIndex}:${kind}:${toolCallId || "plan"}` : `${update.sessionId}:${role}:${turnIndex}`;
  let id = ids.get(key);
  if (!id) { id = key; ids.set(key, id); }
  return { id, role, text, createdAt: timestamp, ...(role === "assistant" ? { state: "pending" as const } : {}) };
}

function responseStatus(res: ServerResponse, status: number): void {
  res.writeHead(status, { "Cache-Control": "no-store, max-age=0", "X-Content-Type-Options": "nosniff" });
}

function sendNoContent(res: ServerResponse): void {
  responseStatus(res, 204);
  res.end();
}

async function readJson(req: IncomingMessage, maximum = 8 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > maximum) throw new Error("request_too_large");
    chunks.push(part);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_request");
  return parsed as Record<string, unknown>;
}

type ParsedDeskPrompt = { text: string; files: Array<{ name: string; type: string; bytes: Buffer }>; hostValue?: string; replyTarget?: string };

function parsePrompt(req: IncomingMessage, hostPrompt?: DeskHostPromptPreparation): Promise<ParsedDeskPrompt> {
  return new Promise((resolve, reject) => {
    let parser: ReturnType<typeof Busboy>;
    try {
      // Busboy emits file-size and parts limit events at equality. Permit the
      // exact 16 files + 2 fields (18 parts) and reject the first excess part;
      // the counted-byte check still accepts at most the exact file-byte limit.
      parser = Busboy({ headers: req.headers, limits: { files: MAX_FILES, fields: 2, parts: MAX_FILES + 3, fileSize: MAX_FILE_BYTES + 1, fieldSize: MAX_PROMPT_TEXT_BYTES } });
    } catch { reject(new Error("invalid_multipart")); return; }
    let text = "";
    let textSeen = false;
    let hostValue: string | undefined;
    let replyTarget: string | undefined;
    let fileBytes = 0;
    let failed = false;
    let failure: Error | null = null;
    const files: Array<{ name: string; type: string; bytes: Buffer }> = [];
    const fail = (reason: string) => {
      if (failed) return;
      failed = true;
      failure = new Error(reason);
    };
    parser.on("field", (name, value, info) => {
      if (info.valueTruncated) { fail("invalid_prompt"); return; }
      if (name === "text") {
        if (textSeen) { fail("invalid_duplicate_field"); return; }
        textSeen = true;
        text = value;
        return;
      }
      if (name === "replyTarget") {
        if (!isDeskReplyTargetId(value)) { fail("invalid_prompt"); return; }
        if (replyTarget !== undefined || hostValue !== undefined) { fail("invalid_duplicate_field"); return; }
        replyTarget = value; return;
      }
      if (hostPrompt && name === hostPrompt.fieldName && hostPrompt.accepts(value)) {
        if (hostValue !== undefined || replyTarget !== undefined) { fail("invalid_duplicate_field"); return; }
        hostValue = value;
        return;
      }
      fail("invalid_prompt");
    });
    parser.on("file", (field, file, info) => {
      if (field !== "files" || !FILE_EXTENSIONS.test(info.filename)) { file.resume(); fail("unsupported_attachment"); return; }
      const chunks: Buffer[] = [];
      let localBytes = 0;
      file.on("data", (chunk: Buffer) => {
        localBytes += chunk.length;
        fileBytes += chunk.length;
        if (localBytes > MAX_FILE_BYTES || fileBytes > MAX_TOTAL_FILE_BYTES) { fail("attachment_too_large"); return; }
        if (!failed) chunks.push(chunk);
      });
      file.on("limit", () => fail("attachment_too_large"));
      file.on("end", () => {
        if (!failed) files.push({ name: info.filename, type: info.mimeType || "application/octet-stream", bytes: Buffer.concat(chunks) });
      });
    });
    // Busboy stops yielding excess parts without throwing: reject rather than silently
    // forwarding a truncated set of attachments or an incomplete prompt.
    parser.once("filesLimit", () => fail("invalid_file_count"));
    parser.once("fieldsLimit", () => fail("invalid_field_count"));
    parser.once("partsLimit", () => fail("invalid_part_count"));
    parser.once("error", (error) => reject(error));
    parser.once("close", () => failed ? reject(failure) : resolve({ text, files, ...(hostValue !== undefined ? { hostValue } : {}), ...(replyTarget ? { replyTarget } : {}) }));
    req.pipe(parser);
  });
}

/** Transient audio only. The existing Bridge transcription ingress owns decoding and cleanup. */
async function readDeskVoice(req: IncomingMessage): Promise<{ mimeType: string; bytes: Buffer }> {
  const mimeType = String(req.headers["content-type"] || "").split(";")[0]!.trim().toLowerCase();
  if (!["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/mpeg"].includes(mimeType)) {
    throw new Error("unsupported_voice_format");
  }
  const maxBytes = 8 * 1024 * 1024;
  const sizeHint = Number(req.headers["content-length"] || 0);
  if (!Number.isSafeInteger(sizeHint) || sizeHint < 0 || sizeHint > maxBytes) {
    throw new Error("voice_too_large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > maxBytes) throw new Error("voice_too_large");
    chunks.push(chunk);
  }
  if (size === 0) throw new Error("empty_voice");
  return { mimeType, bytes: Buffer.concat(chunks) };
}

function writeSse(res: ServerResponse, event: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const id = asObject(event).id;
  if (typeof id === "number") res.write(`id: ${id}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

const DESK_COMMAND_DESCRIPTIONS: Readonly<Record<string, string>> = {
  start: "Show readiness", help: "Show available commands", new: "Create a Workstream",
  status: "Show Workstream status", stop: "Stop the current task", reset: "Reset the conversation", rotate: "Rotate session",
  models: "Switch model", effort: "Switch reasoning effort", queue_mode: "Set busy-message handling",
  cli: "Switch provider", switch: "Switch provider", context: "Show context status",
  skills: "List available skills", btw: "Ask a read-only side question", usage: "Show Codex plan usage",
  narration: "Toggle narration visibility", sensors: "Sensor controls", autonomy: "Autonomy controls",
};

const DESK_QUEUE_MODE_REASON = "This workspace release does not support shared busy-message handling.";

/** Verify bounded Bridge-owned sensor observations before exposing them to a browser. */
function validDeskSensorReports(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 34 || value.length === 0) return false;
  const status = (v: unknown) => v === "green" || v === "amber" || v === "red";
  const bounded = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
  return value.every((raw) => {
    if (!raw || typeof raw !== "object") return false;
    const report = raw as Record<string, unknown>;
    if (!bounded(report.sensorId, 120) || !bounded(report.label, 100) || !status(report.status)
      || !bounded(report.summary, 500) || !bounded(report.timestamp, 40)
      || !Array.isArray(report.checks) || report.checks.length > 32) return false;
    return report.checks.every((rawCheck: unknown) => {
      if (!rawCheck || typeof rawCheck !== "object") return false;
      const check = rawCheck as Record<string, unknown>;
      return bounded(check.name, 120) && status(check.status) && bounded(check.message, 500)
        && (check.value === undefined || bounded(check.value, 200)
          || (typeof check.value === "number" && Number.isFinite(check.value)));
    });
  });
}

/** Authenticated Workstreams API behind the host's initial owner/readiness gate. */
export function createDeskAcpApi<ProviderEvidence>(options: {
  getAttachment(workspaceId: string): Promise<DeskAcpWorkspaceAttachment>;
  hasCurrentRuntime(workspaceId: string, expected?: DeskAcpWorkspaceAttachment): boolean;
  /** Optional host-owned managed credential observation; local Core owns native auth. */
  providerFailureObservation?: { revisions(workspaceId: string): ProviderEvidence; noteFailure(workspaceId: string, revisions: ProviderEvidence, error: unknown): void };
  logInfo: DeskAcpClientProfile["logInfo"];
  publicUrl?: string;
  maxWorkstreams?: number;
  cancelOnOwnerRevocation: boolean;
  close(): Promise<void>;
}) {
  type Admission = { promise: Promise<void>; admit: () => void; reject: (error: Error) => void };
  type StreamListener = { authorized: () => boolean; deltas: boolean };
  // Old Desk tabs can survive a release. Only an explicit opt-in changes their wire format.
  const acceptsDeltas = (req: IncomingMessage) => req.headers["x-desk-stream-deltas"] === "1";
  type EventState = { seq: number; operationId: string; sessionId: string; replyTarget?: string; events: Array<Record<string, unknown>>; activeApprovals: Map<string, Record<string, unknown>>; latestMessages: Map<string, Record<string, unknown>>; complete: boolean; touchedAt: number; listeners: Map<ServerResponse, StreamListener>; admission: Admission; runtimeCurrent(): boolean };
  const createAdmission = (): Admission => {
    let resolveAdmission!: () => void;
    let rejectAdmission!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveAdmission = resolve;
      rejectAdmission = reject;
    });
    void promise.catch(() => undefined);
    return { promise, admit: () => resolveAdmission(), reject: (error) => rejectAdmission(error) };
  };
  const eventStates = new Map<string, EventState>();
  const sessionKey = (workspaceId: string, sessionId: string) => `${workspaceId}:${sessionId}`;
  const eventKey = (workspaceId: string, sessionId: string, operationId: string) => `${sessionKey(workspaceId, sessionId)}:${operationId}`;
  const activeRuns = new Map<string, string>();
  const publish = (state: EventState, event: Record<string, unknown>, append?: { from: number; text: string }) => {
    const value: Record<string, unknown> = { ...event, operationId: state.operationId, id: ++state.seq };
    if (value.type !== "message" && !TRANSIENT_EVENT_TYPES.has(String(value.type))) {
      state.events.push(value);
      if (state.events.length > 512) state.events.splice(0, state.events.length - 512);
    }
    state.touchedAt = Date.now();
    if (value.type === "approval") {
      const permission = asObject(value.permission);
      if (typeof permission.id === "string") state.activeApprovals.set(permission.id, value);
    }
    if (value.type === "approval_resolved") state.activeApprovals.delete(String(value.permissionId));
    if (value.type === "message") {
      const message = asObject(value.message);
      if ((message.role !== "user" || value.verifiedUser === true) && typeof message.id === "string") state.latestMessages.set(message.id, value);
    }
    let delta: Record<string, unknown> | undefined;
    for (const [listener, subscription] of state.listeners) {
      if (!subscription.authorized()) { state.listeners.delete(listener); listener.end(); continue; }
      if (subscription.deltas && append) {
        const message = asObject(value.message);
        delta ??= { ...value, appendFrom: append.from, message: { ...message, text: append.text } };
        writeSse(listener, delta);
      } else writeSse(listener, value);
    }
    if (value.type === "complete") state.complete = true;
    if (state.complete) {
      for (const listener of state.listeners.keys()) listener.end();
      state.listeners.clear();
    }
  };
  const subscribe = (req: IncomingMessage, res: ServerResponse, state: EventState, after: number, authorized: () => boolean) => {
    if (!authorized()) { sendJson(res, 401, { error: "session_revoked" }); return; }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    state.listeners.set(res, { authorized, deltas: acceptsDeltas(req) });
    // Always seed a reconnect with whole current messages (even before its cursor);
    // a browser may have reloaded or missed any number of old deltas. Replay the
    // existing bounded control events alongside them in publication order.
    const replay = new Map<number, Record<string, unknown>>();
    for (const event of state.events) if (Number(event.id) > after || event.type === "complete") replay.set(Number(event.id), event);
    for (const event of state.latestMessages.values()) replay.set(Number(event.id), event);
    for (const event of state.activeApprovals.values()) replay.set(Number(event.id), event);
    for (const [_, event] of [...replay].sort(([a], [b]) => a - b)) writeSse(res, event);
    if (state.complete) { res.end(); state.listeners.delete(res); return; }
    let closed = false;
    const keepAlive = setInterval(() => {
      if (closed) return;
      if (!authorized()) {
        closed = true; clearInterval(keepAlive); state.listeners.delete(res); res.end(); return;
      }
      if (!res.destroyed) res.write(": keep-alive\n\n");
    }, 5_000);
    keepAlive.unref?.();
    res.once("close", () => { closed = true; clearInterval(keepAlive); state.listeners.delete(res); });
  };

  const { getAttachment } = options;
  const providerRevisions = (workspaceId: string) => options.providerFailureObservation?.revisions(workspaceId);
  const noteProviderFailure = (workspaceId: string, revisions: ProviderEvidence | undefined, error: unknown) => {
    if (options.providerFailureObservation && revisions !== undefined) options.providerFailureObservation.noteFailure(workspaceId, revisions, error);
  };
  // Host eligibility may select an initial provider using the existing ACP status.
  // No additional provider probes are performed.
  const ensureInitialProvider = async (
    attachment: Awaited<ReturnType<typeof getAttachment>>, sessionId: string,
    providerAccess: DeskProviderAccess, status: BridgeStatus,
  ): Promise<BridgeStatus> => {
    const candidate = providerAccess.initialProvider(status);
    if (!candidate) return status;
    const result = await attachment.controlClient.request<{ status: BridgeStatus }>(
      "_agent-bridge/workstreams/select_provider", { sessionId, cwd: attachment.cwd, provider: candidate },
    );
    return result.status;
  };

  /** Shared by Desk and external MCP access: one Workstream-creation policy. Null at the per-workspace limit. */
  const createWorkstream = async (attachment: Awaited<ReturnType<typeof getAttachment>>, providerAccess: DeskProviderAccess, title?: string) => {
    const existing = await attachment.controlClient.request<{ workstreams: BridgeWorkstream[] }>("_agent-bridge/workstreams/list", { cwd: attachment.cwd, includeArchived: false });
    if (options.maxWorkstreams !== undefined && existing.workstreams.length >= options.maxWorkstreams) return null;
    const created = await attachment.controlClient.newSession(attachment.cwd, title);
    if (title === undefined) {
      await attachment.controlClient.request("_agent-bridge/workstreams/update", { sessionId: created.sessionId, cwd: attachment.cwd, title: "New Workstream" });
    }
    const status = await attachment.controlClient.request<{ status: BridgeStatus }>("_agent-bridge/workstreams/status", { sessionId: created.sessionId, cwd: attachment.cwd });
    const initial = await ensureInitialProvider(attachment, created.sessionId, providerAccess, status.status);
    if (attachment.controlClient.busyMessages) {
      await attachment.controlClient.request("_agent-bridge/commands/run", {
        sessionId: created.sessionId, cwd: attachment.cwd, command: "queue_mode", select: "augment",
      });
    }
    return { sessionId: created.sessionId, provider: initial.selectedProvider };
  };

  /** Desk's prompt admission for an existing Workstream, for external MCP access. */
  const admitPrompt = async (attachment: Awaited<ReturnType<typeof getAttachment>>, workspaceId: string, sessionId: string, providerAccess: DeskProviderAccess) => {
    const current = await attachment.controlClient.request<{ status: BridgeStatus }>("_agent-bridge/workstreams/status", { sessionId, cwd: attachment.cwd });
    if (blocksDeferredCapacity(current.status)) return { refused: "workstream_waiting_for_capacity" as string | null, revisions: providerRevisions(workspaceId) };
    const prepared = await ensureInitialProvider(attachment, sessionId, providerAccess, current.status);
    const active = prepared.nextProvider ?? prepared.selectedProvider;
    // Capture the auth generation used to admit this prompt, exactly as Desk does.
    return { refused: providerAccess.refusal(active) as string | null, revisions: providerRevisions(workspaceId) };
  };

  const assertSession = async (workspaceId: string, sessionId: string) => {
    const attachment = await getAttachment(workspaceId);
    const result = await attachment.controlClient.request<{ workstream: BridgeWorkstream; status: BridgeStatus }>("_agent-bridge/workstreams/status", { sessionId, cwd: attachment.cwd });
    return { attachment, workstream: result.workstream, status: result.status };
  };

  const isCurrentWorkstreamRun = async (workspaceId: string, sessionId: string, runId: string): Promise<boolean> => {
    try {
      const { attachment, workstream, status } = await assertSession(workspaceId, sessionId);
      return workstream.sessionId === sessionId && workstream.archived === false
        && status.state === "running" && status.lastRun?.runId === runId
        && options.hasCurrentRuntime(workspaceId, attachment);
    } catch { return false; }
  };

  const schedulesFor = async (attachment: Awaited<ReturnType<typeof getAttachment>>): Promise<DeskSchedules> =>
    attachment.controlClient.request<DeskSchedules>("_agent-bridge/schedules/list", { cwd: attachment.cwd });

  const manageSchedule = async (attachment: Awaited<ReturnType<typeof getAttachment>>, sessionId: string, change: DeskScheduleAction) => {
    const result = await attachment.controlClient.request<{ accepted: boolean }>("_agent-bridge/schedules/manage", {
      sessionId, cwd: attachment.cwd, ...change,
    });
    if (result.accepted !== true) throw new Error("schedule action not accepted");
  };

  const artifactsFor = async (attachment: Awaited<ReturnType<typeof getAttachment>>, sessionId: string): Promise<DeskArtifact[]> => {
    if (!attachment.controlClient.artifacts) return [];
    const result = await attachment.controlClient.request<{ artifacts: unknown[] }>(
      "_agent-bridge/artifacts/list", { sessionId, cwd: attachment.cwd });
    return Array.isArray(result.artifacts) ? result.artifacts.flatMap(raw => { const artifact = projectedArtifact(raw); return artifact ? [artifact] : []; }) : [];
  };

  const history = async (attachment: Awaited<ReturnType<typeof getAttachment>>, stream: BridgeWorkstream, status: BridgeStatus) => {
    const updates: DeskAcpUpdate[] = [];
    await attachment.controlClient.loadSession(stream.sessionId, attachment.cwd, (update) => updates.push(update));
    const messages: Array<{ id: string; role: "user" | "assistant" | "activity"; text: string; createdAt: string; state?: "pending" | "complete" | "failed" }> = [];
    const activityIds = new Map<string, string>();
    let currentAssistant: (typeof messages)[number] | undefined;
    let turnIndex = -1;
    for (const update of updates) {
      const data = asObject(update.update);
      const kind = String(data.sessionUpdate || "");
      if (kind === "user_message_chunk") {
        turnIndex += 1;
        currentAssistant = undefined;
        const text = String(asObject(data.content).text || "");
        if (text) messages.push({ id: `${stream.sessionId}:user:${turnIndex}`, role: "user", text, createdAt: "" });
        continue;
      }
      if (kind === "agent_message_chunk") {
        const text = String(asObject(data.content).text || "");
        if (!text) continue;
        if (currentAssistant) currentAssistant.text += text;
        else {
          const created = { id: `${stream.sessionId}:assistant:${Math.max(0, turnIndex)}`, role: "assistant" as const, text, createdAt: "", state: statusName(status.state) === "running" ? "pending" as const : "complete" as const };
          currentAssistant = created;
          messages.push(created);
        }
        continue;
      }
      const activity = messageFromUpdate(update, "", activityIds, Math.max(0, turnIndex));
      if (activity) {
        const existing = messages.findIndex((message) => message.id === activity.id);
        if (existing >= 0) messages[existing] = activity;
        else messages.push(activity);
      }
    }
    return messages;
  };

  // Lightweight list for polling (#1385): one Bridge list call, no session/load.
  // Transcripts load per selected Workstream through the history route.
  const snapshot = async (workspaceId: string, providerAccess: DeskProviderAccess, includeArchived: boolean, onControlConnection: (cold: boolean) => void) => {
    const attachment = await getAttachment(workspaceId);
    // A cached workspace attachment can outlive a failed/retired ACP process.
    // Classify this snapshot from the control channel that will serve the request.
    const cold = !attachment.controlClient.connected;
    onControlConnection(cold);
    const listed = await attachment.controlClient.request<{ workstreams: Array<BridgeWorkstream & { status: BridgeStatus }>; providers?: unknown }>("_agent-bridge/workstreams/list", { cwd: attachment.cwd, includeArchived, ...(providerAccess.includeProviderSnapshot === true ? { includeProviders: true } : {}) });
    const streams = options.maxWorkstreams === undefined ? listed.workstreams : listed.workstreams.slice(0, options.maxWorkstreams);
    const workstreams = streams.map((stream) => ({
      id: stream.sessionId,
      title: stream.title || "New Workstream",
      provider: stream.status.selectedProvider,
      status: statusName(stream.status.state),
      interrupted: stream.status.state === "cancelled" && stream.status.lastRun?.interrupted === true,
      queuedCount: Number.isSafeInteger(stream.status.queued) && stream.status.queued! > 0 ? stream.status.queued : 0,
      updatedAt: stream.status.lastRun?.endedAt || stream.status.lastRun?.startedAt || stream.createdAt,
      historyRevision: stream.status.historyRevision,
      context: readProviderContext(stream.status.context),
      archived: Boolean(stream.archived),
    }));
    let schedules: DeskSchedules | undefined;
    let schedulesUnavailable = false;
    if (attachment.controlClient.schedules) {
      try { schedules = await schedulesFor(attachment); }
      catch (error) {
        schedulesUnavailable = true;
        reportDeskAcpFailure(workspaceId, "schedules_snapshot", error);
      }
    }
    const { providers, access } = providerAccess.snapshot(listed.providers);
    return { workstreams, providers, commands: [], ...(attachment.controlClient.providerChoiceReads ? { providerChoiceReads: true } : {}), ...(schedules ? { schedules } : schedulesUnavailable ? { schedulesUnavailable } : {}), access };
  };

  const readArtifact = async (attachment: Awaited<ReturnType<typeof getAttachment>>, sessionId: string, artifactId: string) => {
    if (!/^[0-9a-f-]{36}$/.test(artifactId)) return { ok: false, error: "artifact_not_found", status: 404 } as const;
    const result = await attachment.controlClient.request<{
      status: "found" | "not_found" | "expired" | "evicted"; artifact?: DeskArtifact; base64?: string;
    }>("_agent-bridge/artifacts/read", { sessionId, cwd: attachment.cwd, artifactId });
    if (result.status === "expired" || result.status === "evicted") {
      return { ok: false, error: result.status === "expired" ? "artifact_expired" : "artifact_evicted", status: 410 } as const;
    }
    if (result.status !== "found" || !result.artifact || typeof result.base64 !== "string" || !result.base64) {
      return { ok: false, error: "artifact_unavailable", status: 404 } as const;
    }
    const file = projectedArtifact(result.artifact);
    if (!file || file.id !== artifactId || file.availability !== undefined || result.base64.length > Math.ceil(MAX_ARTIFACT_BYTES / 3) * 4) {
      return { ok: false, error: "invalid_artifact", status: 502 } as const;
    }
    if (Date.parse(file.expiresAt) <= Date.now()) return { ok: false, error: "artifact_expired", status: 410 } as const;
    const bytes = Buffer.from(result.base64, "base64");
    if (bytes.length !== file.size || bytes.toString("base64") !== result.base64) {
      return { ok: false, error: "invalid_artifact", status: 502 } as const;
    }
    const headerName = file.name.replace(/[^A-Za-z0-9._ -]/g, "_");
    return { ok: true, file, headerName, bytes } as const;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, input: {
    workspaceId: string;
    rootPath: string;
    pathname: string;
    ownerCurrent(): boolean;
    providerAccess: DeskProviderAccess;
  }, admission: DeskPromptAdmission, extraRoute?: DeskExtraRoute, hostPrompt?: DeskHostPromptPreparation): Promise<boolean> => {
    if (input.pathname !== input.rootPath && !input.pathname.startsWith(`${input.rootPath}/`)) return false;
    const suffix = input.pathname.slice(input.rootPath.length);
    const promptAdmissionFence = admission.mode === "host" ? admission.fence : undefined;
    const { ownerCurrent, providerAccess } = input;
    const promptRouteStartedAt = req.method === "POST" && suffix.endsWith("/prompt") ? performance.now() : null;
    let promptChannelCold = true;
    let promptAdmissionRecorded = false;
    const reportPromptAdmission = (outcome: "success" | "failure") => {
      if (promptRouteStartedAt === null || promptAdmissionRecorded) return;
      promptAdmissionRecorded = true;
      recordDeskLatency(options.logInfo, { workspaceId: input.workspaceId, stage: "prompt_to_admission", durationMs: Math.max(0, Math.round(performance.now() - promptRouteStartedAt)), channel: "prompt", cold: promptChannelCold, outcome }, true);
    };
    if (req.method === "GET" && suffix === "") {
      const snapshotStartedAt = performance.now();
      let cold = true;
      try {
        // Existing clients still receive the full list when the option is omitted.
        const includeArchived = new URL(req.url || "/", "http://desk.local").searchParams.get("includeArchived") !== "false";
        const data = await snapshot(input.workspaceId, providerAccess, includeArchived, (connectionCold) => { cold = connectionCold; });
        recordDeskLatency(options.logInfo, { workspaceId: input.workspaceId, stage: "workstreams_snapshot", durationMs: Math.max(0, Math.round(performance.now() - snapshotStartedAt)), channel: "control", cold, outcome: "success", method: "_agent-bridge/workstreams/list" });
        // Re-check revocation before returning the authenticated snapshot.
        if (!ownerCurrent()) {
          sendJson(res, 401, { error: "session_revoked" });
        } else sendJson(res, 200, data);
      } catch (error) {
        recordDeskLatency(options.logInfo, { workspaceId: input.workspaceId, stage: "workstreams_snapshot", durationMs: Math.max(0, Math.round(performance.now() - snapshotStartedAt)), channel: "control", cold, outcome: "failure", method: "_agent-bridge/workstreams/list" });
        const diagnostic = reportDeskAcpFailure(input.workspaceId, "workstreams_snapshot", error);
        sendJson(res, 503, { error: "workspace_acp_unavailable", ...diagnostic });
      }
      return true;
    }
    const write = req.method !== "GET" && req.method !== "HEAD";
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
    const originAllowed = origin
      ? sameOrigin(req, options.publicUrl)
      : !write;
    if (!originAllowed) { sendJson(res, 403, { error: "Invalid request origin" }); return true; }
    try {
      if (req.method === "POST" && suffix === "") {
        const created = await createWorkstream(await getAttachment(input.workspaceId), providerAccess);
        if (!created) { sendJson(res, 409, { error: "workstream_limit_reached" }); return true; }
        if (!ownerCurrent()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
        sendJson(res, 201, { id: created.sessionId, title: "New Workstream", provider: created.provider, status: "idle", updatedAt: new Date().toISOString(), messages: [] });
        return true;
      }
      // The optional host route runs inside the same matched prefix and
      // origin gate, with no extra asynchronous step for an unmatched route.
      const extra = extraRoute?.({
        req, res, suffix, ownerCurrent, readJson: () => readJson(req),
        readAuthorizedArtifact: async (sessionId, artifactId) => {
          const { attachment } = await assertSession(input.workspaceId, sessionId);
          if (!attachment.controlClient.artifacts) return { ok: false, status: 501, error: "artifact_delivery_unsupported" };
          const runtimeCurrent = () => ownerCurrent() && options.hasCurrentRuntime(input.workspaceId, attachment);
          const artifact = await readArtifact(attachment, sessionId, artifactId);
          if (!runtimeCurrent()) return { ok: false, status: 401, error: "session_revoked" };
          if (!artifact.ok) return artifact;
          return { ok: true, name: artifact.file.name, bytes: artifact.bytes, runtimeCurrent };
        },
      });
      if (extra) { await extra; return true; }
      const match = suffix.match(/^\/([^/]+)(?:\/(cancel|provider|commands|prompt|voice|permission|events|history|artifacts|schedule|request-evidence)(?:\/([^/]+))?)?$/);
      if (!match) { sendJson(res, 404, { error: "Not Found" }); return true; }
      const sessionId = decodeURIComponent(match[1]);
      if (sessionId.length > 256) { sendJson(res, 400, { error: "invalid_workstream" }); return true; }
      const action = match[2] || "";
      if (req.method === "GET" && action === "request-evidence" && admission.mode === "core") {
        const operationId = match[3];
        const targetParams = new URL(req.url || "/", "http://localhost").searchParams.getAll("replyTarget");
        const target = targetParams[0];
        if (!operationId || !/^[a-zA-Z0-9_-]{16,128}$/.test(operationId) || targetParams.length > 1 ||
          (target !== undefined && !isDeskReplyTargetId(target))) {
          sendJson(res, 400, { error: "invalid_request_evidence" }); return true;
        }
        const attachment = await getAttachment(input.workspaceId);
        const result = await attachment.controlClient.request<{ workstream: BridgeWorkstream; requestEvidence?: unknown }>(
          "_agent-bridge/workstreams/status", { sessionId, cwd: attachment.cwd, requestId: operationId });
        if (!ownerCurrent() || !options.hasCurrentRuntime(input.workspaceId, attachment)) {
          sendJson(res, 401, { error: "session_revoked" }); return true;
        }
        sendJson(res, 200, { ...deskRequestEvidence(result, sessionId, operationId, target) }); return true;
      }
      const { attachment, workstream, status: currentStatus } = await assertSession(input.workspaceId, sessionId);
      if (promptRouteStartedAt !== null) promptChannelCold = !attachment.client.connected;

      if (req.method === "GET" && action === "artifacts") {
        if (!attachment.controlClient.artifacts) { sendJson(res, 501, { error: "artifact_delivery_unsupported" }); return true; }
        const artifactId = match[3];
        if (!artifactId) {
          const artifacts = await artifactsFor(attachment, sessionId);
          if (!ownerCurrent()
            || !options.hasCurrentRuntime(input.workspaceId, attachment)) {
            sendJson(res, 401, { error: "session_revoked" }); return true;
          }
          sendJson(res, 200, { artifacts }); return true;
        }
        const artifact = await readArtifact(attachment, sessionId, artifactId);
        if (!ownerCurrent() || !options.hasCurrentRuntime(input.workspaceId, attachment)) {
          sendJson(res, 401, { error: "session_revoked" }); return true;
        }
        if (!artifact.ok) { sendJson(res, artifact.status, { error: artifact.error }); return true; }
        const { file, headerName, bytes } = artifact;
        const url = new URL(req.url || "/", "http://localhost");
        const preview = url.searchParams.get("preview") === "1" && /^image\//.test(file.mimeType);
        res.writeHead(200, {
          "Content-Type": file.mimeType,
          "Content-Length": bytes.length,
          "Content-Disposition": `${preview ? "inline" : "attachment"}; filename="${headerName}"`,
          "Cache-Control": "no-store, max-age=0",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(bytes); return true;
      }

      if (req.method === "POST" && action === "voice") {
        // No Run is admitted here. The browser submits verified transcript text
        // via the existing idempotent session/prompt path in a separate call.
        let voice: { mimeType: string; bytes: Buffer };
        try { voice = await readDeskVoice(req); }
        catch (error) {
          const kind = error instanceof Error ? error.message : "invalid_voice";
          sendJson(res, kind === "voice_too_large" ? 413 : 400, { error: kind }); return true;
        }
        try {
          const result = await attachment.controlClient.request<{ text: string }>(
            "_agent-bridge/voice/transcribe", {
              sessionId, cwd: attachment.cwd, mimeType: voice.mimeType,
              audioBase64: voice.bytes.toString("base64"),
            }, 135_000);
          // An owner's session or runtime can be revoked during transcription.
          if (!ownerCurrent()
            || !options.hasCurrentRuntime(input.workspaceId)) {
            sendJson(res, 401, { error: "session_revoked" }); return true;
          }
          const text = typeof result.text === "string" ? result.text.trim() : "";
          if (!text) { sendJson(res, 422, { error: "empty_voice_transcription" }); return true; }
          sendJson(res, 200, { text });
        } catch (error) {
          // Older Bridge releases and unavailable local STT fail closed. Record only
          // a bounded diagnostic category/ref, never raw audio or error strings.
          const diagnostic = reportDeskAcpFailure(input.workspaceId, "voice_transcription", error);
          sendJson(res, 503, { error: "voice_transcription_unavailable", ...diagnostic });
        }
        return true;
      }

      if (req.method === "GET" && action === "history") {
        const historyStartedAt = performance.now();
        const cold = !attachment.controlClient.connected;
        try {
          const params = new URL(req.url || "/", "http://desk.local").searchParams;
          const rawBefore = params.get("before");
          if (rawBefore !== null && (!/^[1-9][0-9]*$/.test(rawBefore)
            || !Number.isSafeInteger(Number(rawBefore)))) {
            sendJson(res, 400, { error: "invalid_history_cursor" }); return true;
          }
          const beforeId = rawBefore === null ? undefined : Number(rawBefore);
          const rawLimit = params.get("limit");
          if (rawLimit !== null && (!/^[1-9][0-9]*$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit)) || Number(rawLimit) > 50)) {
            sendJson(res, 400, { error: "invalid_history_page_size" }); return true;
          }
          const limit = rawLimit === null ? undefined : Number(rawLimit);
          if (beforeId !== undefined && !attachment.controlClient.historyPages) {
            sendJson(res, 409, { error: "history_pagination_unavailable" }); return true;
          }
          let result: { messages: Array<{ id: string; role: string; text: string; createdAt: string; operationId?: string; collaborationOrigin?: CollaborationPromptOrigin; artifacts?: DeskArtifact[]; attachments?: DeskAttachment[]; replyTarget?: DeskReplyReference; replyTo?: DeskReplyReference }>; nextCursor: number | null; hasMore: boolean; turnCount?: number };
          if (attachment.controlClient.historyPages) {
            const page = await attachment.controlClient.request<{
              messages: Array<{ id: string; role: string; text: string; createdAt: string; operationId?: string; collaborationOrigin?: CollaborationPromptOrigin; attachments?: unknown; replyTarget?: unknown; replyTo?: unknown }>;
              nextCursor: number | null; hasMore: boolean; turnCount: number;
            }>("_agent-bridge/workstreams/history_page", { sessionId, cwd: attachment.cwd, ...(beforeId !== undefined ? { beforeId } : {}), ...(limit !== undefined ? { limit } : {}) });
            if (!Array.isArray(page.messages) || page.messages.some((message) => message.operationId !== undefined
              && (message.role !== "user" || typeof message.operationId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(message.operationId)))
              || !Number.isSafeInteger(page.turnCount)
              || (page.nextCursor !== null && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor < 1))
              || page.hasMore !== (page.nextCursor !== null)) throw new Error("invalid_history_page");
            result = { ...page, messages: page.messages.map(({ attachments, replyTarget, replyTo, ...message }) => ({
              ...message, ...projectedAttachments(message.role, attachments),
              ...projectedReplyFields(message.role, replyTarget, replyTo, attachment.controlClient.replyReferences),
            })) };
          } else {
            // Older Bridge releases: keep the existing read-only transcript available,
            // but never imply their bounded ACP replay supports older-page cursors.
            const replay = await history(attachment, { ...workstream, sessionId }, currentStatus);
            let start = 0;
            let users = 0;
            for (let i = replay.length - 1; i >= 0; i--) {
              if (replay[i]!.role === "user" && ++users === 50) { start = i; break; }
            }
            result = { messages: replay.slice(start), nextCursor: null, hasMore: false };
          }
          // Match Bridge-owned artifacts to this page's stable absolute turn IDs.
          for (const artifact of await artifactsFor(attachment, sessionId).catch(() => [] as DeskArtifact[])) {
            if (!Number.isSafeInteger(artifact.turnIndex) || artifact.turnIndex < 0) continue;
            const answerId = `${sessionId}:assistant:${artifact.turnIndex}`;
            const userId = `${sessionId}:user:${artifact.turnIndex}`;
            const existing = result.messages.find((item) => item.id === answerId);
            if (existing) (existing.artifacts ??= []).push(artifact);
            else {
              const index = result.messages.findIndex((item) => item.id === userId);
              if (index >= 0) result.messages.splice(index + 1, 0, {
                id: answerId, role: "assistant", text: "", createdAt: "",
                artifacts: [artifact],
              });
            }
          }
          recordDeskLatency(options.logInfo, { workspaceId: input.workspaceId, stage: "workstream_history", durationMs: Math.max(0, Math.round(performance.now() - historyStartedAt)), channel: "control", cold, outcome: "success", method: attachment.controlClient.historyPages ? "_agent-bridge/workstreams/history_page" : "session/load" }, true);
          // Reading retained history may take time. Check revocation again immediately
          // before exposing any private transcript to the waiting HTTP client.
          if (!ownerCurrent()) {
            sendJson(res, 401, { error: "session_revoked" });
          } else sendJson(res, 200, { id: sessionId, status: statusName(currentStatus.state), ...result });
        } catch (error) {
          recordDeskLatency(options.logInfo, { workspaceId: input.workspaceId, stage: "workstream_history", durationMs: Math.max(0, Math.round(performance.now() - historyStartedAt)), channel: "control", cold, outcome: "failure", method: "session/load" });
          const diagnostic = reportDeskAcpFailure(input.workspaceId, "workstream_history", error);
          sendJson(res, 503, { error: "workspace_acp_unavailable", ...diagnostic });
        }
        return true;
      }

      if (req.method === "GET" && action === "commands") {
        const result = await attachment.controlClient.request<{ commands: Array<Record<string, unknown>> }>("_agent-bridge/commands/list", { sessionId, cwd: attachment.cwd });
        const running = statusName(currentStatus.state) === "running";
        const waiting = statusName(currentStatus.state) === "waiting";
        const allowedWhileWaiting = (name: unknown) => name === "status" || name === "help" || name === "sensors" || name === "rotate"
          || (currentStatus.lastRun?.outcome === "continue" && name === "queue_mode");
        if (!ownerCurrent() || !options.hasCurrentRuntime(input.workspaceId, attachment)) { sendJson(res, 401, { error: "session_revoked" }); return true; }
        sendJson(res, 200, { commands: result.commands.filter((item) => item.name !== "rotate" || item.supportsExpectedProvider === true).map((item) => ({
          name: `/${String(item.name || "")}`,
          description: DESK_COMMAND_DESCRIPTIONS[String(item.name || "")] ?? String(item.description || ""),
          available: item.available === true && !(running && item.name === "rotate") && (!waiting || allowedWhileWaiting(item.name)),
          disabledReason: running && item.name === "rotate"
            ? "Stop or finish the current Run before rotating."
            : waiting && !allowedWhileWaiting(item.name) ? "The Workstream is waiting; deferred control is not yet supported."
            : item.name === "queue_mode" && !attachment.controlClient.busyMessages ? DESK_QUEUE_MODE_REASON
            : item.reason ? String(item.reason) : undefined,
          confirmationRequired: item.requiresConfirmation === true,
        })) });
        return true;
      }

      // Schedule actions are confined to the same server-authorised workspace
      // and persisted Workstream as all existing controls. Never accept cwd/owner from the browser.
      if (req.method === "POST" && action === "schedule" && !match[3]) {
        if (!attachment.controlClient.schedules) { sendJson(res, 501, { error: "schedule_unavailable" }); return true; }
        const body = await readJson(req);
        const id = body.id;
        const valid = typeof id === "string" && id.length > 0 && id.length <= 512 && typeof body.action === "string"
          && ((body.kind === "continuation" && body.action === "cancel")
            || (body.kind === "routine" && ["run", "pause", "resume", "delete"].includes(String(body.action))));
        if (!valid) { sendJson(res, 400, { error: "invalid_schedule_action" }); return true; }
        if (!ownerCurrent()
          || !options.hasCurrentRuntime(input.workspaceId)) {
          sendJson(res, 401, { error: "session_revoked" }); return true;
        }
        try {
          await manageSchedule(attachment, sessionId, { id, kind: body.kind, action: body.action } as DeskScheduleAction);
        } catch { sendJson(res, 409, { error: "schedule_changed" }); return true; }
        sendNoContent(res); return true;
      }

      if (req.method === "PATCH" && !action) {
        const body = await readJson(req);
        const change: Record<string, unknown> = { sessionId, cwd: attachment.cwd };
        if (typeof body.title === "string") change.title = body.title;
        if (typeof body.archived === "boolean") change.archived = body.archived;
        if (Object.keys(change).length === 2) { sendJson(res, 400, { error: "invalid_workstream_update" }); return true; }
        if (change.archived === true && attachment.controlClient.schedules) {
          // Archive is explicit consent to retire this Workstream's future work,
          // not to stop an active Run or discard unrelated queued submissions.
          if (currentStatus.state === "running" || (currentStatus.queued ?? 0) > 0) {
            sendJson(res, 409, { error: "archive_schedule_changed" }); return true;
          }
          const stillAuthorized = () => ownerCurrent()
            && options.hasCurrentRuntime(input.workspaceId);
          try {
            const pending = await schedulesFor(attachment);
            for (const routine of pending.routines.filter((item) => item.sessionId === sessionId && item.enabled)) {
              if (!stillAuthorized()) throw new Error("session revoked");
              await manageSchedule(attachment, sessionId, { kind: "routine", id: routine.id, action: "pause" });
            }
            for (const wake of pending.continuations.filter((item) => item.sessionId === sessionId)) {
              if (!stillAuthorized()) throw new Error("session revoked");
              await manageSchedule(attachment, sessionId, { kind: "continuation", id: wake.id, action: "cancel" });
            }
            const after = await schedulesFor(attachment);
            if (!stillAuthorized()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
            if (after.continuations.some((item) => item.sessionId === sessionId)
              || after.routines.some((item) => item.sessionId === sessionId && item.enabled)) throw new Error("schedule changed");
            await attachment.controlClient.request("_agent-bridge/workstreams/update", change);
          } catch {
            sendJson(res, 409, { error: "archive_schedule_changed" }); return true;
          }
        } else {
          await attachment.controlClient.request("_agent-bridge/workstreams/update", change);
        }
        sendNoContent(res); return true;
      }
      if (req.method === "POST" && action === "cancel") {
        // Desk Stop is a user command: Bridge owns cancellation of the active
        // Run and all accepted queued work. session/cancel remains request-scoped.
        try {
          const stop = await attachment.controlClient.request<{ stop?: string }>(
            "_agent-bridge/commands/run", { sessionId, cwd: attachment.cwd, command: "stop" });
          let confirmed = stop.stop === "confirmed";
          if (stop.stop === undefined) {
            // Older Bridge responses need durable status evidence. Unknown queue
            // depth stays pending because it cannot prove that Stop settled.
            const after = await attachment.controlClient.request<{ status: BridgeStatus }>(
              "_agent-bridge/workstreams/status", { sessionId, cwd: attachment.cwd });
            const terminalState = ["idle", "cancelled", "failed", "expired", "attention"].includes(after.status.state);
            confirmed = terminalState && after.status.queued === 0;
          }
          if (!confirmed) { sendJson(res, 409, { error: "stop_unconfirmed" }); return true; }
        } catch { sendJson(res, 409, { error: "stop_unavailable" }); return true; }
        sendNoContent(res); return true;
      }
      if (req.method === "PUT" && action === "provider") {
        if (statusName(currentStatus.state) === "waiting") { sendJson(res, 409, { error: "workstream_waiting_for_capacity" }); return true; }
        const body = await readJson(req);
        const refused = typeof body.provider === "string" ? providerAccess.refusal(body.provider) : "provider_not_qualified";
        if (refused) { sendJson(res, refused === "provider_not_qualified" ? 403 : 409, { error: refused }); return true; }
        try {
          await attachment.controlClient.request("_agent-bridge/workstreams/select_provider", { sessionId, cwd: attachment.cwd, provider: body.provider });
        } catch (error) {
          if (deskAcpDiagnosticCode(error) !== "provider_not_configured") throw error;
          sendJson(res, 409, { error: "provider_not_configured" }); return true;
        }
        sendNoContent(res); return true;
      }
      if (req.method === "POST" && action === "commands") {
        const body = await readJson(req);
        const command = typeof body.command === "string" ? body.command.replace(/^\//, "") : "";
        if (statusName(currentStatus.state) === "waiting" && command !== "help" && command !== "status" && command !== "sensors" && command !== "rotate"
          && !(currentStatus.lastRun?.outcome === "continue" && command === "queue_mode")) {
          sendJson(res, 409, { error: "workstream_waiting_for_capacity" }); return true;
        }
        const args = asObject(body.args);
        // Only argument-free model/effort reads can skip the duplicate catalogue.
        // Bridge's commands/run independently checks its authoritative catalogue;
        // the current status also provides the provider availability gate.
        const choiceRead = (command === "models" || command === "effort") && Object.keys(args).length === 0;
        let targetProvider: DeskChoiceContext["provider"] | undefined;
        if (body.provider !== undefined) {
          if (!choiceRead || typeof body.provider !== "string" || !providerAccess.knownProviders.includes(body.provider)
            || (body.args !== undefined && (!body.args || typeof body.args !== "object" || Array.isArray(body.args)))
            || Object.keys(body).some(key => !["command", "args", "provider"].includes(key))) {
            sendJson(res, 400, { error: "invalid_provider_choice_read" }); return true;
          }
          if (!attachment.controlClient.providerChoiceReads) {
            sendJson(res, 501, { error: "provider_choice_reads_unsupported" }); return true;
          }
          const refused = providerAccess.refusal(body.provider);
          if (refused) { sendJson(res, refused === "provider_not_qualified" ? 403 : 409, { error: refused }); return true; }
          targetProvider = body.provider as DeskChoiceContext["provider"];
        }
        if (choiceRead) {
          if (!currentStatus.providers.some(provider => provider.id === (targetProvider ?? currentStatus.selectedProvider) && provider.available)) {
            sendJson(res, 409, { error: "command_unavailable", reason: "Provider is not installed or authenticated" }); return true;
          }
        } else {
          const catalogue = await attachment.controlClient.request<{ commands: Array<Record<string, unknown>> }>("_agent-bridge/commands/list", { sessionId, cwd: attachment.cwd });
          const item = catalogue.commands.find((entry) => entry.name === command);
          if (!item || item.available !== true || (command === "rotate" && item.supportsExpectedProvider !== true)) { sendJson(res, 409, { error: "command_unavailable", reason: item?.reason || "Unknown command" }); return true; }
          if ((item.requiresConfirmation || command === "rotate") && args.confirm !== true) { sendJson(res, 409, { error: "confirmation_required" }); return true; }
        }
        const selection = typeof args.select === "string" ? args.select : "";
        if (command === "sensors" && (args.argument !== undefined || args.confirm !== undefined
          || (selection && !/^sensor:(?:all|[a-z0-9][a-z0-9._-]{0,56})$/.test(selection)))) {
          sendJson(res, 400, { error: "invalid_sensor_selection" }); return true;
        }
        if (command === "cli" || command === "switch") {
          const candidate = /^provider:([a-z][a-z0-9_-]*)$/.exec(selection)?.[1];
          const selectedProvider = candidate && providerAccess.knownProviders.includes(candidate) ? candidate : undefined;
          const refused = selection ? (selectedProvider ? providerAccess.refusal(selectedProvider) : "provider_not_qualified") : null;
          if (refused) { sendJson(res, refused === "provider_not_qualified" ? 403 : 409, { error: refused }); return true; }
        }
        // Provider rotation is not permitted during an active Run.
        if (command === "rotate") {
          if (statusName(currentStatus.state) === "running") { sendJson(res, 409, { error: "rotate_run_active" }); return true; }
          const provider = currentStatus.selectedProvider;
          if (args.provider !== provider) { sendJson(res, 409, { error: "rotate_provider_changed" }); return true; }
          const assertRotateAuthority = () => {
            if (!ownerCurrent() || !options.hasCurrentRuntime(input.workspaceId, attachment)) {
              throw new Error("Rotate attachment no longer authorized");
            }
          };
          let result: unknown;
          try {
            assertRotateAuthority();
            const fresh = await attachment.controlClient.request<{ status: BridgeStatus }>("_agent-bridge/workstreams/status", { sessionId, cwd: attachment.cwd });
            if (statusName(fresh.status.state) === "running") { sendJson(res, 409, { error: "rotate_run_active" }); return true; }
            if (fresh.status.selectedProvider !== provider) { sendJson(res, 409, { error: "rotate_provider_changed" }); return true; }
            assertRotateAuthority();
            result = await dispatchGuard.run(assertRotateAuthority, () => attachment.client.request("_agent-bridge/commands/run", {
              sessionId, cwd: attachment.cwd, command, confirm: true, argument: `provider:${provider}`,
              _meta: { "agent-bridge/rotate-origin": "desk_acp" },
            }));
          } catch (error) {
            if (!ownerCurrent()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
            const code = deskAcpDiagnosticCode(error);
            if (code === "rotate_pending_continuation" || code === "rotate_provider_changed") {
              sendJson(res, 409, { error: code });
            } else {
              const diagnostic = reportDeskAcpFailure(input.workspaceId, "rotate_session", error);
              sendJson(res, 409, { error: "rotate_unconfirmed", supportRef: diagnostic.supportRef });
            }
            return true;
          }
          if (!ownerCurrent()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
          const session = asObject(asObject(result).session);
          if (asObject(result).command !== "rotate" || session.state !== "fresh_on_next_run" || session.provider !== provider) {
            sendJson(res, 409, { error: "rotate_unconfirmed" }); return true;
          }
          sendJson(res, 200, { text: "Next Run starts a fresh session", session: { state: "fresh_on_next_run", provider } });
          return true;
        }
        const commandClient = command === "stop" || command === "reset" ? attachment.client : attachment.controlClient;
        const requestParams = {
          sessionId, cwd: attachment.cwd, command,
          ...(targetProvider !== undefined ? { provider: targetProvider } : {}),
          ...(typeof args.argument === "string" ? { argument: args.argument } : {}),
          ...(typeof args.select === "string" ? { select: args.select } : {}),
          ...(typeof args.confirm === "boolean" ? { confirm: args.confirm } : {}),
        };
        const choiceAuthority = () => ownerCurrent() && options.hasCurrentRuntime(input.workspaceId, attachment);
        let result: Record<string, unknown>;
        let choiceContext: DeskChoiceContext | undefined;
        if (targetProvider !== undefined) {
          if (!choiceAuthority()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
          try {
            result = await dispatchGuard.run(() => {
              if (!choiceAuthority()) throw new Error("Provider choice attachment no longer authorized");
            }, () => commandClient.request<Record<string, unknown>>("_agent-bridge/commands/run", requestParams));
          } catch (error) {
            if (!choiceAuthority()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
            if (deskAcpDiagnosticCode(error) === "acp_contract_unavailable") {
              sendJson(res, 501, { error: "provider_choice_reads_unsupported" }); return true;
            }
            throw error;
          }
          if (!choiceAuthority()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
          const context = asObject(result.choiceContext);
          const model = context.model;
          const observedAt = context.observedAt;
          const validModel = model === null || (typeof model === "string" && model.length > 0);
          const validOptions = Array.isArray(result.options) && result.options.every((option: unknown) => {
            const value = asObject(option);
            return typeof value.label === "string" && typeof value.token === "string" && value.token.length > 0
              && typeof value.selected === "boolean"
              && (value.displayName === undefined || typeof value.displayName === "string")
              && (value.group === undefined || typeof value.group === "string")
              && (value.tier === undefined || value.tier === "free" || value.tier === "paid")
              && (value.router === undefined || typeof value.router === "boolean");
          });
          const observed = context.status === "observed" && typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt > 0
            && (command !== "effort" || typeof model === "string") && Array.isArray(result.options) && result.options.length > 0;
          const unavailable = context.status === "unavailable" && observedAt === null && Array.isArray(result.options) && result.options.length === 0;
          if (context.provider !== targetProvider || !validModel || !validOptions || (!observed && !unavailable)) {
            sendJson(res, 502, { error: "invalid_provider_choice_observation" }); return true;
          }
          choiceContext = { provider: targetProvider, model: model as string | null, status: observed ? "observed" : "unavailable",
            observedAt: observed ? observedAt as number : null };
        } else result = await commandClient.request<Record<string, unknown>>("_agent-bridge/commands/run", requestParams);
        // Sensor observations use the existing authenticated ACP control path, not an AI Run.
        // A configured external sensor may be asynchronous: revalidate owner and runtime before disclosure.
        if (command === "sensors" && (!ownerCurrent()
          || !options.hasCurrentRuntime(input.workspaceId))) {
          sendJson(res, 401, { error: "session_revoked" }); return true;
        }
        if (command === "sensors" && result.sensorReports !== undefined && !validDeskSensorReports(result.sensorReports)) {
          sendJson(res, 502, { error: "invalid_sensor_report" }); return true;
        }
        if (!ownerCurrent() || !options.hasCurrentRuntime(input.workspaceId, attachment)) { sendJson(res, 401, { error: "session_revoked" }); return true; }
        sendJson(res, 200, { text: typeof result.text === "string" ? result.text : "", options: Array.isArray(result.options) ? result.options : [], ...(choiceContext ? { choiceContext } : {}), ...(typeof result.effectiveValue === "string" ? { effectiveValue: result.effectiveValue } : {}), ...(command === "sensors" && result.sensorReports !== undefined ? { sensorReports: result.sensorReports } : {}) });
        return true;
      }
      if (req.method === "POST" && action === "prompt") {
        const operationId = req.headers["idempotency-key"];
        if (typeof operationId !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(operationId)) { reportPromptAdmission("failure"); sendJson(res, 400, { error: "idempotency_key_required" }); return true; }
        const runtimeCurrent = () => options.hasCurrentRuntime(input.workspaceId, attachment);
        const promptAuthority = () => ownerCurrent() && runtimeCurrent();
        const promptAuthorityLost = new Error("session_revoked");
        const assertPromptAuthority = () => { if (!promptAuthority()) throw promptAuthorityLost; };
        if (!promptAuthority()) { reportPromptAdmission("failure"); sendJson(res, 401, { error: "session_revoked" }); return true; }
        const session = sessionKey(input.workspaceId, sessionId);
        const key = eventKey(input.workspaceId, sessionId, operationId);
        const existing = eventStates.get(key);
        if (existing) {
          try { await existing.admission.promise; }
          catch (error) {
            const statusCode = typeof (error as { statusCode?: unknown }).statusCode === "number" ? (error as { statusCode: number }).statusCode : 503;
            sendJson(res, statusCode, { error: error instanceof Error ? error.message : "request_failed" });
            return true;
          }
          // An uncertain transport loss can retire this state while admission is awaited.
          if (eventStates.get(key) !== existing) {
            sendJson(res, 409, { error: "prompt_already_accepted_refresh_history" }); return true;
          }
          // The operation ID is already owned; a changed reply target is a conflict, never another Run.
          try {
            const repeated = await parsePrompt(req, hostPrompt);
            if (repeated.replyTarget !== existing.replyTarget) { sendJson(res, 409, { error: "prompt_already_accepted_refresh_history" }); return true; }
          } catch { sendJson(res, 400, { error: "invalid_prompt" }); return true; }
          subscribe(req, res, existing, 0, () => promptAuthority() && existing.runtimeCurrent());
          return true;
        }
        // Host durable keys survive HTTP-server restarts; never submit an accepted key a second time.
        // Clients recover the actual result from Bridge's retained transcript/status.
        if (promptAdmissionFence?.hasAdmission(sessionId, operationId)) {
          reportPromptAdmission("failure");
          sendJson(res, 409, { error: "prompt_already_accepted_refresh_history" }); return true;
        }
        if (admission.mode === "core" && (!attachment.controlClient.busyMessages || !attachment.controlClient.historyPages)) {
          reportPromptAdmission("failure"); sendJson(res, 503, { error: "desk_core_receipt_unavailable" }); return true;
        }
        if (blocksDeferredCapacity(currentStatus)) {
          reportPromptAdmission("failure");
          sendJson(res, 409, { error: "workstream_waiting_for_capacity" }); return true;
        }
        if (statusName(currentStatus.state) === "running" && !attachment.controlClient.busyMessages) {
          // Older workspaces only support the pre-existing interrupt header.
          // Newer Bridge releases own admission and cross-process cancellation.
          const interrupting = req.headers["x-desk-busy-mode"] === "interrupt";
          const owned = activeRuns.get(session);
          if (!interrupting || !owned) {
            reportPromptAdmission("failure");
            sendJson(res, 409, { error: interrupting ? "detached_run_cancel_unavailable" : "workstream_run_in_progress_reconnect" }); return true;
          }
          try { await dispatchGuard.run(assertPromptAuthority, () => attachment.client.cancel(sessionId)); }
          catch (error) { reportPromptAdmission("failure"); sendJson(res, error === promptAuthorityLost ? 401 : 409, { error: error === promptAuthorityLost ? "session_revoked" : "interrupt_unconfirmed" }); return true; }
          for (let waited = 0; activeRuns.get(session) === owned && waited < 30_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
          if (activeRuns.get(session) === owned) { reportPromptAdmission("failure"); sendJson(res, 409, { error: "interrupt_unconfirmed" }); return true; }
        }
        const activeOperation = attachment.controlClient.busyMessages ? undefined : activeRuns.get(session);
        const activeState = activeOperation ? eventStates.get(eventKey(input.workspaceId, sessionId, activeOperation)) : undefined;
        if (activeState && !activeState.complete && activeOperation !== operationId) { reportPromptAdmission("failure"); sendJson(res, 409, { error: "workstream_run_in_progress" }); return true; }
        for (const [oldKey, oldState] of eventStates) {
          if (oldState.complete && Date.now() - oldState.touchedAt > 30 * 60_000) {
            eventStates.delete(oldKey);
            const oldSessionKey = sessionKey(input.workspaceId, oldState.sessionId);
            if (activeRuns.get(oldSessionKey) === oldState.operationId) activeRuns.delete(oldSessionKey);
          }
        }
        if (eventStates.size >= 500) { reportPromptAdmission("failure"); sendJson(res, 503, { error: "desk_run_capacity_reached" }); return true; }
        const eventState: EventState = { seq: Date.now() * 1_000, operationId, sessionId, events: [], activeApprovals: new Map(), latestMessages: new Map(), complete: false, touchedAt: Date.now(), listeners: new Map(), admission: createAdmission(), runtimeCurrent };
        eventStates.set(key, eventState);
        activeRuns.set(session, operationId);
        const rejectAdmission = (statusCode: number, code: string, supportRef?: string, diagnosticCode?: DeskAcpDiagnosticCode) => {
          reportPromptAdmission("failure");
          if (eventStates.get(key) === eventState) eventStates.delete(key);
          if (activeRuns.get(session) === operationId) activeRuns.delete(session);
          eventState.admission.reject(Object.assign(new Error(code), { statusCode }));
          sendJson(res, statusCode, { error: code, ...(supportRef ? { supportRef } : {}), ...(diagnosticCode ? { diagnosticCode } : {}) });
        };
        let prompt: ParsedDeskPrompt;
        try { prompt = await parsePrompt(req, hostPrompt); }
        catch (error) {
          const message = error instanceof Error ? error.message : "invalid_prompt";
          rejectAdmission(400, message.includes("invalid") || message.includes("unsupported") || message.includes("too_large") ? message : "invalid_prompt");
          return true;
        }
        if (!promptAuthority()) { rejectAdmission(401, "session_revoked"); return true; }
        eventState.replyTarget = prompt.replyTarget;
        if (prompt.replyTarget && !attachment.controlClient.replyReferences) {
          rejectAdmission(409, "reply_reference_unavailable"); return true;
        }
        // Host preparation happens only for a parsed, explicit host field.
        // Its resource is transient ACP context, never a visible user bubble.
        let hostResource: DeskHostPromptResource | undefined;
        if (prompt.hostValue !== undefined) {
          const prepared = hostPrompt?.prepare(sessionId, prompt.hostValue, prompt.files.length);
          if (!prepared) { rejectAdmission(400, "invalid_prompt"); return true; }
          if (!prepared.ok) { rejectAdmission(prepared.status, prepared.error); return true; }
          hostResource = prepared.resource;
        }
        let statusResult: { status: BridgeStatus };
        try { statusResult = await attachment.controlClient.request<{ status: BridgeStatus }>("_agent-bridge/workstreams/status", { sessionId, cwd: attachment.cwd }); }
        catch (error) {
          const diagnostic = reportDeskAcpFailure(input.workspaceId, "prompt_preflight", error);
          rejectAdmission(503, "workspace_acp_unavailable", diagnostic.supportRef, diagnostic.diagnosticCode);
          return true;
        }
        if (!promptAuthority()) { rejectAdmission(401, "session_revoked"); return true; }
        if (blocksDeferredCapacity(statusResult.status)) { rejectAdmission(409, "workstream_waiting_for_capacity"); return true; }
        // Also covers an empty Workstream created before subscription authentication.
        let providerStatus: BridgeStatus;
        try { providerStatus = await dispatchGuard.run(assertPromptAuthority, () => ensureInitialProvider(attachment, sessionId, providerAccess, statusResult.status)); }
        catch (error) {
          if (error === promptAuthorityLost) { rejectAdmission(401, "session_revoked"); return true; }
          const diagnostic = reportDeskAcpFailure(input.workspaceId, "prompt_preflight", error);
          rejectAdmission(503, "workspace_acp_unavailable", diagnostic.supportRef, diagnostic.diagnosticCode);
          return true;
        }
        const active = providerStatus.nextProvider ?? providerStatus.selectedProvider;
        const revisions = providerRevisions(input.workspaceId);
        // A selected head may have expired while an available fallback remains eligible.
        const refused = providerAccess.refusal(active);
        if (refused) { rejectAdmission(refused === "provider_not_qualified" ? 403 : 409, refused); return true; }
        if (!prompt.text.trim() && !prompt.files.length) { rejectAdmission(400, "empty_prompt"); return true; }
        // New Bridge pages provide an absolute durable ordinal. Older Bridge releases
        // retain the unmodified ACP replay-relative admission path.
        let turnIndex = 0;
        let displayTurnIndex = 0;
        const pagedHistory = attachment.controlClient.historyPages;
        if (pagedHistory) {
          try {
            const page = await attachment.controlClient.request<{ turnCount: number }>(
              "_agent-bridge/workstreams/history_page", { sessionId, cwd: attachment.cwd },
            );
            if (!Number.isSafeInteger(page.turnCount) || page.turnCount < 0) throw new Error("invalid_history_turn_count");
            displayTurnIndex = page.turnCount;
          } catch (error) {
            if (deskAcpDiagnosticCode(error) === "workspace_rollout_in_progress") {
              const diagnostic = reportDeskAcpFailure(input.workspaceId, "prompt_preflight", error);
              rejectAdmission(503, "workspace_acp_unavailable", diagnostic.supportRef, diagnostic.diagnosticCode);
              return true;
            }
            rejectAdmission(503, "workspace_history_unavailable"); return true;
          }
        } else {
          const previousTurns: DeskAcpUpdate[] = [];
          try { await attachment.controlClient.loadSession(sessionId, attachment.cwd, (update) => previousTurns.push(update)); }
          catch (error) {
            if (deskAcpDiagnosticCode(error) === "workspace_rollout_in_progress") {
              const diagnostic = reportDeskAcpFailure(input.workspaceId, "prompt_preflight", error);
              rejectAdmission(503, "workspace_acp_unavailable", diagnostic.supportRef, diagnostic.diagnosticCode);
              return true;
            }
            rejectAdmission(503, "workspace_history_unavailable"); return true;
          }
          turnIndex = previousTurns.filter((update) => asObject(update.update).sessionUpdate === "user_message_chunk").length;
          displayTurnIndex = turnIndex;
        }
        // Parsing, provider preparation and history awaited an external peer.
        // Recheck the exact attachment and current owner before the durable CAS.
        if (!promptAuthority()) { rejectAdmission(401, "session_revoked"); return true; }
        try {
          if (promptAdmissionFence && !promptAdmissionFence.reserve(sessionId, operationId)) {
            rejectAdmission(409, "prompt_already_accepted_refresh_history"); return true;
          }
        } catch {
          rejectAdmission(503, "desk_admission_unavailable");
          return true;
        }
        eventState.admission.admit();
        reportPromptAdmission("success");
        const promptAdmittedAt = performance.now();
        let firstAssistantRecorded = false;
        const reportFirstAssistant = (outcome: "success" | "failure") => {
          if (firstAssistantRecorded) return;
          firstAssistantRecorded = true;
          recordDeskLatency(options.logInfo, { workspaceId: input.workspaceId, stage: "prompt_admission_to_first_assistant", durationMs: Math.max(0, Math.round(performance.now() - promptAdmittedAt)), channel: "prompt", cold: promptChannelCold, outcome }, true);
        };
        // Observational, restricted trace: ids and phase timings only, never
        // prompt text, stderr or request bodies. An unobserved acceptance is unknown.
        const trace: { connectionId?: string; acceptedRunId?: string; acceptedObserved: boolean; acceptedMs?: number; firstAssistantMs?: number; firstActivityMs?: number; outcome: string } = { acceptedObserved: false, outcome: "unknown" };
        const sinceAdmission = () => Math.max(0, Math.round(performance.now() - promptAdmittedAt));
        const runEvents = eventState;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
        });
        runEvents.listeners.set(res, { deltas: acceptsDeltas(req), authorized: promptAuthority });
        publish(runEvents, { type: "status", status: "running" });
        const ids = new Map<string, string>();
        const liveMessages = new Map<string, { id: string; role: string; text: string; createdAt: string; state?: "pending" | "complete" | "failed" }>();
        const liveListener = (update: DeskAcpUpdate) => {
          if (update.sessionId !== sessionId) return;
          const data = asObject(update.update);
          const meta = asObject(data._meta);
          // Only Bridge-owned empty, allowlisted metadata can reach Desk as a
          // provider-switch notice. Unknown markers are never assistant messages.
          if (Object.hasOwn(meta, "agent-bridge/provider-fallback")) {
            const marker = asObject(meta["agent-bridge/provider-fallback"]);
            const fromProvider = marker.fromProvider;
            const toProvider = marker.toProvider;
            const reason = marker.reason;
            const providers = ["codex", "claude", "grok", "antigravity", "cursor", "opencode"];
            const reasons = ["capacity", "auth_required", "provider_stall", "provider_unavailable", "provider_transport_failure"];
            if (data.sessionUpdate === "agent_message_chunk"
              && asObject(data.content).type === "text" && asObject(data.content).text === ""
              && typeof fromProvider === "string" && providers.includes(fromProvider)
              && typeof toProvider === "string" && providers.includes(toProvider) && toProvider !== fromProvider
              && typeof reason === "string" && reasons.includes(reason)) {
              publish(runEvents, { type: "provider_fallback", fromProvider, toProvider, reason });
            }
            return;
          }
          // Bridge-owned, empty, presentation-only interim commentary. It is live-only
          // (never retained, replayed or merged with the answer) and re-bounded here.
          if (Object.hasOwn(meta, "agent-bridge/interim-commentary")) {
            const marker = asObject(meta["agent-bridge/interim-commentary"]);
            if (data.sessionUpdate === "agent_message_chunk"
              && asObject(data.content).type === "text" && asObject(data.content).text === "") {
              if (marker.clear === 1) publish(runEvents, { type: "commentary_clear" });
              else {
                const text = typeof marker.text === "string" ? boundedCommentary(marker.text) : null;
                if (text && typeof marker.id === "string" && /^[1-9]\d{0,2}$/.test(marker.id)) {
                  trace.firstActivityMs ??= sinceAdmission();
                  publish(runEvents, { type: "commentary", key: marker.id, text });
                }
              }
            }
            return;
          }
          // A Bridge-owned empty chunk transports the operation-specific durable
          // receipt, never assistant content. Discard invalid or mismatched markers.
          if (Object.hasOwn(meta, "agent-bridge/prompt-accepted")) {
            const accepted = asObject(meta["agent-bridge/prompt-accepted"]);
            if (data.sessionUpdate === "agent_message_chunk"
              && asObject(data.content).type === "text" && asObject(data.content).text === ""
              && accepted.requestId === operationId && typeof accepted.runId === "string" && accepted.runId.length > 0) {
              if (!trace.acceptedObserved) {
                trace.acceptedObserved = true;
                trace.acceptedMs = sinceAdmission();
                if (/^[A-Za-z0-9._:-]{1,128}$/.test(accepted.runId)) trace.acceptedRunId = accepted.runId;
              }
              publish(runEvents, { type: "status", status: "running", queueAccepted: true });
            }
            return;
          }
          // A retried or cancelled provider attempt invalidates only the
          // transient answer. The authoritative retained history is unchanged.
          if (data.sessionUpdate === "agent_message_chunk"
            && asObject(data._meta)["agent-bridge/preview-reset"] === 1
            && asObject(data.content).text === "") {
            const id = `${sessionId}:assistant:${displayTurnIndex}`;
            const previous = liveMessages.get(id);
            if (previous) {
              const cleared = { ...previous, text: "" };
              liveMessages.set(id, cleared);
              publish(runEvents, { type: "message", message: cleared });
            }
            return;
          }
          if (data.sessionUpdate === "tool_call") trace.firstActivityMs ??= sinceAdmission();
          // Raw provider tool/plan updates and unverified user echoes are hidden
          // in Desk. Retained history and the firstActivity trace remain unchanged.
          if (data.sessionUpdate !== "agent_message_chunk") return;
          const chunk = messageFromUpdate(update, new Date().toISOString(), ids, displayTurnIndex);
          if (!chunk || chunk.role !== "assistant") return;
          trace.firstAssistantMs ??= sinceAdmission(); reportFirstAssistant("success");
          const existing = liveMessages.get(chunk.id);
          const appendFrom = existing?.text.length ?? 0;
          const message = { ...chunk, createdAt: existing?.createdAt || chunk.createdAt, text: `${existing?.text || ""}${chunk.text}` };
          liveMessages.set(message.id, message);
          publish(runEvents, { type: "message", message }, { from: appendFrom, text: chunk.text });
        };
        const offPermission = attachment.client.onPermission((permission) => {
          if (permission.sessionId === sessionId) publish(runEvents, { type: "approval", permission });
        });
        let closed = false;
        const containmentCurrent = () => runtimeCurrent() && activeRuns.get(session) === operationId;
        const keepAlive = setInterval(() => {
          if (closed) return;
          const ownerAllowed = ownerCurrent();
          const originalRuntimeCurrent = runtimeCurrent();
          if (!ownerAllowed || !originalRuntimeCurrent) {
            closed = true;
            clearInterval(keepAlive);
            if (options.cancelOnOwnerRevocation) publish(runEvents, { type: "error", message: "Your session ended. Sign in again to continue." });
            else runEvents.listeners.delete(res);
            // Losing disclosure authority is not itself authority to Stop a
            // different runtime or operation. Preserve managed owner-revocation
            // containment only for the still-current original execution.
            if (options.cancelOnOwnerRevocation && !ownerAllowed && originalRuntimeCurrent && containmentCurrent()) {
              void dispatchGuard.run(() => {
                if (!containmentCurrent()) throw new Error("containment_authority_lost");
              }, () => attachment.client.cancel(sessionId)).catch(() => undefined);
            }
            res.end();
            return;
          }
          if (!res.destroyed) res.write(": keep-alive\n\n");
        }, 5_000);
        keepAlive.unref?.();
        res.once("close", () => { closed = true; clearInterval(keepAlive); runEvents.listeners.delete(res); });
        const blocks = (attachmentEnvelope: boolean) => [
          ...(prompt.text.trim() ? [{ type: "text" as const, text: prompt.text }] : []),
          ...prompt.files.map((file) => attachmentResource(file, attachmentEnvelope)),
          ...(hostResource ? [hostResource] : []),
        ];
        try {
          // The prompt peer may be cold even when control/preflight was warm.
          // Check authority after that peer initializes, just before the RPC is written.
          const result = await dispatchGuard.run(assertPromptAuthority, () => attachment.client.prompt(sessionId, blocks, operationId, liveListener, (id) => { trace.connectionId = id; }, prompt.replyTarget));
          trace.outcome = result.stopReason === "cancelled" ? "cancelled" : result.stopReason === "end_turn" ? "end_turn" : "other_stop";
          const receipt = asObject(asObject(result)._meta)["agent-bridge"];
          const receiptOutcome = asObject(receipt).outcome;
          if (attachment.client.busyMessages && ["queued", "steered", "running"].includes(String(receiptOutcome))) {
            trace.outcome = "busy_receipt";
            // ACP end_turn is not completion: its provider may
            // still execute after the HTTP receipt returns.
            const queueId = asObject(receipt).queueId;
            const runId = asObject(receipt).runId;
            const receiptIsValid = (receiptOutcome === "queued" && typeof queueId === "number" && Number.isSafeInteger(queueId) && queueId > 0)
              || (receiptOutcome === "steered" && typeof queueId === "number" && Number.isSafeInteger(queueId) && queueId > 0)
              || (receiptOutcome === "running" && (typeof runId === "string" || (typeof queueId === "number" && Number.isSafeInteger(queueId))));
            if (!receiptIsValid) {
              promptAdmissionFence?.finish(sessionId, operationId, "unknown");
              publish(runEvents, { type: "error", code: "prompt_outcome_unknown", message: "The Workstream accepted no verifiable completion receipt. Refresh its status; do not resubmit blindly." });
            } else {
              // A busy-message receipt means Bridge durably accepted or started this
              // exact idempotent request. ACP end_turn is not task completion.
              publish(runEvents, { type: "status", status: statusName(statusResult.status.state), queueAccepted: true });
            }
            publish(runEvents, { type: "complete" });
            if (!closed) res.end();
            return true;
          }
          const deferred = asObject(asObject(result)._meta)["agent-bridge"];
          if (result.stopReason === "end_turn" && asObject(deferred).outcome === "deferred") {
            trace.outcome = "deferred";
            // ACP v1 ends this request, not the underlying task. Never infer
            // successful completion from end_turn or an unverified _meta value.
            const deferredRunId = asObject(deferred).runId;
            // Deferred execution has no first response on this completed ACP request.
            const durable = await attachment.controlClient.request<{ status: BridgeStatus }>(
              "_agent-bridge/workstreams/status", { sessionId, cwd: attachment.cwd });
            if (typeof deferredRunId !== "string" || !deferredRunId ||
                durable.status.state !== "waiting" || durable.status.lastRun?.runId !== deferredRunId) {
              promptAdmissionFence?.finish(sessionId, operationId, "unknown");
              publish(runEvents, { type: "error", code: "prompt_outcome_unknown", message: "Deferred task status could not be verified. Refresh to inspect retained Workstream state; do not resubmit blindly." });
              publish(runEvents, { type: "complete" });
              if (!closed) res.end();
              return true;
            }
            // The accepted deferred task can resume inside the independent ACP
            // process; keep it restart-sensitive until durable status settles.
            publish(runEvents, { type: "status", status: "waiting", queueAccepted: true, capacityDeferred: true });
            publish(runEvents, { type: "complete" });
            if (!closed) res.end();
            return true;
          }
          if (!firstAssistantRecorded && result.stopReason !== "cancelled") reportFirstAssistant("failure");
          // Only the new retained turn is authoritative; live fragments can be provisional.
          let retainedAnswer = "";
          let retainedAssistantCompletedAt = "";
          let retainedAssistantReplyTarget: DeskReplyReference | undefined;
          let verifiedUser: { id: string; role: "user"; text: string; createdAt: string; state: "complete"; attachments?: DeskAttachment[]; replyTo?: DeskReplyReference } | null = null;
          let verifiedAnswer = false;
          let historyUnavailable = false;
          let historyOutcome = "read_error";
          let readErrors = 0;
          let incompleteReads = 0;
          let foundUser = false;
          let foundAssistant = false;
          let failureCode: DeskAcpDiagnosticCode | undefined;
          if (result.stopReason === "end_turn") {
            const startedAt = performance.now();
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                retainedAnswer = "";
                retainedAssistantCompletedAt = "";
                retainedAssistantReplyTarget = undefined;
                verifiedUser = null;
                verifiedAnswer = false;
                foundUser = false;
                foundAssistant = false;
                if (pagedHistory) {
                  const page = await attachment.controlClient.request<{
                    messages: Array<{ id: string; role: string; text: string; createdAt?: string; operationId?: string; collaborationOrigin?: CollaborationPromptOrigin; attachments?: unknown; replyTarget?: unknown; replyTo?: unknown }>;
                  }>("_agent-bridge/workstreams/history_page", { sessionId, cwd: attachment.cwd });
                  const expectedUser = `${sessionId}:user:${displayTurnIndex}`;
                  const expectedAssistant = `${sessionId}:assistant:${displayTurnIndex}`;
                  const savedUser = page.messages.find((message) => message.id === expectedUser && message.role === "user");
                  const savedAssistant = page.messages.find((message) =>
                    message.id === expectedAssistant && message.role === "assistant");
                  foundUser = Boolean(savedUser);
                  foundAssistant = Boolean(savedAssistant);
                  // Newer Bridge releases identify the operation; older history pages
                  // still use the absolute session/turn ordinal contract.
                  if (!savedUser) historyOutcome = "expected_user_missing";
                  else if (savedUser.collaborationOrigin || (savedUser.operationId && savedUser.operationId !== operationId)) historyOutcome = "operation_mismatch";
                  else if (prompt.replyTarget && (savedUser.operationId !== operationId || readDeskReplyReference(savedUser.replyTo)?.id !== prompt.replyTarget)) historyOutcome = "reply_reference_mismatch";
                  else {
                    verifiedUser = { id: expectedUser, role: "user", text: savedUser.text,
                      createdAt: savedUser.createdAt || new Date().toISOString(), state: "complete",
                      ...projectedAttachments(savedUser.role, savedUser.attachments), ...projectedReplyFields(savedUser.role, undefined, savedUser.replyTo) };
                    if (!savedAssistant?.text) historyOutcome = "expected_assistant_missing";
                    else {
                      retainedAnswer = savedAssistant.text;
                      retainedAssistantCompletedAt = savedAssistant.createdAt || "";
                      retainedAssistantReplyTarget = attachment.controlClient.replyReferences ? readDeskReplyReference(savedAssistant.replyTarget) : undefined;
                      verifiedAnswer = true;
                      historyOutcome = "verified";
                    }
                  }
                  historyUnavailable = !verifiedAnswer;
                  if (!verifiedAnswer) incompleteReads++;
                } else {
                  const retained: DeskAcpUpdate[] = [];
                  await attachment.controlClient.loadSession(sessionId, attachment.cwd, (update) => retained.push(update));
                  let retainedTurn = -1;
                  for (const update of retained) {
                    const data = asObject(update.update);
                    if (data.sessionUpdate === "user_message_chunk") {
                      retainedTurn += 1;
                      if (retainedTurn === turnIndex) verifiedUser = { id: `${sessionId}:user:${displayTurnIndex}`,
                        role: "user", text: String(asObject(data.content).text || ""), createdAt: new Date().toISOString(), state: "complete" };
                    } else if (retainedTurn === turnIndex && data.sessionUpdate === "agent_message_chunk") {
                      retainedAnswer += String(asObject(data.content).text || "");
                    }
                  }
                  verifiedAnswer = retainedTurn >= turnIndex && retainedAnswer.length > 0;
                  historyOutcome = verifiedAnswer ? "verified" : "expected_assistant_missing";
                  historyUnavailable = false;
                }
                if (verifiedAnswer || !pagedHistory) break;
                // Reuse #1639's second bounded readback, including when the
                // first successful page is stale rather than throwing.
                if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 75));
              } catch (error) {
                readErrors++;
                failureCode = deskAcpDiagnosticCode(error);
                historyOutcome = "read_error";
                historyUnavailable = true;
                verifiedUser = null;
                verifiedAnswer = false;
                retainedAnswer = "";
              }
            }
            console.log(JSON.stringify({
              event: "desk_final_history_reconciliation", workspaceId: input.workspaceId,
              workstreamId: sessionId, operationId, expectedOrdinal: displayTurnIndex,
              outcome: historyOutcome, foundUser, foundAssistant, readErrors, incompleteReads,
              ...(failureCode ? { failureCode } : {}),
              elapsedMs: Math.round(performance.now() - startedAt),
            }));
          }
          if (verifiedUser) publish(runEvents, { type: "message", message: verifiedUser, verifiedUser: true });
          const lastAssistant = [...liveMessages.values()].reverse().find((message) => message.role === "assistant");
          const generated = result.stopReason === "end_turn"
            ? await artifactsFor(attachment, sessionId).catch(() => [] as DeskArtifact[])
            : [];
          const attached = generated.filter((artifact) => artifact.turnIndex === displayTurnIndex && artifact.availability === undefined
            && Date.parse(artifact.expiresAt) > Date.now());
          const currentRunArtifact = attached.some(artifact => !trace.acceptedRunId || artifact.runId === trace.acceptedRunId);
          const verifiedResult = verifiedAnswer || (result.stopReason === "end_turn" && verifiedUser !== null && currentRunArtifact);
          if (verifiedResult) {
            publish(runEvents, { type: "message", message: {
              id: `${sessionId}:assistant:${displayTurnIndex}`, role: "assistant", text: retainedAnswer,
              createdAt: retainedAssistantCompletedAt || new Date().toISOString(), state: "complete",
              ...(attached.length ? { artifacts: attached } : {}),
              ...(retainedAssistantReplyTarget ? { replyTarget: retainedAssistantReplyTarget } : {}),
            } });
          } else if (lastAssistant && !historyUnavailable) {
            publish(runEvents, { type: "message", message: { ...lastAssistant, state: result.stopReason === "cancelled" ? "cancelled" : "failed" } });
          }
          const terminalStatus = result.stopReason === "cancelled" ? "cancelled" : verifiedResult ? "idle" : historyUnavailable ? "attention" : "failed";
          promptAdmissionFence?.finish(sessionId, operationId,
            result.stopReason === "cancelled" ? "cancelled" : verifiedResult ? "done" : "unknown");
          publish(runEvents, { type: "status", status: terminalStatus });
          if (result.stopReason !== "cancelled" && !verifiedResult) {
            publish(runEvents, { type: "error", code: historyUnavailable ? "history_unavailable" : "prompt_outcome_unknown", message: historyUnavailable
              ? historyOutcome === "read_error"
                ? "The Run ended, but its history is temporarily unavailable. Refresh to inspect the retained history; do not retry blindly."
                : "The Run ended, but its retained answer could not yet be verified. Refresh to inspect the retained history; do not retry blindly."
              : "The Run ended, but no final answer for this turn could be verified. Refresh to inspect the retained history; do not retry blindly." });
          }
          publish(runEvents, { type: "complete" });
          if (!closed) res.end();
        } catch (error) {
          // The ACP request or its outcome readback can fail independently
          // of the Bridge Run. Preserve provider authentication on transport loss.
          const dispatchRevoked = error === promptAuthorityLost;
          if (!dispatchRevoked) noteProviderFailure(input.workspaceId, revisions, error);
          reportFirstAssistant("failure");
          trace.connectionId ??= deskAcpConnectionId(error);
          trace.outcome = dispatchRevoked ? "session_revoked" : deskAcpDiagnosticCode(error);
          const failureCode = deskAcpDiagnosticCode(error);
          const replyRefused = failureCode === "acp_reply_reference_unavailable" && prompt.replyTarget && !trace.acceptedObserved;
          promptAdmissionFence?.finish(sessionId, operationId, replyRefused ? "failed" : "unknown");
          if (replyRefused) {
            publish(runEvents, { type: "error", code: "reply_reference_unavailable", message: "This earlier reply is no longer available. Choose another reply or remove the quote; your draft is preserved." });
            publish(runEvents, { type: "complete" });
            if (!closed) res.end();
            return true;
          }
          if (dispatchRevoked || ["acp_process_closed", "acp_transport_failed", "acp_request_timeout", "ssh_transport_failed", "acp_initialize_timeout"].includes(failureCode)) {
            // No terminal SSE event: the browser already reconciles an incomplete
            // stream against authoritative Bridge status/history. Retire the live
            // replay state, but retain the durable admission to prevent resubmission.
            if (!dispatchRevoked) reportDeskAcpFailure(input.workspaceId, "prompt_transport", error);
            if (eventStates.get(key) === runEvents) eventStates.delete(key);
            for (const listener of runEvents.listeners.keys()) listener.end();
            runEvents.listeners.clear();
            return true;
          }
          const lastAssistant = [...liveMessages.values()].reverse().find((message) => message.role === "assistant");
          if (lastAssistant) publish(runEvents, { type: "message", message: { ...lastAssistant, state: "failed" } });
          publish(runEvents, { type: "status", status: "failed" });
          const quotaFailures = deskAcpTerminalProviderQuota(error);
          const quotaMessage = quotaFailures?.map(({ provider, reason, resetHint }) => reason === "provider_quota"
            ? `${providerAccess.label(provider)} reached its usage limit${resetHint ? ` (reported reset: ${resetHint})` : ""}.`
            : `${providerAccess.label(provider)} needs to be reconnected.`).join(" ");
          // Only an explicit refusal proves Bridge did not take the prompt.
          publish(runEvents, quotaMessage
            ? { type: "error", code: "prompt_outcome_unknown", message: `${quotaMessage} Check the Workstream for partial results before trying again.` }
            : failureCode === "acp_execution_busy"
            ? { type: "error", message: "All agents are currently busy. Try again in a moment." }
            : failureCode === "acp_workspace_busy"
              ? { type: "error", message: "Another Workstream is using this workspace's repository. Try again when it finishes." }
              : failureCode === "provider_not_configured"
                ? { type: "error", message: "The task could not be completed. Check the Workstream and try again." }
                : { type: "error", code: "prompt_outcome_unknown", message: "The task could not be confirmed. Check the Workstream before sending again." });
          publish(runEvents, { type: "complete" });
          if (!closed) res.end();
        } finally {
          options.logInfo("desk_prompt_trace", {
            workspaceId: input.workspaceId, workstreamId: sessionId, operationId,
            ...(trace.connectionId ? { connectionId: trace.connectionId } : {}),
            phase: trace.acceptedObserved ? "accepted" : trace.connectionId && trace.outcome !== "session_revoked" ? "dispatched" : "pre_dispatch",
            acceptance: trace.acceptedObserved ? "observed" : trace.outcome === "acp_reply_reference_unavailable" && prompt.replyTarget ? "refused" : "unknown",
            ...(trace.acceptedRunId ? { runId: trace.acceptedRunId } : {}),
            ...(trace.acceptedMs !== undefined ? { acceptedMs: trace.acceptedMs } : {}),
            ...(trace.firstActivityMs !== undefined ? { firstActivityMs: trace.firstActivityMs } : {}),
            ...(trace.firstAssistantMs !== undefined ? { firstAssistantMs: trace.firstAssistantMs } : {}),
            outcome: trace.outcome, terminalMs: sinceAdmission(),
          });
          clearInterval(keepAlive); offPermission();
          if (activeRuns.get(session) === operationId) activeRuns.delete(session);
        }
        return true;
      }
      if (req.method === "POST" && action === "permission") {
        const body = await readJson(req);
        // The decision belongs to the original pending permission/attachment.
        // Revalidate current authority after the body read before consuming it.
        if (!ownerCurrent() || !options.hasCurrentRuntime(input.workspaceId, attachment)) {
          sendJson(res, 401, { error: "session_revoked" }); return true;
        }
        const decision = typeof body.optionId === "string" ? body.optionId : null;
        if (typeof body.id !== "string" || !attachment.client.respondPermission(sessionId, body.id, decision)) {
          sendJson(res, 404, { error: "permission_request_expired" }); return true;
        }
        const operationId = activeRuns.get(sessionKey(input.workspaceId, sessionId));
        const state = operationId ? eventStates.get(eventKey(input.workspaceId, sessionId, operationId)) : undefined;
        if (state) publish(state, { type: "approval_resolved", permissionId: body.id });
        sendNoContent(res); return true;
      }
      if (req.method === "GET" && action === "events") {
        if (statusName(currentStatus.state) !== "running") { sendJson(res, 409, { error: "workstream_not_running" }); return true; }
        const url = new URL(req.url || "/", "http://localhost");
        const after = Number(url.searchParams.get("after") || 0);
        if (!Number.isSafeInteger(after) || after < 0) { sendJson(res, 400, { error: "invalid_event_cursor" }); return true; }
        const operationId = activeRuns.get(sessionKey(input.workspaceId, sessionId));
        const state = operationId ? eventStates.get(eventKey(input.workspaceId, sessionId, operationId)) : undefined;
        if (!state) { sendJson(res, 409, { error: "stream_resume_unavailable" }); return true; }
        subscribe(req, res, state, after, () => ownerCurrent()
          && options.hasCurrentRuntime(input.workspaceId, attachment) && state.runtimeCurrent());
        return true;
      }
      sendJson(res, 405, { error: "Method Not Allowed" });
      return true;
    } catch (error) {
      reportPromptAdmission("failure");
      const message = error instanceof Error ? error.message : "request_failed";
      if (!ownerCurrent()) { sendJson(res, 401, { error: "session_revoked" }); return true; }
      const status = message.includes("invalid") || message.includes("unsupported") ? 400 : 503;
      const diagnostic = status === 400 ? undefined : reportDeskAcpFailure(input.workspaceId, "workstream_request", error);
      sendJson(res, status, { error: status === 400 ? message : "workspace_acp_unavailable", ...(diagnostic || {}) });
      return true;
    }
  };

  return { handle, attachment: getAttachment, createWorkstream, admitPrompt, noteProviderFailure, isCurrentWorkstreamRun, close: options.close };
}
