import { parseReplyTarget } from "../outwardReplyReferenceContract.js";
const isDeskReplyTargetId = (value: unknown): value is string => parseReplyTarget(value) !== null;
import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

export type DeskAcpUpdate = acp.SessionNotification;
export type DeskAcpAgent = acp.ClientContext;
export interface DeskPermissionRequest {
  id: string;
  sessionId: string;
  toolCall: acp.ToolCallUpdate;
  options: acp.PermissionOption[];
}

export interface DeskAcpClientProfile {
  /** Client identity and accepted provider evidence come from the hosting application. */
  name: string;
  transportOpenFailure?: "ssh_transport_failed" | "acp_transport_failed";
  providers: readonly string[];
  /** Standalone must negotiate the existing durable Core receipt contract on each peer. */
  requireCoreReceipt?: boolean;
  logInfo(event: string, fields: object, writer?: (line: string) => void): void;
}

type Pending = { resolve(): void };
/**
 * Optional authority recheck for the current async call chain. It runs after the
 * connection is established and immediately before the request is written, so
 * revocation during preparation or connect is honoured. It never cancels work
 * that was already accepted.
 */
export const dispatchGuard = new AsyncLocalStorage<() => void>();
const CONTROL_REQUEST_TIMEOUT_MS = 30_000;
const SESSION_LOAD_TIMEOUT_MS = 2 * 60_000;
export const PROMPT_TIMEOUT_MS = 12 * 60 * 60_000;
const SLOW_DESK_REQUEST_MS = 1_000;

export type DeskAcpChannel = "control" | "prompt";
export type DeskLatencyOutcome = "success" | "failure" | "timeout";
export interface DeskLatencyEvent {
  workspaceId: string;
  stage: string;
  durationMs: number;
  channel: DeskAcpChannel;
  cold: boolean;
  outcome: DeskLatencyOutcome;
  method?: string;
  timeoutMs?: number;
  /** Opaque per-connection identifier; joins a request to its connection's terminal record. */
  connectionId?: string;
}

const SAFE_SIGNALS = new Set(["SIGTERM", "SIGKILL", "SIGHUP", "SIGINT", "SIGPIPE", "SIGABRT", "SIGSEGV", "SIGQUIT"]);
/** One record per connection. Only an allowlisted signal and a bounded exit code survive; no stderr. */
export interface DeskConnectionTerminal {
  workspaceId: string;
  channel: DeskAcpChannel;
  connectionId: string;
  ended: "close" | "error";
  /**
   * True when Platform had already retired or signalled the connection before its exit was
   * observed, so the recorded signal may be Platform's own rather than the peer's.
   */
  retiredByPlatform: boolean;
  exitCode: number | null;
  signal: string | null;
  ageMs: number;
  inFlightRequests: number;
}

const ACP_METHODS = new Set([
  "initialize", "session/new", "session/load", "session/prompt",
  "_agent-bridge/workstreams/list", "_agent-bridge/workstreams/status", "_agent-bridge/workstreams/update",
  "_agent-bridge/workstreams/history_page",
  "_agent-bridge/schedules/list", "_agent-bridge/schedules/manage",
  "_agent-bridge/workstreams/select_provider", "_agent-bridge/workstreams/cancel_deferred",
  "_agent-bridge/commands/list", "_agent-bridge/commands/run",
  "_agent-bridge/voice/transcribe",
]);
function safeAcpMethod(method: string): string { return ACP_METHODS.has(method) ? method : "other"; }
/** Record every cold path, failure and slow request; sample 5% of fast warm successes. */
export function recordDeskLatency(logInfo: DeskAcpClientProfile["logInfo"], event: DeskLatencyEvent, sampled = false, writer?: (line: string) => void): void {
  if (event.outcome === "success" && !event.cold && event.durationMs < SLOW_DESK_REQUEST_MS && !sampled && Math.random() >= 0.05) return;
  logInfo("desk_latency", event, writer);
}

function elapsedMs(startedAt: number): number { return Math.max(0, Math.round(performance.now() - startedAt)); }

export type DeskAcpDiagnosticCode =
  | "workspace_root_unavailable"
  | "ssh_transport_failed"
  | "node_runtime_unavailable"
  | "workspace_rollout_in_progress"
  | "acp_initialize_timeout"
  | "acp_initialize_failed"
  | "acp_contract_unavailable"
  | "acp_reply_reference_unavailable"
  | "acp_request_timeout"
  | "acp_process_closed"
  | "acp_transport_failed"
  | "acp_request_failed"
  | "acp_execution_busy"
  | "acp_workspace_busy"
  | "rotate_pending_continuation"
  | "rotate_provider_changed"
  | "provider_not_configured"
  | "acp_authentication_required"
  | "workspace_acp_failure";

type DeskAcpFailure = Error & { deskAcpDiagnosticCode: DeskAcpDiagnosticCode; deskAcpAuthProvider?: string; deskAcpProviderQuota?: readonly DeskAcpProviderFailure[] };

