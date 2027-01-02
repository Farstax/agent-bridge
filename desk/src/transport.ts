import type { DeskScheduleAction, DeskCommand, DeskCommandResult, DeskRequestEvidence, DeskSnapshot, DeskStreamEvent, Provider, Workstream } from "./types";

type DeskErrorDetail = { error?: string; status?: string; supportRef?: string; diagnosticCode?: string };

const DESK_ERROR_TEXT: Record<string, string> = {
  schedule_unavailable: "Schedule management is unavailable for this workspace.",
  schedule_changed: "The schedule changed or is no longer awaiting execution. Refresh before retrying.",
  archive_schedule_changed: "Archive was not completed. Some schedules may already have been paused or cancelled; refresh before retrying.",
  stop_unconfirmed: "Stop is pending. Bridge has not confirmed that the Run and queued work have stopped.",
  rotate_provider_changed: "The selected provider changed. Check the Workstream and confirm Rotate again.",
  rotate_pending_continuation: "A continuation still needs this session. Let it finish before rotating.",
  rotate_run_active: "Stop or finish the current Run before rotating.",
  rotate_unconfirmed: "Rotation could not be confirmed. Check the Workstream before trying again.",
  stop_unavailable: "Stop could not be confirmed. Refresh the Workstream status before retrying.",
  provider_auth_required: "Your AI subscription needs signing in again before a new Run can start.",
  provider_not_qualified: "This provider is not selected for Desk in workspace settings.",
  provider_not_configured: "This provider is not enabled for this workspace.",
  workstream_waiting_for_capacity: "The Workstream is waiting. Stop or finish the current task before sending another message.",
  desk_not_ready: "Finish workspace setup to start new work. Existing conversations remain readable.",
  desk_readiness_unavailable: "Workspace status is temporarily unavailable.",
  voice_transcription_unavailable: "Voice transcription is unavailable in this workspace. The Agent Bridge release or local speech component may need repair. You can still send typed messages.",
  acp_execution_busy: "All agents are currently busy. Try again in a moment.",
  acp_workspace_busy: "Another Workstream is using this workspace's repository. Try again when it finishes.",
  workspace_rollout_in_progress: "Workspace update is blocking the connection. Reconnecting automatically.",
  invalid_file_count: "Too many attachments. Add at most 16 files per message.",
  invalid_part_count: "Too many attachments. Add at most 16 files per message.",
  attachment_too_large: "Attachments exceed 16 MiB per file or 32 MiB combined. Remove or split files and retry.",
  unsupported_attachment: "One or more attached file types are not supported. Remove them and retry.",
  invalid_field_count: "This upload could not be accepted. Remove and reattach the files before retrying.",
};

function describeDeskFailure(detail: DeskErrorDetail, fallback: string): string {
  const diagnostic = detail.diagnosticCode === "node_runtime_unavailable"
    ? "The workspace agent runtime could not start."
    : detail.diagnosticCode === "workspace_rollout_in_progress"
      ? DESK_ERROR_TEXT.workspace_rollout_in_progress
      : detail.diagnosticCode === "workspace_acp_failure"
        ? "The workspace connection could not be established."
        : detail.diagnosticCode === "acp_execution_busy" || detail.diagnosticCode === "acp_workspace_busy"
          ? DESK_ERROR_TEXT[detail.diagnosticCode]
        : (detail.error && DESK_ERROR_TEXT[detail.error]) || detail.error || fallback;
  const support = typeof detail.supportRef === "string" && /^ref_[0-9a-f]{8}$/.test(detail.supportRef)
    ? ` Support reference: ${detail.supportRef}.`
    : "";
  return `${diagnostic}${support}`;
}

/** Browser-facing transport boundary. Native shells can supply the same contract. */
export interface DeskHistoryPage {
  status: Workstream["status"];
  messages: Workstream["messages"];
  nextCursor: number | null;
  hasMore: boolean;
  turnCount?: number;
}

