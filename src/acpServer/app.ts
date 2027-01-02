import * as acp from "@agentclientprotocol/sdk/unstable";
import { AgentApp } from "@agentclientprotocol/sdk/unstable";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { rm, writeFile } from "node:fs/promises";
import { createOutwardWorkstream, titleParam } from "./workstreamLifecycle.js";
import { createWhisperCppTranscriber, prepareVoiceTurn, type VoiceTranscriber } from "../voiceIngress.js";
import type { InteractiveTurnInput } from "../interactiveIngress.js";
import type {
  NewOutwardAcpSession,
  OutwardAcpSessionRecord,
} from "../repositories/outwardAcpSessionRepository.js";
import { rethrowWorkstreamRolloutRefusal, OUTWARD_ACP_EXECUTION_ERROR, type OutwardAcpPromptExecutor, type OutwardWorkstreamControl } from "./execution.js";
import { type AcpCommands } from "./commands.js";
import { OutwardAttachmentValidationError, stageOutwardAcpAttachments } from "./attachments.js";
import type { OutwardAttachmentMetadata } from "../outwardAttachmentMetadata.js";
import { listDeskArtifacts, listDeskArtifactsMany, readDeskArtifact, type DeskArtifact } from "./artifacts.js";
import type { BridgeDb } from "../db.js";
import { WORKSTREAM_EVENT_NAMES, type WorkstreamChangeLog, type WorkstreamEventPoll } from "../repositories/workstreamChangeLog.js";
import { readWorkspaceContext } from "../workspaceContext.js";
import type { CollaborationQuestionView } from "../workstreamCollaboration.js";
import { ACP_MESSAGE_SEPARATOR } from "../acp/logicalMessages.js";
import type { CollaborationPromptOrigin } from "../repositories/conversationRepository.js";
import { parseReplyTarget, type OutwardReplyReference } from "../outwardReplyReference.js";
import {
  bridgeAgentCapabilities,
  BRIDGE_ACP_AGENT_INFO,
  bridgeAgentProtocolVersion,
  type OutwardReleaseIdentity,
} from "./capabilities.js";

export interface OutwardAcpHistoryTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface OutwardAcpSessionStore {
  create(session: NewOutwardAcpSession): unknown;
  get?(sessionId: string): OutwardAcpSessionRecord | null;
  /** Durable per-conversation transcript for `session/load` replay, oldest first. */
  history?(conversationId: string): ReadonlyArray<OutwardAcpHistoryTurn>;
  /** Number of user turns excluded from bounded replay. */
  userTurnOffset?(conversationId: string): number;
  /** Durable Run authority for generated files. */
  isCompletedRun?(conversationId: string, runId: string): boolean;
  historyPage?(conversationId: string, beforeId?: number, limit?: number): {
    turns: ReadonlyArray<{ id: number; role: "user" | "assistant"; text: string; createdAt: string; ordinal: number; operationId?: string; collaborationOrigin?: CollaborationPromptOrigin; attachments?: OutwardAttachmentMetadata[]; replyTo?: OutwardReplyReference; replyTarget?: OutwardReplyReference }>;
    nextCursor: number | null;
    turnCount: number;
  };
  /** Display-only queued submissions and passive messages, never session/load replay. */
  queuedDisplay?(sessionId: string): ReadonlyArray<{ id: string; role: "user" | "assistant"; text: string; createdAt: string; state: "pending" | "cancelled" | "failed" | "complete"; admitted?: true; collaborationOrigin?: CollaborationPromptOrigin; question?: CollaborationQuestionView; attachments?: OutwardAttachmentMetadata[]; replyTo?: OutwardReplyReference; replyTarget?: OutwardReplyReference }>;
  list?(cwd: string, options: { includeArchived?: boolean }): OutwardAcpSessionRecord[];
  update?(sessionId: string, change: { title?: string; archived?: boolean }): OutwardAcpSessionRecord | null;
}