type DeskAcpProviderFailure = {
  provider: string;
  reason: "provider_quota" | "provider_auth_required";
  promptSubmitted: boolean;
  resetHint?: string;
};

/** Accept only Bridge's bounded terminal session/prompt evidence, never guest prose. */
function terminalProviderQuota(error: unknown, providers: readonly string[]): DeskAcpProviderFailure[] | undefined {
  const code = acpErrorCode(error);
  if ((code !== -32001 && code !== -32000) || !(error instanceof acp.RequestError)) return;
  const entries = (error.data as { providerFailures?: unknown } | undefined)?.providerFailures;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 2) return;
  const failures: DeskAcpProviderFailure[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || typeof entry.provider !== "string"
      || !providers.includes(entry.provider)
      || (entry.reason !== "provider_quota" && entry.reason !== "provider_auth_required")
      || typeof entry.promptSubmitted !== "boolean"
      || failures.some(failure => failure.reason === entry.reason)) return;
    const reset = entry.resetHint;
    if (reset !== undefined && (entry.provider !== "claude" || entry.reason !== "provider_quota"
      || typeof reset !== "string" || !/^(?:[1-9]|1[0-2])(?::[0-5][0-9])?(?:am|pm) \(UTC\)$/i.test(reset))) return;
    failures.push({ provider: entry.provider, reason: entry.reason, promptSubmitted: entry.promptSubmitted,
      ...(typeof reset === "string" ? { resetHint: reset } : {}) });
  }
  if (code === -32000 && failures.at(-1)?.reason !== "provider_auth_required") return;
  return failures.some(failure => failure.reason === "provider_quota") ? failures : undefined;
}

export function deskAcpTerminalProviderQuota(error: unknown): readonly DeskAcpProviderFailure[] | undefined {
  const diagnostic = deskAcpDiagnosticCode(error);
  return diagnostic === "acp_request_failed" || diagnostic === "acp_authentication_required"
    ? (error as DeskAcpFailure).deskAcpProviderQuota : undefined;
}

function deskAcpFailure(code: DeskAcpDiagnosticCode, message: string): DeskAcpFailure {
  return Object.assign(new Error(message), { deskAcpDiagnosticCode: code });
}

function acpErrorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code : undefined;
}

/** Bridge's -32002 busy refusals that have a distinct, truthful customer meaning. */
function acpBusyCode(error: unknown): "acp_execution_busy" | "acp_workspace_busy" | null {
  if (acpErrorCode(error) !== -32002) return null;
  const data = error !== null && typeof error === "object" && "data" in error
    ? (error as { data?: unknown }).data : undefined;
  const reason = data && typeof data === "object" ? (data as { reason?: unknown }).reason : undefined;
  return reason === "execution_capacity" ? "acp_execution_busy" : reason === "workspace_busy" ? "acp_workspace_busy" : null;
}

/** Bridge's structured invalid-params refusal for a provider outside the workspace chain. */
function providerNotConfigured(method: string, error: unknown): boolean {
  if (method !== "_agent-bridge/workstreams/select_provider" || acpErrorCode(error) !== -32602) return false;
  const data = error !== null && typeof error === "object" && "data" in error
    ? (error as { data?: unknown }).data : undefined;
  return data !== null && typeof data === "object" && (data as { field?: unknown }).field === "provider";
}

/** The provider named by the guest's typed AUTH_REQUIRED data, only if it is one we know; otherwise undefined (fail closed). */
function authRejectionProvider(error: unknown, providers: readonly string[]): string | undefined {
  const data = error !== null && typeof error === "object" && "data" in error ? (error as { data?: unknown }).data : undefined;
  const provider = data !== null && typeof data === "object" ? (data as { provider?: unknown }).provider : undefined;
  return typeof provider === "string" && providers.includes(provider) ? provider : undefined;
}

/** The provider that definitively rejected authentication, from a Desk ACP failure; undefined for anything else. */
export function deskAcpAuthRejectionProvider(error: unknown): string | undefined {
  return deskAcpDiagnosticCode(error) === "acp_authentication_required" ? (error as DeskAcpFailure).deskAcpAuthProvider : undefined;
}

/** The opaque connection a failed request ran on, when known. */
export function deskAcpConnectionId(error: unknown): string | undefined {
  const value = error !== null && typeof error === "object" ? (error as { deskAcpConnectionId?: unknown }).deskAcpConnectionId : undefined;
  return typeof value === "string" ? value : undefined;
}

export function deskAcpDiagnosticCode(error: unknown): DeskAcpDiagnosticCode {
  if (error instanceof Error && error.message === "workspace ACP startup failed: node_runtime_unavailable") return "node_runtime_unavailable";
  if (error instanceof Error && error.message === "workspace ACP startup failed: workspace_rollout_in_progress") return "workspace_rollout_in_progress";
  if (error && typeof error === "object" && "deskAcpDiagnosticCode" in error) {
    const value = (error as { deskAcpDiagnosticCode?: unknown }).deskAcpDiagnosticCode;
    if (typeof value === "string" && [
      "workspace_root_unavailable", "ssh_transport_failed", "node_runtime_unavailable", "workspace_rollout_in_progress", "acp_initialize_timeout", "acp_initialize_failed",
      "acp_contract_unavailable", "acp_reply_reference_unavailable", "acp_request_timeout", "acp_process_closed", "acp_transport_failed",
      "acp_request_failed", "acp_execution_busy", "acp_workspace_busy", "rotate_pending_continuation", "rotate_provider_changed", "provider_not_configured", "acp_authentication_required", "workspace_acp_failure",
    ].includes(value)) return value as DeskAcpDiagnosticCode;
  }
  return "workspace_acp_failure";
}