export interface DeskTransport {
  /** Lightweight Workstream list and status; transcripts are not included. */
  snapshot(includeArchived?: boolean): Promise<DeskSnapshot>;
  /** A host with bounded Core receipt retention can provide exact read-only evidence. */
  readRequestEvidence?(id: string, operationId: string, replyTarget: string): Promise<DeskRequestEvidence>;
  /** Retained transcript and authoritative status for one Workstream. */
  history(id: string, beforeId?: number, limit?: number): Promise<DeskHistoryPage>;
  commands(id: string): Promise<DeskCommand[]>;
  createWorkstream(): Promise<Workstream>;
  renameWorkstream(id: string, title: string): Promise<void>;
  setArchived(id: string, archived: boolean): Promise<void>;
  manageSchedule?(sessionId: string, change: DeskScheduleAction): Promise<void>;
  prompt(id: string, text: string, files: File[], operationId: string, onEvent: (event: DeskStreamEvent) => void, contextId?: string, replyTarget?: string): Promise<void>;
  transcribeVoice(id: string, audio: Blob, signal?: AbortSignal): Promise<string>;
  resume(id: string, onEvent: (event: DeskStreamEvent) => void, signal?: AbortSignal): Promise<void>;
  respondPermission(workstreamId: string, permissionId: string, optionId: string | null): Promise<void>;
  stop(id: string): Promise<void>;
  switchProvider(id: string, provider: Provider): Promise<void>;
  runCommand(id: string, command: string, args?: Record<string, unknown>, provider?: Provider): Promise<DeskCommandResult>;
}

/** Connection failures that a later successful status poll resolves; never Run outcomes. */
export const DESK_TRANSIENT_CONNECTION_CODES = [
  "network_unavailable",
  "read_timeout",
  "gateway_unavailable",
  "workspace_acp_unavailable",
  "workspace_rollout_in_progress",
  "stream_interrupted",
  "platform_restart_deferred_busy",
];

/** Explicit pre-admission 503 refusals safe to hold in the browser's single early-send slot. */
export function isPreAdmissionRetryableDeskFailure(cause: unknown): boolean {
  return cause instanceof DeskTransportError && cause.status === 503
    && (cause.code === "platform_restart_deferred_busy" || cause.code === "workspace_rollout_in_progress");
}

/** A successful status/history readback resolves recoverable connection loss. */
export function isRecoverableDeskConnectionFailure(cause: unknown): boolean {
  if (!(cause instanceof DeskTransportError)) return false;
  // Complete typed refusals and unknown prompt outcomes are not connection loss.
  if (cause.code === "prompt_outcome_unknown" || cause.code === "reply_reference_unavailable") return false;
  if (cause.status === 0) return true;
  // Distinguish bare gateway 502 from local validation and structured API failures.
  if (cause.status === 502) return cause.code === "gateway_unavailable";
  return cause.status === 503 && (!cause.code || DESK_TRANSIENT_CONNECTION_CODES.includes(cause.code));
}

/** Proxy failures have no structured API payload; retain real API failures. */
function httpFailureCode(status: number, detail: DeskErrorDetail): string | undefined {
  if (status === 502 && Object.keys(detail).length === 0) return "gateway_unavailable";
  // An unavailable/mismatched runtime cannot be fixed by waiting for a restart.
  // Keep its existing diagnostic and support reference visible in Desk.
  if (status === 503 && detail.error === "workspace_acp_unavailable"
    && (detail.diagnosticCode === "node_runtime_unavailable"
      || detail.diagnosticCode === "workspace_root_unavailable"
      || detail.diagnosticCode === "acp_contract_unavailable"
      || detail.diagnosticCode === "workspace_rollout_in_progress")) return detail.diagnosticCode;
  return detail.error;
}

async function readDeskErrorDetail(response: Response): Promise<DeskErrorDetail> {
  const value: unknown = await response.json().catch(() => null);
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as DeskErrorDetail : {};
}