export interface OutwardAcpAgentOptions {
  /** Private transaction probe only: construct the normal initialize response, then register no other methods. */
  initializeOnly?: boolean;
  releaseIdentity?: OutwardReleaseIdentity;
  /** Only advertise when the transport admits the encoded Desk envelope. */
  attachmentEnvelope?: boolean;
  workstreamEvents?: WorkstreamChangeLog["poll"];
  sessions?: OutwardAcpSessionStore;
  /** The same opened interactive database owns durable artifact publication. */
  artifactDb?: BridgeDb;
  promptExecutor?: OutwardAcpPromptExecutor;
  workstreams?: OutwardWorkstreamControl;
  commands?: AcpCommands;
  /** Trusted process-local root; client-supplied cwd values are confined beneath it. */
  workspaceRoot?: string;
  maxWorkstreams?: number;
  /** Test override; production reuses the pinned local Whisper runtime. */
  voiceTranscriber?: VoiceTranscriber;
}

/**
 * Bridge-owned Workstream controls (#1101). ACP v1 has no standard method for
 * list/rename/archive/status/provider selection, so these use the ACP
 * extension-method namespace (leading underscore) and are advertised under
 * `agentCapabilities._meta`. Standard ACP clients never see or need them.
 */
export const WORKSTREAM_METHODS = {
  list: "_agent-bridge/workstreams/list",
  eventsPoll: "_agent-bridge/workstreams/events_poll",
  historyPage: "_agent-bridge/workstreams/history_page",
  update: "_agent-bridge/workstreams/update",
  status: "_agent-bridge/workstreams/status",
  selectProvider: "_agent-bridge/workstreams/select_provider",
  cancelDeferred: "_agent-bridge/workstreams/cancel_deferred",
  listSchedules: "_agent-bridge/schedules/list",
  manageSchedule: "_agent-bridge/schedules/manage",
  commands: "_agent-bridge/commands/list",
  runCommand: "_agent-bridge/commands/run",
  transcribeVoice: "_agent-bridge/voice/transcribe",
  listArtifacts: "_agent-bridge/artifacts/list",
  readArtifact: "_agent-bridge/artifacts/read",
} as const;


function objectParams(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw acp.RequestError.invalidParams({ field: "params" }, "params must be an object");
  }
  return params as Record<string, unknown>;
}

function stringParam(params: Record<string, unknown>, field: string, maxLength = 512): string {
  const value = params[field];
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw acp.RequestError.invalidParams({ field }, `${field} must be a non-empty string`);
  }
  return value;
}

function optionalBoolean(params: Record<string, unknown>, field: string): boolean | undefined {
  const value = params[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw acp.RequestError.invalidParams({ field }, `${field} must be a boolean`);
  return value;
}



function optionalString(params: Record<string, unknown>, field: string, maxLength: number): string | undefined {
  if (params[field] === undefined) return undefined;
  return stringParam(params, field, maxLength);
}

function workstreamView(session: OutwardAcpSessionRecord) {
  return {
    sessionId: session.sessionId,
    conversationId: session.conversationId,
    cwd: session.cwd,
    title: session.title ?? null,
    archived: Boolean(session.archivedAt),
    archivedAt: session.archivedAt ?? null,
    createdAt: session.createdAt,
  };
}

function assertConservativeSessionParams(params: { cwd: string; additionalDirectories?: string[]; mcpServers: unknown[] }): void {
  if (!isAbsolute(params.cwd)) {
    throw acp.RequestError.invalidParams({ field: "cwd" }, "session cwd must be an absolute path");
  }
  if ((params.additionalDirectories?.length ?? 0) > 0) {
    throw acp.RequestError.invalidParams(
      { field: "additionalDirectories" },
      "outward additional directories are not supported",
    );
  }
  if (params.mcpServers.length > 0) {
    throw acp.RequestError.invalidParams({ field: "mcpServers" }, "outward MCP servers are not supported");
  }
}

function authorizeWorkspacePath(cwd: string, workspaceRoot: string): string {
  if (!isAbsolute(cwd)) {
    throw acp.RequestError.invalidParams({ field: "cwd" }, "cwd must be an absolute path");
  }
  let canonical: string;
  try { canonical = realpathSync(cwd); } catch {
    throw acp.RequestError.invalidParams({ field: "cwd" }, "cwd must exist inside the authorized workspace");
  }
  const relativePath = relative(workspaceRoot, canonical);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw acp.RequestError.invalidParams({ field: "cwd" }, "cwd is outside the authorized workspace");
  }
  if (!statSync(canonical).isDirectory()) {
    throw acp.RequestError.invalidParams({ field: "cwd" }, "cwd must be a directory");
  }
  return canonical;
}