export interface DeskAcpTransport {
  readable: Readable;
  writable: Writable;
  /** Optional launch diagnostics; never retained. */
  diagnostics?: Readable;
  isOpen(): boolean;
  /** Close only the connection's owned transport, not independently accepted work. */
  close(): void;
  onTerminal(listener: (ended: "close" | "error", code?: number | null, signal?: string | null) => void): void;
}

/** A server-owned ACP v1 duplex to one authorized workspace. */
export class DeskAcpClient {
  private transport: DeskAcpTransport | null = null;
  private agent: DeskAcpAgent | null = null;
  private ready: Promise<DeskAcpAgent> | null = null;
  private closeGate: Pending | null = null;
  private activeOperations = 0;
  private retireWhenIdle = false;
  private generation = 0;
  private loadTail: Promise<void> = Promise.resolve();
  private supportsDeferredCapacity = false;
  private supportsOrdinaryContinuations = false;
  private supportsBusyMessages = false;
  private supportsHistoryPages = false;
  private supportsReplyReferences = false;
  private supportsArtifacts = false;
  private supportsAttachmentEnvelope = false;
  private supportsWorkstreamObservation = false;
  private supportsWorkstreamEvents = false;
  private supportsSchedules = false;
  private supportsProviderChoiceReads = false;
  /** Advertised by the connected Bridge, never inferred from a version string. */
  get historyPages(): boolean { return this.supportsHistoryPages; }
  get replyReferences(): boolean { return this.supportsReplyReferences; }
  private readonly updateListeners = new Set<(update: DeskAcpUpdate) => void>();
  private readonly permissionListeners = new Set<(permission: DeskPermissionRequest) => void>();
  private readonly pendingPermissions = new Map<string, { sessionId: string; options: Set<string>; respond: (optionId: string | null) => void }>();
  private readonly connectionFailures = new WeakMap<object, DeskAcpDiagnosticCode>();
  private readonly connectionIds = new WeakMap<object, string>();

  constructor(
    private readonly profile: DeskAcpClientProfile,
    private readonly transportFactory: () => Promise<DeskAcpTransport>,
    private readonly workspaceId = "unknown",
    private readonly channel: DeskAcpChannel = "control",
    private readonly connectionLogWriter?: (line: string) => void,
    private readonly verifyInitialized?: (transport: DeskAcpTransport, releaseIdentity: unknown) => boolean,
  ) {}

  async initialize(): Promise<void> {
    await this.connect();
  }