/** A network failure is a connection problem, never evidence of a provider or auth state. */
/** Host-supplied presentation transport settings. Session authority remains server-side. */
export interface DeskTransportOptions {
  guardedRequests?: true;
  /** Static host capability for exact durable receipt readback, not permission to send. */
  requestEvidence?: true;
  /** Preserve existing managed cursor keys while local installations use a neutral namespace. */
  cursorNamespace?: string;
  /** Optional host-owned prompt context field; absent hosts cannot submit one. */
  contextField?: string;
}

async function reach(input: string, init: RequestInit, serviceName: string, guarded?: true): Promise<Response> {
  if (guarded) {
    const headers = new Headers(init.headers);
    headers.set("X-Desk-Request", "1");
    init = { ...init, redirect: "error", headers };
  }
  try { return await fetch(input, init); }
  catch (cause) {
    if (init.signal?.aborted) throw cause;
    throw new DeskTransportError(0, `${serviceName} could not be reached. Check your connection and retry.`, "network_unavailable");
  }
}

// End-to-end browser bounds, including response bodies. Allow the observed
// slow list tail and preserve legacy guests' two-minute session/load budget.
const SNAPSHOT_READ_DEADLINE_MS = 60_000;
const HISTORY_READ_DEADLINE_MS = 180_000;

class HttpDeskTransport implements DeskTransport {
  readonly readRequestEvidence?: DeskTransport["readRequestEvidence"];
  constructor(private readonly workspaceId: string, private readonly baseHref: string, private readonly serviceName: string, private readonly options: DeskTransportOptions) {
    if (options.requestEvidence) this.readRequestEvidence = async (id, operationId, replyTarget) => {
      const query = new URLSearchParams({ replyTarget });
      const value = await this.request<unknown>(`/api/workstreams/${encodeURIComponent(id)}/request-evidence/${encodeURIComponent(operationId)}?${query}`, {}, SNAPSHOT_READ_DEADLINE_MS);
      // The host already validates the exact scoped target; never treat a
      // malformed response, another operation, or a status as admission.
      const evidence = value && typeof value === "object" ? value as Partial<DeskRequestEvidence> : {};
      return { operationId, admission: evidence.operationId === operationId && evidence.admission === "accepted" ? "accepted" : "unknown" };
    };
  }