function replayUpdate(sessionId: string, turn: OutwardAcpHistoryTurn): acp.SessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: turn.role === "user" ? "user_message_chunk" : "agent_message_chunk",
      content: { type: "text", text: turn.text },
    },
  };
}

/** Client-chosen idempotency token for a queued submission; anything else is ignored. */
function boundedRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : undefined;
}

function promptText(prompt: readonly acp.ContentBlock[]): string {
  const parts = prompt.flatMap((block) => {
    if (block.type === "text") return [block.text];
    if (block.type === "resource_link") {
      return [`[ACP resource_link] ${block.name} (${block.mimeType ?? "unknown type"}): ${block.uri}`];
    }
    return [];
  });
  const text = parts.join("\n\n");
  return text || (prompt.some((block) => block.type === "image" || block.type === "resource") ? "Please review the attached files." : "");
}

/**
 * Workspace-local outward ACP agent surface. Lifecycle methods are registered
 * only when their durable/runtime owners are supplied; unsupported methods
 * otherwise stay absent and fail closed through ACP method-not-found handling.
 */
export function createOutwardAcpAgent(options: OutwardAcpAgentOptions = {}): AgentApp {
  const workspaceRoot = realpathSync(options.workspaceRoot ?? process.cwd());
  if (!statSync(workspaceRoot).isDirectory()) throw new Error("outward ACP workspace root must be a directory");
  const sessions = options.sessions;
  const artifactDb = options.artifactDb;
  const supportsLoad = Boolean(sessions?.get && sessions?.history);
  const workstreams = options.workstreams;
  const supportsWorkstreams = Boolean(workstreams && sessions?.get && sessions.list && sessions.update);
  const supportsReplyReferences = supportsWorkstreams && Boolean(sessions?.historyPage) && options.promptExecutor?.supportsBusyMessages === true
    && options.promptExecutor.supportsReplyReferences === true;
  const supportsSchedules = supportsWorkstreams && workstreams?.supportsSchedules === true && Boolean(workstreams.listSchedules && workstreams.manageSchedule);
  let app = acp.agent({ name: "agent-bridge" }).onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: bridgeAgentProtocolVersion(),
    agentCapabilities: bridgeAgentCapabilities({
      loadSession: supportsLoad,
      releaseIdentity: options.releaseIdentity,
      attachmentEnvelope: options.attachmentEnvelope,
      workstreams: supportsWorkstreams,
      workstreamEvents: supportsWorkstreams && Boolean(options.workstreamEvents),
      schedules: supportsSchedules,
      commands: supportsWorkstreams && Boolean(options.commands),
      deferredCapacity: supportsWorkstreams && options.promptExecutor?.supportsDeferredCapacity === true,
      ordinaryContinuations: supportsWorkstreams && options.promptExecutor?.supportsOrdinaryContinuations === true,
      busyMessages: supportsWorkstreams && options.promptExecutor?.supportsBusyMessages === true,
      artifacts: supportsWorkstreams && Boolean(sessions?.isCompletedRun && artifactDb),
      historyPages: supportsWorkstreams && Boolean(sessions?.historyPage),
      replyReferences: supportsReplyReferences,
    }),
    agentInfo: { ...BRIDGE_ACP_AGENT_INFO },
  }));
  if (options.initializeOnly || !sessions) return app;

  if (supportsWorkstreams) {
    const control = workstreams!;
    const getKnown = (params: Record<string, unknown>): OutwardAcpSessionRecord => {
      const session = sessions.get!(stringParam(params, "sessionId"));
      if (!session) throw acp.RequestError.invalidParams({ field: "sessionId" }, "unknown outward ACP session");
      // A Workstream is addressed within its workspace directory; a client
      // must present the matching cwd, exactly as session/load requires.
      if (session.cwd !== authorizeWorkspacePath(stringParam(params, "cwd", 4096), workspaceRoot)) {
        throw acp.RequestError.invalidParams({ field: "cwd" }, "session cwd does not match the Workstream");
      }
      return session;
    };
    if (options.workstreamEvents) {
      const poll = options.workstreamEvents;
      app = app.onRequest(WORKSTREAM_METHODS.eventsPoll, objectParams, ({ params }) => {
        const cwd = authorizeWorkspacePath(stringParam(params, "cwd", 4096), workspaceRoot);
        const cursor = params.cursor === null ? null : stringParam(params, "cursor", 1024);
        const name = optionalString(params, "name", 64) as WorkstreamEventPoll["name"];
        if (name !== undefined && !WORKSTREAM_EVENT_NAMES.includes(name)) {
          throw acp.RequestError.invalidParams({ field: "name" }, "unknown Workstream event type");
        }
        const workstreamId = optionalString(params, "workstreamId", 128);
        if (workstreamId && sessions.get!(workstreamId)?.cwd !== cwd) {
          throw acp.RequestError.invalidParams({ field: "workstreamId" }, "unknown outward ACP Workstream");
        }
        const limit = (field: string, max: number): number | undefined => {
          const n = params[field];
          if (n === undefined) return undefined;
          if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max) {
            throw acp.RequestError.invalidParams({ field }, "invalid event poll limit");
          }
          return n;
        };
        return poll(cwd, { cursor, name, workstreamId, maxEvents: limit("maxEvents", 100),
          maxAgeMs: limit("maxAgeMs", 7 * 24 * 60 * 60 * 1000), incarnation: optionalString(params, "incarnation", 256) });
      });
    }
    const authorisedArtifacts = (session: OutwardAcpSessionRecord, artifacts: readonly DeskArtifact[]) =>
      artifacts.filter(item => sessions.isCompletedRun?.(session.conversationId, item.runId));

    app = app
      .onRequest(WORKSTREAM_METHODS.historyPage, objectParams, (ctx) => {
        if (!sessions.historyPage) throw new acp.RequestError(-32601, "History pages not supported");
        const session = getKnown(ctx.params);
        const beforeId = ctx.params.beforeId;
        if (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || (beforeId as number) < 1)) {
          throw acp.RequestError.invalidParams({ field: "beforeId" }, "invalid history cursor");
        }
        const limit = ctx.params.limit;
        if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 50)) {
          throw acp.RequestError.invalidParams({ field: "limit" }, "invalid history page size");
        }
        const page = sessions.historyPage(session.conversationId, beforeId as number | undefined, limit as number | undefined);
        const messages: Array<{ id: string; role: "user" | "assistant"; text: string; createdAt: string; state: "complete" | "pending" | "cancelled" | "failed"; admitted?: boolean; operationId?: string; displayOnly?: true; collaborationOrigin?: CollaborationPromptOrigin; question?: CollaborationQuestionView; attachments?: OutwardAttachmentMetadata[]; replyTo?: OutwardReplyReference; replyTarget?: OutwardReplyReference }> = [];
        for (const turn of page.turns) {
          const id = `${session.sessionId}:${turn.role}:${turn.ordinal}`;
          const last = messages.at(-1);
          if (turn.role === "assistant" && last?.id === id) {
            last.text += (last.text && turn.text ? ACP_MESSAGE_SEPARATOR : "") + turn.text;
            last.createdAt = turn.createdAt;
            if (supportsReplyReferences && turn.replyTarget) last.replyTarget = turn.replyTarget;
          } else messages.push({ id, role: turn.role, text: turn.text, createdAt: turn.createdAt, state: "complete", ...(turn.role === "user" && turn.operationId ? { operationId: turn.operationId } : {}), ...(turn.role === "user" && turn.collaborationOrigin ? { collaborationOrigin: turn.collaborationOrigin } : {}), ...(turn.role === "user" && turn.attachments ? { attachments: turn.attachments } : {}), ...(supportsReplyReferences && turn.replyTarget ? { replyTarget: turn.replyTarget } : {}), ...(turn.replyTo ? { replyTo: turn.replyTo } : {}) });
        }
        // Display-only messages are separate from provider-facing conversation_turns.
        // Present it on the newest page; transcript cursors/ordinals remain unchanged.
        if (beforeId === undefined) messages.push(...(sessions.queuedDisplay?.(session.sessionId) ?? []).map(message => ({ ...message, displayOnly: true as const })));
        return { messages, nextCursor: page.nextCursor, hasMore: page.nextCursor !== null, turnCount: page.turnCount };
      })
      .onRequest(WORKSTREAM_METHODS.list, objectParams, async (ctx) => {
        const cwd = authorizeWorkspacePath(stringParam(ctx.params, "cwd", 4096), workspaceRoot);
        const includeArchived = optionalBoolean(ctx.params, "includeArchived") ?? false;
        const includeProviders = optionalBoolean(ctx.params, "includeProviders") ?? false;
        const observed = ctx.params.observeSessionIds;
        if (observed !== undefined && (!Array.isArray(observed) || observed.length > 32
            || observed.some(id => typeof id !== "string" || !id || id.length > 128))) {
          throw acp.RequestError.invalidParams({ field: "observeSessionIds" }, "invalid observation batch");
        }
        const listed = sessions.list!(cwd, { includeArchived }).filter(session =>
          observed === undefined || (observed as unknown[]).includes(session.sessionId));
        const statuses = control.statusMany?.(listed) ?? listed.map((session) => control.status(session));
        // Reuse the provider snapshot on a populated list; no extra discovery
        // probe or synthetic session, and legacy empty-list reads stay cheap.
        const providers = includeProviders ? statuses[0]?.providers ?? control.providerAvailability?.() : undefined;
        const artifacts = observed === undefined || !artifactDb ? undefined : await listDeskArtifactsMany(listed.map(session => session.conversationId), artifactDb);
        return {
          ...(providers === undefined ? {} : { providers }),
          workstreams: listed.map((session, index) => ({
            ...workstreamView(session),
            status: statuses[index],
            ...(artifacts ? { artifactRevision: createHash("sha256").update(JSON.stringify(
              authorisedArtifacts(session, artifacts.get(session.conversationId) ?? []).map(item => [item.id, item.availability ?? "available"]).sort(),
            )).digest("hex") } : {}),
          })),
        };
      })
      .onRequest(WORKSTREAM_METHODS.update, objectParams, (ctx) => {
        const session = getKnown(ctx.params);
        const title = titleParam(ctx.params);
        const archived = optionalBoolean(ctx.params, "archived");
        if (title === undefined && archived === undefined) {
          throw acp.RequestError.invalidParams({ field: "params" }, "nothing to update");
        }
        try {
          const updated = control.updateWorkstream({ get: id => sessions.get!(id), update: (id, change) => sessions.update!(id, change) }, session, { title, archived });
          return { workstream: workstreamView(updated!) };
        } catch (error) {
          if (archived !== undefined) throw error;
          return rethrowWorkstreamRolloutRefusal(error);
        }
      })
      .onRequest(WORKSTREAM_METHODS.status, objectParams, (ctx) => {
        const session = getKnown(ctx.params);
        const requestId = optionalString(ctx.params, "requestId", 128);
        if (requestId !== undefined && !boundedRequestId(requestId)) {
          throw acp.RequestError.invalidParams({ field: "requestId" }, "invalid request id");
        }
        const includeUsage = optionalBoolean(ctx.params, "includeUsage") ?? false;
        let context: ReturnType<typeof readWorkspaceContext> | undefined;
        if (ctx.params.context !== undefined) {
          const params = objectParams(ctx.params.context);
          const scope = stringParam(params, "scope", 16);
          if (scope !== "shared" && scope !== "workstream") throw acp.RequestError.invalidParams({ field: "scope" }, "unknown context scope");
          context = readWorkspaceContext(session.cwd, session.sessionId, scope, stringParam(params, "filename", 128));
        }
        return { workstream: workstreamView(session), status: control.status(session),
          ...(context ? { context } : {}),
          ...(requestId ? { requestEvidence: control.requestEvidence?.(session, requestId) ?? { requestId, status: "unavailable", objectiveDisposition: "unknown" } } : {}),
          ...(includeUsage ? { usage: control.usage?.(session) ?? { status: "unavailable" } } : {}) };
      })
      .onRequest(WORKSTREAM_METHODS.selectProvider, objectParams, (ctx) => {
        const session = getKnown(ctx.params);
        const status = control.selectProvider(session, stringParam(ctx.params, "provider", 64));
        return { workstream: workstreamView(session), status };
      })
      .onRequest(WORKSTREAM_METHODS.cancelDeferred, objectParams, async (ctx) => {
        if (!control.cancelDeferred) throw new acp.RequestError(-32002, "deferred Workstream cancellation is unavailable");
        const session = getKnown(ctx.params);
        return { workstream: workstreamView(session), status: await control.cancelDeferred(session) };
      });
    if (supportsSchedules) {
      app = app
        .onRequest(WORKSTREAM_METHODS.listSchedules, objectParams, (ctx) => {
          const cwd = authorizeWorkspacePath(stringParam(ctx.params, "cwd", 4096), workspaceRoot);
          return control.listSchedules!(sessions.list!(cwd, { includeArchived: true }));
        })
        .onRequest(WORKSTREAM_METHODS.manageSchedule, objectParams, async (ctx) => {
          const session = getKnown(ctx.params);
          const kind = stringParam(ctx.params, "kind", 32);
          if (kind !== "continuation" && kind !== "routine") throw acp.RequestError.invalidParams({ field: "kind" }, "unknown schedule kind");
          try {
            await control.manageSchedule!(session, kind, stringParam(ctx.params, "id"), stringParam(ctx.params, "action", 32));
          } catch (error) {
            rethrowWorkstreamRolloutRefusal(error);
          }
          return { accepted: true };
        });
    }
    // These requests resolve the Workstream on the guest and never accept
    // filesystem paths supplied by a browser/ACP client.
    app = app
      .onRequest(WORKSTREAM_METHODS.listArtifacts, objectParams, async (ctx) => {
        const session = getKnown(ctx.params);
        const offset = sessions.historyPage ? 0 : (sessions.userTurnOffset?.(session.conversationId) ?? 0);
        const artifacts = authorisedArtifacts(session, artifactDb ? await listDeskArtifacts(session.conversationId, artifactDb) : []);
        return { artifacts: artifacts
          .map((item) => ({ ...item, turnIndex: item.turnIndex - offset })) };
      })
      .onRequest(WORKSTREAM_METHODS.readArtifact, objectParams, async (ctx) => {
        const session = getKnown(ctx.params);
        const id = stringParam(ctx.params, "artifactId", 64);
        if (!artifactDb) return { status: "not_found" as const };
        const result = await readDeskArtifact(session.conversationId, id, artifactDb);
        if (result.status === "not_found" || !sessions.isCompletedRun?.(session.conversationId, result.artifact.runId))
          return { status: "not_found" as const };
        return result.status === "found" ? result : { status: result.status };
      });
    if (options.commands) {
      const commands = options.commands;
      app = app
        .onRequest(WORKSTREAM_METHODS.commands, objectParams, (ctx) => ({
          commands: commands.catalogue(getKnown(ctx.params)),
        }))
        .onRequest(WORKSTREAM_METHODS.runCommand, objectParams, async (ctx) => {
          const session = getKnown(ctx.params);
          if (control.status(session).state === "waiting") {
            const command = stringParam(ctx.params, "command", 64).replace(/^\//, "").toLowerCase();
            if (!["help", "status", "sensors", "stop", "reset", "rotate"].includes(command)) {
              throw new acp.RequestError(-32002, "deferred Workstream is waiting; cancel it before modifying");
            }
          }
          // The adapter reports its channel; ACP metadata does not authenticate the caller's identity.
          const meta = ctx.params._meta as Record<string, unknown> | undefined;
          const origin = meta?.["agent-bridge/rotate-origin"];
          return commands.run(session, {
            rotateInitiator: origin === "mcp" || origin === "desk_acp" ? origin : "acp",
            command: stringParam(ctx.params, "command", 64),
            provider: optionalString(ctx.params, "provider", 64),
            argument: optionalString(ctx.params, "argument", 16_384),
            select: optionalString(ctx.params, "select", 256),
            confirm: optionalBoolean(ctx.params, "confirm"),
          });
        });
    }
  }

  app = app.onRequest(acp.methods.agent.session.new, (ctx) => {
    assertConservativeSessionParams(ctx.params);
    const cwd = authorizeWorkspacePath(ctx.params.cwd, workspaceRoot);
    const title = titleParam({ title: ctx.params._meta?.["agent-bridge/title"] });
    try {
      return { sessionId: createOutwardWorkstream(sessions, cwd, options.maxWorkstreams, title) };
    } catch (error) {
      return rethrowWorkstreamRolloutRefusal(error);
    }
  });

  if (supportsLoad) {
    const getSessionForLoad = sessions.get!.bind(sessions);
    const history = sessions.history!.bind(sessions);
    app = app.onRequest(acp.methods.agent.session.load, async (ctx) => {
      assertConservativeSessionParams(ctx.params);
      const session = getSessionForLoad(ctx.params.sessionId);
      if (!session) {
        throw acp.RequestError.invalidParams({ field: "sessionId" }, "unknown outward ACP session");
      }
      if (session.cwd !== authorizeWorkspacePath(ctx.params.cwd, workspaceRoot)) {
        throw acp.RequestError.invalidParams({ field: "cwd" }, "session cwd does not match the loaded session");
      }
      for (const turn of history(session.conversationId)) {
        await ctx.client.notify(acp.methods.client.session.update, replayUpdate(session.sessionId, turn));
      }
      return {};
    });
  }

  // Voice is a pre-prompt operation. It never starts a Run or persists raw
  // microphone audio: Desk submits the returned text through session/prompt.
  if (sessions.get) {
    const getSessionForVoice = sessions.get.bind(sessions);
    app = app.onRequest(WORKSTREAM_METHODS.transcribeVoice, objectParams, async (ctx) => {
      const session = getSessionForVoice(stringParam(ctx.params, "sessionId"));
      if (!session) throw acp.RequestError.invalidParams({ field: "sessionId" }, "unknown outward ACP session");
      const cwd = authorizeWorkspacePath(stringParam(ctx.params, "cwd", 4096), workspaceRoot);
      if (session.cwd !== cwd) throw acp.RequestError.invalidParams({ field: "cwd" }, "session cwd does not match the Workstream");
      const format = stringParam(ctx.params, "mimeType", 128).toLowerCase().split(";")[0]!.trim();
      const extensions: Record<string, string> = {
        "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a",
        "audio/wav": "wav", "audio/mpeg": "mp3",
      };
      const extension = extensions[format];
      if (!extension) throw acp.RequestError.invalidParams({ field: "mimeType" }, "unsupported voice recording format");
      const encoded = ctx.params.audioBase64;
      const maximum = 8 * 1024 * 1024;
      if (typeof encoded !== "string" || !encoded || encoded.length > Math.ceil(maximum / 3) * 4
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
        throw acp.RequestError.invalidParams({ field: "audioBase64" }, "invalid or oversized voice recording");
      }
      const audio = Buffer.from(encoded, "base64");
      if (audio.byteLength === 0 || audio.byteLength > maximum || audio.toString("base64") !== encoded) {
        throw acp.RequestError.invalidParams({ field: "audioBase64" }, "invalid or oversized voice recording");
      }
      const input: InteractiveTurnInput = {
        surfaceIdentity: "desk:outward-acp", chatKey: session.sessionId,
        actorId: "desk", messageId: randomUUID(), text: "",
        delivery: { chatId: session.sessionId, chatType: "private" },
        attachments: [{ kind: "audio", fileId: "desk-voice", fileName: `recording.${extension}`,
          mimeType: format, fileSize: audio.byteLength }],
      };
      const prepared = await prepareVoiceTurn(input, {
        transcriber: options.voiceTranscriber ?? createWhisperCppTranscriber(),
        signal: ctx.signal, workspaceDir: session.executionCwd ?? cwd, maxAudioBytes: maximum,
        stager: { async stage({ operationDir }) {
          const path = join(operationDir, `recording.${extension}`);
          await writeFile(path, audio, { mode: 0o600 });
          return path;
        } },
      });
      if (prepared.kind === "ready") return { text: prepared.turn.text };
      if (prepared.kind === "failed" && prepared.retainedAttachmentPath) {
        await rm(dirname(prepared.retainedAttachmentPath), { recursive: true, force: true });
      }
      throw new acp.RequestError(-32002,
        prepared.kind === "cancelled" ? "Voice transcription cancelled"
          : prepared.kind === "unavailable" ? prepared.reason
          : "Voice transcription failed");
    });
  }

  if (!options.promptExecutor || !sessions.get) return app;
  const promptExecutor = options.promptExecutor;
  const getSession = sessions.get.bind(sessions);
  app = app.onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const session = getSession(ctx.params.sessionId);
    if (!session) {
      throw acp.RequestError.invalidParams(
        { field: "sessionId" },
        "unknown outward ACP session",
      );
    }
    const authorizedCwd = authorizeWorkspacePath(session.cwd, workspaceRoot);
    const prompt = promptText(ctx.params.prompt);
    const requestId = boundedRequestId(ctx.params._meta?.["agent-bridge/request-id"]);
    // The trusted MCP host supplies a display name; an empty name means MCP with no registered label.
    const mcpName = ctx.params._meta?.["agent-bridge/mcp-origin"];
    const mcpOrigin = typeof mcpName === "string" ? mcpName.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100) : undefined;
    const busyMessages = supportsWorkstreams && promptExecutor.supportsBusyMessages === true
      && ctx.params._meta?.["agent-bridge/busy-messages"] === 1;
    if (busyMessages && !requestId) {
      throw acp.RequestError.invalidParams({ field: "_meta.agent-bridge/request-id" }, "busy-message opt-in requires a stable request ID");
    }
    const replyTarget = ctx.params._meta?.["agent-bridge/reply-target"];
    if (replyTarget !== undefined && (!supportsReplyReferences || !busyMessages || !parseReplyTarget(replyTarget))) {
      throw acp.RequestError.invalidParams({ field: "_meta.agent-bridge/reply-target" }, "invalid or unsupported reply reference");
    }
    try {
      return await stageOutwardAcpAttachments(authorizedCwd, ctx.params.prompt, (attachments, runId, attachmentMetadata) => promptExecutor.execute({
        session,
        prompt: attachments.length
          ? `${prompt}\n\n${attachments.map((path) => `[Attached file: ${basename(path)}]`).join("\n")}`
          : prompt,
        attachments,
        attachmentMetadata,
        ...(runId ? { runId } : {}),
        signal: ctx.signal,
        deferCapacity: ctx.params._meta?.["agent-bridge/defer-capacity"] === 1,
        ordinaryContinuations: supportsWorkstreams && promptExecutor.supportsOrdinaryContinuations === true
          && ctx.params._meta?.["agent-bridge/ordinary-continuations"] === 1,
        busyMessages,
        requestId,
        ...(typeof replyTarget === "string" ? { replyTarget } : {}),
        mcpOrigin,
        answerPreview: ctx.params._meta?.["agent-bridge/answer-preview"] === 1,
        interimCommentary: ctx.params._meta?.["agent-bridge/interim-commentary"] === 1,
        onUpdate: (update) => ctx.client.notify(acp.methods.client.session.update, {
          sessionId: session.sessionId,
          update,
        }),
      }));
    } catch (error) {
      if (error instanceof acp.RequestError) throw error;
      if (error instanceof OutwardAttachmentValidationError) {
        throw acp.RequestError.invalidParams({ field: "prompt" }, error.message);
      }
      throw new acp.RequestError(OUTWARD_ACP_EXECUTION_ERROR, "outward ACP prompt execution failed", {
        sessionId: session.sessionId,
      });
    }
  });

  return app.onNotification(acp.methods.agent.session.cancel, async (ctx) => {
    const session = getSession(ctx.params.sessionId);
    if (!session) return;
    await promptExecutor.cancelActive(session);
  });
}