  private async connect(): Promise<DeskAcpAgent> {
    if (this.agent) return this.agent;
    if (this.ready) return this.ready;
    let resolveReady!: (agent: DeskAcpAgent) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<DeskAcpAgent>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    this.ready = ready;
    const generation = this.generation;
    const processStartedAt = performance.now();
    const connectionId = randomUUID();
    let processOpened = false;
    let initializeStartedAt = processStartedAt;
    let initializeTelemetryRecorded = false;
    const reportInitialize = (outcome: DeskLatencyOutcome, timeoutMs?: number) => {
      if (initializeTelemetryRecorded) return;
      initializeTelemetryRecorded = true;
      recordDeskLatency(this.profile.logInfo, { workspaceId: this.workspaceId, stage: "acp_initialize", durationMs: elapsedMs(initializeStartedAt), channel: this.channel, cold: true, outcome, method: "initialize", ...(timeoutMs ? { timeoutMs } : {}) }, false, this.connectionLogWriter);
    };
    try {
      let transport: DeskAcpTransport;
      try {
        transport = await this.transportFactory();
        recordDeskLatency(this.profile.logInfo, { workspaceId: this.workspaceId, stage: "acp_process_open", durationMs: elapsedMs(processStartedAt), channel: this.channel, cold: true, outcome: "success" }, false, this.connectionLogWriter);
        processOpened = true;
        initializeStartedAt = performance.now();
      } catch {
        recordDeskLatency(this.profile.logInfo, { workspaceId: this.workspaceId, stage: "acp_process_open", durationMs: elapsedMs(processStartedAt), channel: this.channel, cold: true, outcome: "failure" }, false, this.connectionLogWriter);
        throw deskAcpFailure(this.profile.transportOpenFailure ?? "acp_transport_failed", "workspace ACP transport could not be opened");
      }
      if (generation !== this.generation) {
        if (transport.isOpen()) transport.close();
        throw deskAcpFailure("acp_transport_failed", "workspace ACP connection was retired");
      }
      this.transport = transport;
      let startupDiagnostic: "node_runtime_unavailable" | "workspace_rollout_in_progress" | null = null;
      let stderrTail = "";
      let fallbackRecorded = false;
      transport.diagnostics?.on("data", (chunk: Buffer | string) => {
        stderrTail = (stderrTail + String(chunk)).slice(-512);
        const marker = /(?:^|\n)DESK_ACP_FAILURE=(node_runtime_unavailable|workspace_rollout_in_progress)(?:\r?\n|$)/.exec(stderrTail);
        if (marker) startupDiagnostic = marker[1] as "node_runtime_unavailable" | "workspace_rollout_in_progress";
        if (!fallbackRecorded && /(?:^|\n)DESK_ACP_LAUNCH=source_tsx(?:\r?\n|$)/.test(stderrTail)) {
          fallbackRecorded = true;
          this.profile.logInfo("desk_acp_launch_fallback", { workspaceId: this.workspaceId, channel: this.channel, connectionId, mode: "source_tsx" }, this.connectionLogWriter);
        }
      });
      let killedLocally = false;
      const connectTimer = setTimeout(() => {
        reportInitialize("timeout", 30_000);
        killedLocally = true;
        transport.close();
        rejectReady(deskAcpFailure("acp_initialize_timeout", "workspace ACP initialization timed out"));
      }, 30_000);
      connectTimer.unref?.();
      // Drain diagnostics without retaining or exposing provider/runtime output.
      transport.diagnostics?.resume();
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
      const gate = { resolve: resolveClosed };
      this.closeGate = gate;
      let exitHandled = false;
      const handleExit = (error: Error, ended: "close" | "error", code?: number | null, signal?: string | null) => {
        if (exitHandled) return;
        exitHandled = true;
        this.profile.logInfo("desk_acp_connection_terminal", {
          workspaceId: this.workspaceId, channel: this.channel, connectionId, ended,
          retiredByPlatform: killedLocally || generation !== this.generation,
          exitCode: typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255 ? code : null,
          signal: typeof signal === "string" ? (SAFE_SIGNALS.has(signal) ? signal : "other") : null,
          ageMs: elapsedMs(processStartedAt), inFlightRequests: this.activeOperations,
        } satisfies DeskConnectionTerminal, this.connectionLogWriter);
        rejectReady(error);
        if (this.transport === transport) {
          if (this.agent) this.connectionFailures.set(this.agent as object, deskAcpDiagnosticCode(error));
          for (const permission of [...this.pendingPermissions.values()]) permission.respond(null);
          this.transport = null;
          this.agent = null;
          this.ready = null;
          this.supportsDeferredCapacity = false;
          this.supportsOrdinaryContinuations = false;
          this.supportsBusyMessages = false;
          this.supportsHistoryPages = false;
          this.supportsReplyReferences = false;
          this.supportsArtifacts = false;
          this.supportsAttachmentEnvelope = false;
          this.supportsWorkstreamObservation = this.supportsWorkstreamEvents = false;
          this.supportsSchedules = false;
          this.supportsProviderChoiceReads = false;
          this.retireWhenIdle = false;
          if (this.closeGate === gate) this.closeGate = null;
        }
        resolveClosed();
      };
      transport.onTerminal((ended, code, signal) => {
        if (ended === "error") {
          handleExit(deskAcpFailure("acp_transport_failed", "workspace ACP process transport failed"), "error");
          return;
        }
        const error = startupDiagnostic
          ? deskAcpFailure(startupDiagnostic, `workspace ACP startup failed: ${startupDiagnostic}`)
          : deskAcpFailure("acp_process_closed", code === 0 ? "workspace ACP process closed" : "workspace ACP process exited unexpectedly");
        handleExit(error, "close", code, signal);
      });

      const stream = acp.ndJsonStream(
        Writable.toWeb(transport.writable) as WritableStream<Uint8Array>,
        Readable.toWeb(transport.readable) as ReadableStream<Uint8Array>,
      );
      const app = acp.client({ name: this.profile.name })
        .onNotification("session/update", ({ params }) => {
          for (const listener of this.updateListeners) listener(params);
        })
        .onRequest("session/request_permission", ({ params }) => new Promise<acp.RequestPermissionResponse>((resolve) => {
          const id = randomUUID();
          const finish = (optionId: string | null) => {
            clearTimeout(timer);
            this.pendingPermissions.delete(id);
            resolve(optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
            queueMicrotask(() => this.closeRetiredConnectionWhenIdle());
          };
          const timer = setTimeout(() => finish(null), 5 * 60_000);
          this.pendingPermissions.set(id, {
            sessionId: params.sessionId,
            options: new Set(params.options.map((option) => option.optionId)),
            respond: finish,
          });
          const permission: DeskPermissionRequest = { id, sessionId: params.sessionId, toolCall: params.toolCall, options: params.options };
          for (const listener of this.permissionListeners) listener(permission);
        }));
      const operation = app.connectWith(stream, async (agent) => {
        initializeStartedAt = performance.now();
        try {
          const initialized = await agent.request<{ agentCapabilities?: { _meta?: Record<string, unknown> } }>("initialize", {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientInfo: { name: this.profile.name, version: "1.0.0" },
            clientCapabilities: {},
          });
          const bridgeCapabilities = initialized.agentCapabilities?._meta?.["agent-bridge"] as Record<string, unknown> | undefined;
          if (bridgeCapabilities?.workstreams !== 1 || bridgeCapabilities.commands !== 1) {
            throw deskAcpFailure("acp_contract_unavailable", "workspace Agent Bridge release does not advertise Desk Workstream and command support");
          }
          if (!transport.isOpen() || (this.verifyInitialized && !this.verifyInitialized(transport, bridgeCapabilities.releaseIdentity))) {
            throw deskAcpFailure("acp_contract_unavailable", "workspace ACP runtime identity changed");
          }
          if (this.profile.requireCoreReceipt && (bridgeCapabilities.busyMessages !== 1 || bridgeCapabilities.historyPages !== 1)) {
            throw deskAcpFailure("acp_contract_unavailable", "workspace ACP durable receipt contract unavailable");
          }
          this.supportsDeferredCapacity = bridgeCapabilities.deferredCapacity === 1;
          this.supportsOrdinaryContinuations = bridgeCapabilities.ordinaryContinuations === 1;
          this.supportsBusyMessages = bridgeCapabilities.busyMessages === 1;
          this.supportsHistoryPages = bridgeCapabilities.historyPages === 1;
          this.supportsReplyReferences = this.supportsHistoryPages && this.supportsBusyMessages && bridgeCapabilities.replyReferences === 1;
          this.supportsArtifacts = bridgeCapabilities.artifacts === 1;
          this.supportsAttachmentEnvelope = bridgeCapabilities.attachmentEnvelope === 1;
          this.supportsWorkstreamObservation = bridgeCapabilities.workstreamObservation === 1;
          this.supportsWorkstreamEvents = bridgeCapabilities.workstreamEvents === 1;
          this.supportsSchedules = bridgeCapabilities.schedules === 1;
          this.supportsProviderChoiceReads = bridgeCapabilities.providerChoiceReads === 1;
          reportInitialize("success");
          this.connectionIds.set(agent as object, connectionId);
          this.agent = agent;
          resolveReady(agent);
          await closed;
        } catch (error) {
          reportInitialize(deskAcpDiagnosticCode(error) === "acp_initialize_timeout" ? "timeout" : "failure", deskAcpDiagnosticCode(error) === "acp_initialize_timeout" ? 30_000 : undefined);
          throw error;
        }
      });
      void operation.catch((error: unknown) => {
        const failure = startupDiagnostic
          ? deskAcpFailure(startupDiagnostic, `workspace ACP startup failed: ${startupDiagnostic}`)
          : deskAcpDiagnosticCode(error) !== "workspace_acp_failure"
            ? error as Error
            : deskAcpFailure("acp_initialize_failed", "workspace ACP initialization failed");
        rejectReady(failure);
        if (transport.isOpen()) { killedLocally = true; transport.close(); }
      });
      return await ready.finally(() => clearTimeout(connectTimer));
    } catch (error) {
      if (processOpened) {
        const diagnostic = deskAcpDiagnosticCode(error);
        reportInitialize(diagnostic === "acp_initialize_timeout" ? "timeout" : "failure", diagnostic === "acp_initialize_timeout" ? 30_000 : undefined);
      }
      if (this.ready === ready) this.ready = null;
      if (this.transport && generation === this.generation && this.agent === null) this.transport = null;
      throw error;
    }
  }

  onUpdate(listener: (update: DeskAcpUpdate) => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  onPermission(listener: (permission: DeskPermissionRequest) => void): () => void {
    this.permissionListeners.add(listener);
    return () => this.permissionListeners.delete(listener);
  }

  respondPermission(sessionId: string, id: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(id);
    if (!pending || pending.sessionId !== sessionId || (optionId !== null && !pending.options.has(optionId))) return false;
    pending.respond(optionId);
    return true;
  }

  async request<Response = unknown>(method: string, params?: unknown, timeoutMs = CONTROL_REQUEST_TIMEOUT_MS, connectionCold?: boolean): Promise<Response> {
    this.activeOperations += 1;
    const cold = connectionCold ?? !this.agent;
    try {
      const agent = await this.connect();
      dispatchGuard.getStore()?.();
      // Check the actual peer after connect: an older replacement would ignore
      // the target and could start selected-provider discovery instead.
      if (method === "_agent-bridge/commands/run" && (params as { provider?: unknown } | undefined)?.provider !== undefined
        && (this.agent !== agent || !this.supportsProviderChoiceReads)) {
        throw deskAcpFailure("acp_contract_unavailable", "workspace ACP provider choice reads unavailable");
      }
      if (method === "session/prompt" && this.profile.requireCoreReceipt &&
        (this.agent !== agent || !this.transport?.isOpen() || !this.supportsBusyMessages || !this.supportsHistoryPages)) {
        throw deskAcpFailure("acp_contract_unavailable", "workspace ACP durable receipt contract unavailable");
      }
      const replyTarget = method === "session/prompt" ? (params as acp.PromptRequest | undefined)?._meta?.["agent-bridge/reply-target"] : undefined;
      if (replyTarget !== undefined && (this.agent !== agent || !this.supportsReplyReferences || !isDeskReplyTargetId(replyTarget))) {
        throw deskAcpFailure("acp_reply_reference_unavailable", "workspace ACP reply references unavailable");
      }
      const requestStartedAt = performance.now();
      const connectionId = this.connectionIds.get(agent as object);
      let timedOut = false;
      try {
        const result = await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            timedOut = true;
            if (this.activeOperations > 1 || this.pendingPermissions.size > 0) this.retireWhenIdle = true;
            else void this.close();
            reject(deskAcpFailure("acp_request_timeout", "workspace ACP request timed out"));
          }, timeoutMs);
          timer.unref?.();
          void agent.request<Response, unknown>(method, params).then(resolve, (error: unknown) => {
            const methodMissing = method === "_agent-bridge/voice/transcribe" && acpErrorCode(error) === -32601;
            const rotate = method === "_agent-bridge/commands/run"
              && (params as { command?: unknown } | undefined)?.command === "rotate"
              && error instanceof acp.RequestError ? error : null;
            const rotateData = rotate?.data as { blocker?: unknown; field?: unknown } | undefined;
            const invalidReply = replyTarget !== undefined && error instanceof acp.RequestError && acpErrorCode(error) === -32602
              && (error.data as { field?: unknown } | undefined)?.field === "_meta.agent-bridge/reply-target";
            const failureCode = methodMissing ? "acp_contract_unavailable"
              : invalidReply ? "acp_reply_reference_unavailable"
              : rotate?.code === -32002 && rotateData?.blocker === "pending_continuation" ? "rotate_pending_continuation"
              : rotate?.code === -32602 && rotateData?.field === "argument" ? "rotate_provider_changed"
              : providerNotConfigured(method, error) ? "provider_not_configured"
              // ACP's standard AUTH_REQUIRED (-32000): a typed signal only; the guest's text is never forwarded.
              : acpErrorCode(error) === -32000 ? "acp_authentication_required"
              : acpBusyCode(error) ?? (error instanceof acp.RequestError
                ? "acp_request_failed"
                : this.connectionFailures.get(agent as object) || "acp_transport_failed");
            // The SDK rejects pending requests with a local error on connection
            // close, which can precede the child process close notification.
            // Preserve only an allowlisted category. Never forward provider/guest error text.
            const refusedTitle = method === "session/new" && error instanceof acp.RequestError && acpErrorCode(error) === -32602
              && (error.data as { field?: unknown } | undefined)?.field === "title";
            const failure = deskAcpFailure(failureCode, refusedTitle ? "invalid Workstream title" : "workspace ACP request failed");
            // The guest validates creation parameters before admitting a Workstream.
            if (refusedTitle) Object.assign(failure, { code: -32602 });
            // Only the validated provider name survives, so a reconnect can be attributed to the rejecting provider.
            if (failureCode === "acp_authentication_required") failure.deskAcpAuthProvider = authRejectionProvider(error, this.profile.providers);
            if (method === "session/prompt") failure.deskAcpProviderQuota = terminalProviderQuota(error, this.profile.providers);
            reject(failure);
          }).finally(() => clearTimeout(timer));
        });
        recordDeskLatency(this.profile.logInfo, { workspaceId: this.workspaceId, stage: "acp_request", durationMs: elapsedMs(requestStartedAt), channel: this.channel, cold, outcome: "success", method: safeAcpMethod(method), ...(connectionId ? { connectionId } : {}) });
        return result;
      } catch (error) {
        recordDeskLatency(this.profile.logInfo, { workspaceId: this.workspaceId, stage: "acp_request", durationMs: elapsedMs(requestStartedAt), channel: this.channel, cold, outcome: timedOut ? "timeout" : "failure", method: safeAcpMethod(method), ...(timedOut ? { timeoutMs } : {}), ...(connectionId ? { connectionId } : {}) });
        if (connectionId && error !== null && typeof error === "object") Object.assign(error, { deskAcpConnectionId: connectionId });
        throw error;
      }
    } finally {
      this.activeOperations -= 1;
      this.closeRetiredConnectionWhenIdle();
    }
  }

  async notify(method: string, params?: unknown): Promise<void> {
    const agent = await this.connect();
    dispatchGuard.getStore()?.();
    try { await agent.notify(method, params); }
    catch {
      const failureCode = this.connectionFailures.get(agent as object) || "acp_request_failed";
      throw deskAcpFailure(failureCode, "workspace ACP notification failed");
    }
  }

  async newSession(cwd: string, title?: string): Promise<{ sessionId: string }> {
    return this.request("session/new", { cwd, mcpServers: [],
      ...(title === undefined ? {} : { _meta: { "agent-bridge/title": title } }),
    });
  }

  async loadSession(sessionId: string, cwd: string, onUpdate: (update: DeskAcpUpdate) => void): Promise<void> {
    // ACP replay notifications contain only a sessionId, not a load/request ID.
    // Serialize history reads on the control connection, isolated from live prompt updates.
    const prior = this.loadTail;
    let release!: () => void;
    this.loadTail = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    const unsubscribe = this.onUpdate((update) => { if (update.sessionId === sessionId) onUpdate(update); });
    try { await this.request("session/load", { sessionId, cwd, mcpServers: [] }, SESSION_LOAD_TIMEOUT_MS); }
    finally { unsubscribe(); release(); }
  }

  async prompt(sessionId: string, prompt: acp.PromptRequest["prompt"] | ((attachmentEnvelope: boolean) => acp.PromptRequest["prompt"]), requestId: string, onUpdate: (update: DeskAcpUpdate) => void, onConnection?: (connectionId: string) => void, replyTarget?: string): Promise<acp.PromptResponse> {
    const unsubscribe = this.onUpdate((update) => { if (update.sessionId === sessionId) onUpdate(update); });
    try {
      const cold = !this.agent;
      const agent = await this.connect();
      if (this.agent !== agent) throw deskAcpFailure("acp_process_closed", "workspace ACP process closed before prompt dispatch");
      // Construct uploaded file blocks from the prompt connection’s own initialize result.
      // No await before request() captures this same agent.
      const blocks = typeof prompt === "function" ? prompt(this.supportsAttachmentEnvelope) : prompt;
      const connectionId = this.connectionIds.get(agent as object);
      if (connectionId) onConnection?.(connectionId);
      return await this.request("session/prompt", {
        sessionId, prompt: blocks,
        _meta: {
          "agent-bridge/request-id": requestId,
          ...(replyTarget !== undefined ? { "agent-bridge/reply-target": replyTarget } : {}),
          // Bridge treats this as a request-scoped opt-in; older releases ignore it.
          "agent-bridge/answer-preview": 1,
          // Same request-scoped, ignorable opt-in for presentation-only interim commentary.
          "agent-bridge/interim-commentary": 1,
          ...(this.supportsDeferredCapacity ? { "agent-bridge/defer-capacity": 1 } : {}),
          ...(this.supportsOrdinaryContinuations ? { "agent-bridge/ordinary-continuations": 1 } : {}),
          ...(this.supportsBusyMessages ? { "agent-bridge/busy-messages": 1 } : {}),
        },
      }, PROMPT_TIMEOUT_MS, cold);
    }
    finally { unsubscribe(); }
  }

  async cancel(sessionId: string): Promise<void> {
    await this.notify("session/cancel", { sessionId });
  }

  async close(): Promise<void> {
    this.generation += 1;
    this.retireWhenIdle = false;
    const transport = this.transport;
    this.transport = null;
    this.agent = null;
    this.ready = null;
    this.supportsDeferredCapacity = false;
    this.supportsBusyMessages = false;
    this.supportsHistoryPages = false;
    this.supportsReplyReferences = false;
    this.supportsAttachmentEnvelope = false;
    this.supportsWorkstreamObservation = this.supportsWorkstreamEvents = false;
    this.supportsSchedules = false;
    this.supportsProviderChoiceReads = false;
    this.closeGate?.resolve();
    this.closeGate = null;
    for (const pending of [...this.pendingPermissions.values()]) pending.respond(null);
    if (transport?.isOpen()) transport.close();
  }

  get busy(): boolean { return this.activeOperations > 0 || this.pendingPermissions.size > 0; }
  get connected(): boolean { return this.agent !== null && this.transport?.isOpen() === true; }
  get busyMessages(): boolean { return this.supportsBusyMessages; }
  get artifacts(): boolean { return this.supportsArtifacts; }
  async canObserveWorkstreams(assertCurrent: () => void): Promise<boolean> {
    assertCurrent();
    await this.connect();
    assertCurrent();
    return this.supportsWorkstreamObservation;
  }
  async canPollWorkstreamEvents(assertCurrent: () => void): Promise<boolean> {
    assertCurrent();
    await this.connect();
    assertCurrent();
    return this.supportsWorkstreamEvents;
  }
  get schedules(): boolean { return this.supportsSchedules; }
  get providerChoiceReads(): boolean { return this.supportsProviderChoiceReads; }

  private closeRetiredConnectionWhenIdle(): void {
    if (!this.retireWhenIdle || this.activeOperations > 0 || this.pendingPermissions.size > 0) return;
    this.retireWhenIdle = false;
    void this.close();
  }
}