  private async request<T>(path: string, init: RequestInit = {}, deadlineMs?: number): Promise<T> {
    const controller = deadlineMs === undefined ? undefined : new AbortController();
    const perform = async (): Promise<T> => {
      const response = await reach(`${this.baseHref}${path}`, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
        credentials: "same-origin",
        cache: "no-store",
        headers: { ...(init.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...init.headers },
      }, this.serviceName, this.options.guardedRequests);
      if (!response.ok) {
        // A known access denial is authoritative even if its error body hangs.
        // Never let a read deadline turn it into transient loss of connection.
        if (controller && [401, 403, 404].includes(response.status)) {
          controller.abort();
          void response.body?.cancel().catch(() => undefined);
          throw new DeskTransportError(response.status, "Access to this workspace or Workstream is no longer available.",
            response.status === 401 ? "session_revoked" : "read_access_denied");
        }
        const detail = await readDeskErrorDetail(response);
        throw new DeskTransportError(response.status, describeDeskFailure(detail, `Desk request failed (${response.status})`), httpFailureCode(response.status, detail));
      }
      try {
        return response.status === 204 ? undefined as T : await response.json() as T;
      } catch (cause) {
        if (controller && cause instanceof TypeError && !controller.signal.aborted) {
          throw new DeskTransportError(0, `${this.serviceName} could not be reached. Check your connection and retry.`, "network_unavailable");
        }
        throw cause;
      }
    };
    if (!controller) return perform();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Settle even if a proxy/browser shim does not honour abort promptly.
        reject(new DeskTransportError(0, "The workspace read timed out. Reconnecting…", "read_timeout"));
        controller.abort();
      }, deadlineMs);
    });
    try { return await Promise.race([perform(), deadline]); }
    finally { clearTimeout(timer); }
  }

  snapshot(includeArchived = true) { return this.request<DeskSnapshot>(includeArchived ? "/api/workstreams" : "/api/workstreams?includeArchived=false", {}, SNAPSHOT_READ_DEADLINE_MS).then((data) => ({ ...data, includesArchived: includeArchived, workstreams: data.workstreams.map((item) => ({ ...item, messages: [] })) })); }
  history(id: string, beforeId?: number, limit?: number) {
    const query = new URLSearchParams();
    if (beforeId !== undefined) query.set("before", String(beforeId));
    if (limit !== undefined) query.set("limit", String(limit));
    return this.request<DeskHistoryPage>(`/api/workstreams/${encodeURIComponent(id)}/history${query.size ? "?" + query : ""}`, {}, HISTORY_READ_DEADLINE_MS);
  }
  commands(id: string) { return this.request<{ commands: DeskCommand[] }>(`/api/workstreams/${encodeURIComponent(id)}/commands`).then((result) => result.commands); }
  createWorkstream() { return this.request<Workstream>("/api/workstreams", { method: "POST", body: "{}" }); }
  renameWorkstream(id: string, title: string) { return this.request<void>(`/api/workstreams/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ title }) }); }
  setArchived(id: string, archived: boolean) { return this.request<void>(`/api/workstreams/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ archived }) }); }
  manageSchedule(sessionId: string, change: DeskScheduleAction) { return this.request<void>(`/api/workstreams/${encodeURIComponent(sessionId)}/schedule`, { method: "POST", body: JSON.stringify(change) }); }
  stop(id: string) { return this.request<void>(`/api/workstreams/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" }); }
  switchProvider(id: string, provider: Provider) { return this.request<void>(`/api/workstreams/${encodeURIComponent(id)}/provider`, { method: "PUT", body: JSON.stringify({ provider }) }); }
  runCommand(id: string, command: string, args: Record<string, unknown> = {}, provider?: Provider) { return this.request<DeskCommandResult>(`/api/workstreams/${encodeURIComponent(id)}/commands`, { method: "POST", body: JSON.stringify({ command, args, ...(provider !== undefined ? { provider } : {}) }) }); }

  async transcribeVoice(id: string, audio: Blob, signal?: AbortSignal): Promise<string> {
    const response = await reach(this.baseHref + "/api/workstreams/" + encodeURIComponent(id) + "/voice", {
      method: "POST", credentials: "same-origin", cache: "no-store", body: audio, signal,
      headers: { "Content-Type": audio.type, Accept: "application/json" },
    }, this.serviceName, this.options.guardedRequests);
    if (!response.ok) {
      const detail = await readDeskErrorDetail(response);
      throw new DeskTransportError(response.status,
        describeDeskFailure(detail, "Voice transcription failed (" + response.status + ")"), httpFailureCode(response.status, detail));
    }
    const body = await response.json() as { text?: unknown };
    if (typeof body.text !== "string" || !body.text.trim()) throw new DeskTransportError(502, "Voice transcription returned no text.");
    return body.text.trim();
  }

  async prompt(id: string, text: string, files: File[], operationId: string, onEvent: (event: DeskStreamEvent) => void, contextId?: string, replyTarget?: string) {
    const form = new FormData();
    form.set("text", text);
    if (contextId) {
      if (!this.options.contextField) throw new Error("This Desk host does not accept prompt context.");
      form.set(this.options.contextField, contextId);
    }
    if (replyTarget) form.set("replyTarget", replyTarget);
    for (const file of files) form.append("files", file, file.name);
    const response = await reach(`${this.baseHref}/api/workstreams/${encodeURIComponent(id)}/prompt`, {
      method: "POST", body: form, credentials: "same-origin", cache: "no-store", headers: { Accept: "text/event-stream", "Idempotency-Key": operationId, "X-Desk-Stream-Deltas": "1" },
    }, this.serviceName, this.options.guardedRequests);
    if (!response.ok) {
      const detail = await readDeskErrorDetail(response);
      throw new DeskTransportError(response.status,
        detail.error === "prompt_already_accepted_refresh_history"
          ? "A previous attempt used this request ID. It may have reached the agent; inspect the Workstream history before retrying to avoid duplicate work."
          : detail.error === "reply_reference_unavailable" ? "This earlier reply is no longer available. Choose another reply or remove the quote; your draft is preserved."
          : describeDeskFailure(detail, `Desk request failed (${response.status})`), httpFailureCode(response.status, detail));
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new DeskTransportError(502, "Desk stream was not available.");
    await this.consumeStream(id, response, onEvent);
  }

  async resume(id: string, onEvent: (event: DeskStreamEvent) => void, signal?: AbortSignal) {
    let after = 0;
    try { after = Number(sessionStorage.getItem(this.eventCursorKey(id)) || 0); } catch { /* storage may be disabled */ }
    after = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const response = await reach(`${this.baseHref}/api/workstreams/${encodeURIComponent(id)}/events?after=${after}`, {
      credentials: "same-origin", cache: "no-store", signal, headers: { Accept: "text/event-stream", "X-Desk-Stream-Deltas": "1" },
    }, this.serviceName, this.options.guardedRequests);
    if (response.status === 409) {
      const detail = await response.json().catch(() => ({})) as { error?: string };
      if (detail.error === "stream_resume_unavailable") {
        // The detached capacity worker has no browser-owned SSE stream.
        // Snapshot polling is authoritative after a broker/process restart;
        // this is not evidence of a failed Run.
        return;
      }
      return; // The Run may have completed between snapshot and reconnect.
    }
    if (!response.ok) {
      const detail = await readDeskErrorDetail(response);
      throw new DeskTransportError(response.status, "The Workstream stream could not be resumed.", httpFailureCode(response.status, detail));
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new DeskTransportError(502, "Desk stream was not available.");
    await this.consumeStream(id, response, onEvent, after, signal);
  }

  respondPermission(workstreamId: string, permissionId: string, optionId: string | null) {
    return this.request<void>(`/api/workstreams/${encodeURIComponent(workstreamId)}/permission`, {
      method: "POST", body: JSON.stringify({ id: permissionId, optionId }),
    });
  }

  private eventCursorKey(id: string) { return `${this.options.cursorNamespace ?? "agent-bridge-desk-event"}:${this.workspaceId}:${id}`; }

  private async consumeStream(id: string, response: Response, onEvent: (event: DeskStreamEvent) => void, after = 0, signal?: AbortSignal) {
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new DeskTransportError(502, "Desk stream was not available.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let completed = false;
    let streamError: Error | null = null;
    type MessageEvent = Extract<DeskStreamEvent, { type: "message" }>;
    // A response has its own baseline. Never append to React state, previous
    // HTTP responses or the stored SSE cursor (which may skip control events).
    let assistant: MessageEvent | undefined;
    let pending: MessageEvent | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    let cursor = after;
    const deliver = (event: DeskStreamEvent) => {
      if (signal?.aborted) return;
      if (typeof event.id === "number" && event.id > cursor) {
        cursor = event.id;
        try { sessionStorage.setItem(this.eventCursorKey(id), String(cursor)); } catch { /* storage may be disabled */ }
      }
      onEvent(event);
    };
    const flush = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (frame !== undefined) cancelAnimationFrame(frame);
      timer = undefined; frame = undefined;
      const event = pending;
      pending = undefined;
      if (event) deliver(event);
    };
    const queue = (event: MessageEvent) => {
      pending = event;
      if (timer === undefined && frame === undefined) {
        // Markdown work is bounded to about 10 updates/sec and aligned to a
        // paint when visible. Control events and terminal snapshots flush now.
        timer = setTimeout(() => {
          timer = undefined;
          if (typeof requestAnimationFrame === "function") frame = requestAnimationFrame(flush);
          else flush();
        }, 100);
      }
    };
    try {
      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await reader.read(); }
        catch {
          // The browser reports a dropped body stream as a raw TypeError. A Run
          // already confirmed complete stands; otherwise status/history decide.
          if (completed) break;
          throw new DeskTransportError(0, "The connection was interrupted before the task result was confirmed. Checking the Workstream history.", "stream_interrupted");
        }
        const { value, done } = chunk;
        buffer += decoder.decode(value, { stream: !done });
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundary.index); buffer = buffer.slice(boundary.index + boundary[0].length);
          const payload = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
          if (!payload) continue;
          const event = JSON.parse(payload) as DeskStreamEvent;
          if (event.type === "message" && event.message.role === "activity") continue;
          if (event.type === "message" && event.appendFrom !== undefined) {
            const previous = assistant;
            const same = previous !== undefined && previous.message.id === event.message.id && previous.operationId === event.operationId;
            const prefix = same ? previous.message.text : "";
            if (event.message.role !== "assistant" || event.message.state !== "pending"
              || typeof event.message.text !== "string" || event.appendFrom !== prefix.length) {
              throw new DeskTransportError(0, "The answer stream was interrupted. Checking the Workstream history.", "stream_interrupted");
            }
            if (!same) flush();
            const { appendFrom: _offset, ...snapshot } = event;
            assistant = { ...snapshot, message: { ...event.message, text: prefix + event.message.text } };
            // Make the first answer visible immediately; only subsequent text
            // growth is coalesced. Resets and final retained text are snapshots.
            if (!same || prefix.length === 0) deliver(assistant);
            else queue(assistant);
            continue;
          }
          flush();
          if (event.type === "message" && event.message.role === "assistant") assistant = event;
          deliver(event);
          if (event.type === "complete") completed = true;
          // history_unavailable reconciles silently; prompt_outcome_unknown keeps its warning.
          if (event.type === "error") streamError = event.code
            ? new DeskTransportError(0, event.message, event.code === "history_unavailable" ? "stream_interrupted" : event.code)
            : new Error(event.message);
        }
        if (done) break;
      }
    } finally {
      try { flush(); } finally { reader.releaseLock(); }
    }
    if (!completed) throw new DeskTransportError(0, "The connection ended before the task result was confirmed.");
    if (streamError) throw streamError;
  }
}

export function deskApiPrefix(baseHref: string): string {
  // A host must identify its own same-origin route explicitly; never derive
  // managed paths or permit cross-origin redirects from a local preview.
  if (typeof baseHref !== "string" || !baseHref.startsWith("/") || baseHref.startsWith("//") || /[\\?#]/.test(baseHref)
    || (baseHref !== "/" && baseHref.endsWith("/")) || new URL(baseHref, "https://example.invalid").pathname !== baseHref) {
    throw new Error("Desk API base must be an explicit, canonical same-origin path.");
  }
  return baseHref === "/" ? "" : baseHref;
}

export function createDeskTransport(workspaceId: string, baseHref: string, serviceName = "Agent Bridge", options: DeskTransportOptions = {}): DeskTransport {
  const prefix = deskApiPrefix(baseHref);
  const config = { ...options };
  const field = config.contextField;
  if (field !== undefined && (typeof field !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(field)
    || ["text", "replytarget", "files"].includes(field.toLowerCase()))) {
    throw new Error("Desk context field must be a valid, non-reserved form field.");
  }
  return new HttpDeskTransport(workspaceId, prefix, serviceName, config);
}

export class DeskTransportError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); this.name = "DeskTransportError"; }
}
