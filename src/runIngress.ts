/**
 * Authenticated, provider-neutral ingress for one ordinary surface-neutral Run.
 * This module owns request validation and durable deduplication only. Provider
 * execution, locking, provider lifecycle, fencing, and terminal Run state remain in
 * BridgeEngine and EventStore.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import type { BridgeDb, ExecutionLaneHandle } from "./db.js";
import type { RouteableBotKind } from "./types.js";
import type { BridgeEngine, SurfaceNeutralTurnInput } from "./engine.js";
import { rolloutAllowsNativeDispatch, isRolloutAdmissionRefusal, RolloutAdmissionError } from "./rolloutAdmissionGate.js";
import { EventStore } from "./events/store.js";
import type { BridgeEvent } from "./events/types.js";

// The existing receipt schema deliberately allows only the two durable
// ingress sources. This generic capability uses the existing autonomous
// source without adding a new persistence concept.
export const RUN_INGRESS_SOURCE = "autonomous" as const;
export const RUN_INGRESS_EVENT_KIND = "ordinary_run" as const;
export const RUN_INGRESS_SURFACE = "run-ingress" as const;
const RUN_INGRESS_STARTED_SETTING_PREFIX = "run-ingress:execution-started:";

export function runIngressExecutionStartedKey(runId: string): string {
  return `${RUN_INGRESS_STARTED_SETTING_PREFIX}${runId}`;
}
const MAX_REQUEST_BYTES = 16_384;
const MAX_PROMPT_CHARS = 12_000;
const MAX_RESULT_CHARS = 8_000;
const MAX_ERROR_CHARS = 256;

export interface RunIngressRequest {
  requestId: string;
  idempotencyKey: string;
  scopeKey: string;
  prompt: string;
  token: string;
  occurredAt?: string;
}

export interface AcceptedRunIngressRequest {
  receiptId: number;
  runId: string;
  created: boolean;
}

export interface RunIngressResponse {
  runId: string;
  status: "done" | "failed" | "cancelled";
  result?: string;
  errorClass?: "authentication" | "invalid_request" | "execution" | "ambiguous" | "rollout_in_progress";
}

export type RunIngressEngine = Pick<BridgeEngine, "executeSurfaceNeutralTurn">;

export class RunIngressAuthenticationError extends Error {}
export class RunIngressRequestError extends Error {}

function bounded(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function requireBoundedString(name: string, value: unknown, max: number, pattern?: RegExp): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || (pattern && !pattern.test(value))) {
    throw new RunIngressRequestError(`invalid ${name}`);
  }
  return value;
}

function validateRequest(input: RunIngressRequest): void {
  requireBoundedString("requestId", input.requestId, 128, /^[A-Za-z0-9._:-]+$/);
  requireBoundedString("idempotencyKey", input.idempotencyKey, 256, /^[A-Za-z0-9._:/-]+$/);
  requireBoundedString("scopeKey", input.scopeKey, 128, /^[A-Za-z0-9._:-]+$/);
  requireBoundedString("prompt", input.prompt, MAX_PROMPT_CHARS);
  if (input.occurredAt !== undefined) requireBoundedString("occurredAt", input.occurredAt, 64);
  if (Buffer.byteLength(JSON.stringify({ ...input, token: "[redacted]" }), "utf8") > MAX_REQUEST_BYTES) {
    throw new RunIngressRequestError("request exceeds size limit");
  }
}

function runChatKey(scopeKey: string): string {
  return `${RUN_INGRESS_SURFACE}:${scopeKey}`;
}

export function acceptRunIngressRequest(
  db: BridgeDb,
  input: RunIngressRequest,
  options: { expectedToken?: string; bot?: RouteableBotKind; runId?: () => string; now?: () => string },
): AcceptedRunIngressRequest {
  if (!options.expectedToken || input.token !== options.expectedToken) {
    throw new RunIngressAuthenticationError("run ingress authentication failed");
  }
  validateRequest(input);
  return db.runInTransaction(() => {
    if (!rolloutAllowsNativeDispatch(db.raw)) throw new RolloutAdmissionError();
    // Accept creates the Run before its lane is taken: settle a dead owner's
    // lane only after the rollout admission check, inside this transaction.
    db.recoverLane(RUN_INGRESS_SURFACE, runChatKey(input.scopeKey));
    const existing = db.getEventReceiptByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      if (existing.source !== RUN_INGRESS_SOURCE || existing.event_kind !== RUN_INGRESS_EVENT_KIND || existing.authority_scope !== "ordinary-run") {
        throw new RunIngressRequestError("idempotency key belongs to another receipt authority");
      }
      if (!existing.run_id) throw new Error("run ingress receipt has no linked Run");
      const run = db.getRun(existing.run_id);
      if (!run || run.surface_identity !== RUN_INGRESS_SOURCE || run.chat_id !== runChatKey(input.scopeKey)) {
        throw new RunIngressRequestError("idempotency key belongs to another ingress scope");
      }
      return { receiptId: existing.id, runId: existing.run_id, created: false };
    }
    const receipt = db.createEventReceipt({
      event_id: input.requestId,
      source: RUN_INGRESS_SOURCE,
      event_kind: RUN_INGRESS_EVENT_KIND,
      idempotency_key: input.idempotencyKey,
      occurred_at: input.occurredAt ?? new Date().toISOString(),
      received_at: options.now?.() ?? new Date().toISOString(),
      payload_json: JSON.stringify({ scopeKey: input.scopeKey, prompt: input.prompt }),
      authority_scope: "ordinary-run",
    });
    const runId = options.runId?.() ?? randomUUID();
    db.insertRun(runId, { surfaceIdentity: RUN_INGRESS_SOURCE, chatKey: runChatKey(input.scopeKey) }, options.bot ?? "claude");
    db.linkEventReceiptRun(receipt.id, runId);
    return { receiptId: receipt.id, runId, created: true };
  });
}

function terminalResponse(db: BridgeDb, runId: string): RunIngressResponse | null {
  const run = db.getRun(runId);
  if (!run || run.status === "running") return null;
  if (run.status === "done") {
    const completed = db.getEventsForRun(runId).find((event) => event.type === "run.completed");
    let payload: { text?: unknown } = {};
    try {
      payload = completed ? JSON.parse(String(completed.payload_json)) as { text?: unknown } : {};
    } catch {
      return { runId, status: "failed", errorClass: "ambiguous" };
    }
    return { runId, status: "done", result: typeof payload.text === "string" ? bounded(payload.text, MAX_RESULT_CHARS) : "" };
  }
  return {
    runId,
    status: run.status === "cancelled" ? "cancelled" : "failed",
    errorClass: run.status === "cancelled" ? "ambiguous" : run.error === "workspace_rollout_in_progress" ? "rollout_in_progress" : "execution",
  };
}

export async function executeRunIngressRequest(
  db: BridgeDb,
  receiptId: number,
  engine: RunIngressEngine,
  options: { bot?: RouteableBotKind } = {},
): Promise<RunIngressResponse> {
  const receipt = db.getEventReceipt(receiptId);
  if (!receipt?.run_id) throw new Error("run ingress receipt has no linked Run");
  const runId = receipt.run_id;
  const existing = terminalResponse(db, runId);
  if (existing) return existing;
  if (db.getSetting(runIngressExecutionStartedKey(runId)) !== null) {
    return { runId, status: "failed", errorClass: "ambiguous" };
  }
  let payload: { scopeKey: string; prompt: string };
  try {
    const parsed = JSON.parse(receipt.payload_json) as Partial<typeof payload>;
    if (typeof parsed.scopeKey !== "string" || typeof parsed.prompt !== "string") throw new Error("invalid persisted request");
    payload = parsed as { scopeKey: string; prompt: string };
  } catch {
    db.updateRunFailed(runId, "run ingress request is malformed");
    db.recordEventReceiptResult(receiptId, { status: "failed", result_reference: runId, error_class: "ambiguous" });
    return { runId, status: "failed", errorClass: "ambiguous" };
  }
  const chatKey = runChatKey(payload.scopeKey);
  // The receipt/Run can be accepted just before closure. Claim the lane and
  // existing execution-start marker together; a competing duplicate cannot
  // settle an already-claimed Run as if it had never begun.
  let admission: ExecutionLaneHandle | RunIngressResponse | null;
  try {
    admission = db.runInTransaction(() => {
      const terminal = terminalResponse(db, runId);
      if (terminal) return terminal;
      if (db.getSetting(runIngressExecutionStartedKey(runId)) !== null) return null;
      if (!rolloutAllowsNativeDispatch(db.raw)) throw new RolloutAdmissionError();
      const lane = db.acquireLock(RUN_INGRESS_SURFACE, chatKey);
      if (!lane) return null;
      const recovered = terminalResponse(db, runId);
      if (recovered) { db.unlock(lane); return recovered; }
      try {
        db.setSetting(runIngressExecutionStartedKey(runId), JSON.stringify({ runId }));
      } catch (error) {
        if (isRolloutAdmissionRefusal(error)) throw error;
        db.updateRunFailed(runId, "run ingress admission failed");
        db.recordEventReceiptResult(receiptId, { status: "failed", result_reference: runId, error_class: "ambiguous" });
        db.unlock(lane);
        return { runId, status: "failed", errorClass: "ambiguous" } as const;
      }
      return lane;
    });
  } catch (error) {
    // A failed transaction rolls back both new lane and start evidence. Only
    // settle a still-unstarted exact Run under the same immediate DB owner.
    if (!isRolloutAdmissionRefusal(error)) throw error;
    return db.runInTransaction(() => {
      const terminal = terminalResponse(db, runId);
      if (terminal) return terminal;
      const current = db.getEventReceipt(receiptId);
      if (current?.run_id !== runId || current.source !== RUN_INGRESS_SOURCE || current.event_kind !== RUN_INGRESS_EVENT_KIND || current.authority_scope !== "ordinary-run" || current.status !== "run_created"
        || db.getSetting(runIngressExecutionStartedKey(runId)) !== null || db.hasExecutionLaneLock(RUN_INGRESS_SURFACE, chatKey)) return { runId, status: "failed", errorClass: "ambiguous" };
      db.updateRunFailed(runId, "workspace_rollout_in_progress");
      db.recordEventReceiptResult(receiptId, { status: "failed", result_reference: runId, error_class: "rollout_in_progress" });
      return { runId, status: "failed", errorClass: "rollout_in_progress" };
    });
  }
  if (!admission) return { runId, status: "failed", errorClass: "ambiguous" };
  if ("status" in admission) return admission;
  const lane = admission;
  const eventStore = new EventStore(db, { surfaceIdentity: RUN_INGRESS_SURFACE, chatKey }, runId);
  const collect = (event: BridgeEvent) => event.type === "run.completed" ? eventStore.queueCompleted(event) : eventStore.collect(event);
  try {
    const current = terminalResponse(db, runId);
    if (current) return current;
    const eventContext: NonNullable<SurfaceNeutralTurnInput["eventContext"]> = {
      runId,
      bot: options.bot ?? "claude",
      chatId: chatKey,
      chatKey,
      threadId: undefined,
      serviceId: lane.serviceId,
      acquisitionId: lane.acquisitionId,
    };
    await engine.executeSurfaceNeutralTurn({
      prompt: payload.prompt,
      sessionId: null,
      chatId: 0,
      chatKey,
      laneHandle: lane,
      runId,
      eventContext,
      collect,
      onProviderExecutionStarted: () => undefined,
    });
    eventStore.finalize();
    const terminal = terminalResponse(db, runId);
    if (!terminal) {
      db.recordEventReceiptResult(receiptId, { status: "failed", result_reference: runId, error_class: "ambiguous" });
      return { runId, status: "failed", errorClass: "ambiguous" };
    }
    db.recordEventReceiptResult(receiptId, {
      status: terminal.status === "done" ? "completed" : "failed",
      result_reference: runId,
      error_class: terminal.status === "done" ? null : (terminal.errorClass ?? "execution"),
    });
    return terminal;
  } catch (error) {
    eventStore.finalize();
    if (db.getRun(runId)?.status === "running") {
      db.updateRunFailed(runId, "run ingress execution failed");
    }
    const terminal = terminalResponse(db, runId);
    db.recordEventReceiptResult(receiptId, { status: "failed", result_reference: runId, error_class: terminal?.errorClass === "ambiguous" ? "ambiguous" : "execution" });
    return terminal ?? { runId, status: "failed", errorClass: "execution" };
  } finally {
    db.unlock(lane);
  }
}

interface WireResponse { ok: boolean; response?: RunIngressResponse; error?: string }

export class RunIngressServer {
  private server: Server | null = null;
  private readonly requests = new Set<Promise<void>>();
  constructor(private readonly options: {
    socketPath: string;
    expectedToken: string;
    accept: (request: RunIngressRequest) => AcceptedRunIngressRequest;
    execute: (receiptId: number) => Promise<RunIngressResponse>;
  }) {}

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer({ allowHalfOpen: true }, (socket) => {
      let raw = "";
      let receivedBytes = 0;
      let settled = false;
      socket.setEncoding("utf8");
      socket.on("error", () => {
        settled = true;
        raw = "";
      });
      socket.on("data", (chunk) => {
        if (settled) return;
        receivedBytes += Buffer.byteLength(chunk, "utf8");
        if (receivedBytes > MAX_REQUEST_BYTES) {
          settled = true;
          raw = "";
          socket.destroy();
          return;
        }
        raw += chunk;
      });
      socket.on("end", () => {
        if (settled || socket.destroyed) return;
        settled = true;
        const request = this.handle(raw)
          .then((response) => {
            if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
          })
          .catch(() => {
            if (!socket.destroyed) socket.destroy();
          });
        this.requests.add(request);
        void request.then(() => this.requests.delete(request), () => this.requests.delete(request));
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.options.socketPath, () => {
        this.server!.off("error", reject);
        chmodSync(this.options.socketPath, 0o600);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.allSettled(this.requests);
    try { unlinkSync(this.options.socketPath); } catch { /* already removed */ }
  }

  private async handle(raw: string): Promise<WireResponse> {
    try {
      const request = JSON.parse(raw) as RunIngressRequest;
      if (request.token !== this.options.expectedToken) throw new RunIngressAuthenticationError("run ingress authentication failed");
      if (!this.server) throw new RolloutAdmissionError();
      const accepted = this.options.accept(request);
      return { ok: true, response: await this.options.execute(accepted.receiptId) };
    } catch (error) {
      const message = isRolloutAdmissionRefusal(error) ? "workspace_rollout_in_progress"
        : error instanceof RunIngressRequestError || error instanceof RunIngressAuthenticationError
          ? error.message : "run ingress request failed";
      return { ok: false, error: bounded(message, MAX_ERROR_CHARS) };
    }
  }
}