const ATTACHMENT_MIME: Record<string, string> = {
  txt: "text/plain", log: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv",
  json: "application/json", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml",
  toml: "application/toml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", pdf: "application/pdf",
  js: "text/plain", jsx: "text/plain", ts: "text/plain", tsx: "text/plain", py: "text/plain", go: "text/plain",
  rs: "text/plain", java: "text/plain", c: "text/plain", h: "text/plain", cpp: "text/plain", sh: "text/plain",
  sql: "text/plain", html: "text/plain", css: "text/plain",
};

/** Embed one browser file as an ACP resource the outward attachment owner can stage. */
export function attachmentResource(file: { name: string; type: string; bytes: Buffer }, attachmentEnvelope = false): acp.ContentBlock {
  const safeName = file.name.normalize("NFKC").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "").slice(-120) || "attachment";
  const extension = /\.([a-z0-9]+)$/i.exec(safeName)?.[1]?.toLowerCase() || "";
  const mimeType = ATTACHMENT_MIME[extension];
  if (!mimeType) throw new Error("unsupported_attachment");
  const stem = safeName.slice(0, -(extension.length + 1)).replace(/\.+/g, "_").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+/, "").slice(0, 80) || "attachment";
  const uri = `file:///desk-attachments/${randomUUID()}-${stem}.${extension}`;
  // Older guests retain text uploads exactly as before. New guests admit the bounded blob envelope.
  const binary = mimeType === "application/pdf" || mimeType.startsWith("image/");
  return attachmentEnvelope || binary
    ? { type: "resource", resource: { uri, mimeType, blob: file.bytes.toString("base64") } }
    : { type: "resource", resource: { uri, mimeType, text: file.bytes.toString("utf8") } };
}

export interface DeskAcpWorkspaceAttachment {
  /** Carries prompt streams, permission requests, and live cancellation only. */
  client: DeskAcpClient;
  /** Control and history operations stay off the prompt process; history replay cannot enter a live Run. */
  controlClient: DeskAcpClient;
  cwd: string;
  workstreamEventIncarnation?: string;
}

/** Host-verified runtime identity and launch location; never supplied by the browser. */
export interface DeskAcpRuntime {
  workspaceId: string;
  identity: string;
  cwd: string;
  workstreamEventIncarnation?: string;
  openTransport(channel: DeskAcpChannel): Promise<DeskAcpTransport>;
  verifyInitialized?(transport: DeskAcpTransport, releaseIdentity: unknown): boolean;
}

/** In-memory live channels only; Bridge remains the sole session/transcript store. */
export class DeskAcpRuntimePool {
  private static readonly MAX_WORKSPACES = 64;
  private readonly workspaces = new Map<string, { identity: string; attachment: DeskAcpWorkspaceAttachment }>();
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  private warmAttachmentChecks = 0;

  constructor(private readonly profile: DeskAcpClientProfile) {}

  async get(runtime: DeskAcpRuntime): Promise<DeskAcpWorkspaceAttachment> {
    const { workspaceId, identity, cwd, workstreamEventIncarnation } = runtime;
    const existing = this.workspaces.get(workspaceId);
    if (existing?.identity === identity) {
      const startedAt = performance.now();
      this.touch(workspaceId);
      // Desk's snapshot poll is frequent; sample one in 64 warm attachment lookups.
      if (++this.warmAttachmentChecks % 64 === 0) recordDeskLatency(this.profile.logInfo, { workspaceId, stage: "workspace_attachment", durationMs: elapsedMs(startedAt), channel: "control", cold: false, outcome: "success" }, true);
      return existing.attachment;
    }
    if (existing) void this.remove(workspaceId).catch(() => undefined);
    if (this.workspaces.size >= DeskAcpRuntimePool.MAX_WORKSPACES) throw new Error("workspace ACP capacity reached");
    const client = new DeskAcpClient(this.profile, () => runtime.openTransport("prompt"), workspaceId, "prompt", undefined, runtime.verifyInitialized);
    const controlClient = new DeskAcpClient(this.profile, () => runtime.openTransport("control"), workspaceId, "control", undefined, runtime.verifyInitialized);
    const attachment = { client, controlClient, cwd, workstreamEventIncarnation };
    this.workspaces.set(workspaceId, { identity, attachment });
    this.touch(workspaceId);
    return attachment;
  }

  hasCurrentRuntime(workspaceId: string, identity: string, expected?: DeskAcpWorkspaceAttachment): boolean {
    const current = this.workspaces.get(workspaceId);
    return current?.identity === identity
      && (!expected || current.attachment === expected);
  }

  private touch(workspaceId: string): void {
    const previous = this.idleTimers.get(workspaceId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      const attachment = this.workspaces.get(workspaceId)?.attachment;
      if (!attachment) return;
      if (attachment.client.busy || attachment.controlClient.busy) this.touch(workspaceId);
      else void this.remove(workspaceId).catch(() => undefined);
    }, 10 * 60_000);
    timer.unref?.();
    this.idleTimers.set(workspaceId, timer);
  }

  private remove(workspaceId: string): Promise<void> {
    const timer = this.idleTimers.get(workspaceId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(workspaceId);
    const attachment = this.workspaces.get(workspaceId)?.attachment;
    this.workspaces.delete(workspaceId);
    return attachment ? Promise.all([attachment.client.close(), attachment.controlClient.close()]).then(() => undefined) : Promise.resolve();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.workspaces.keys()].map((workspaceId) => this.remove(workspaceId)));
  }
}
