import * as acp from "@agentclientprotocol/sdk/unstable";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync, realpathSync, statSync } from "node:fs";
import { Readable, Writable } from "node:stream";


interface FakeSession {
  history: Array<{ role: "user" | "agent"; text: string }>;
  pending: AbortController | null;
}

export interface FakeAcpAgentOptions {
  loadSession?: boolean;
  systemPrompt?: acp.SessionCapabilities["systemPrompt"];
  onSessionSystemPrompt?: (prompt: acp.SystemPrompt | null | undefined) => void;
  resume?: boolean;
  close?: boolean;
  permissionOn?: string;
  onClose?: () => void;
  initializeError?: Error;
  /** Emit only the context usage_update notification; send no token_usage. */
  usageUpdateOnly?: boolean;
  /** Pre-2.16 `usage` field on the prompt response. */
  promptResponseUsage?: Record<string, number>;
  /** Replace the default token_usage with these updates (sessionId defaults to the prompt's session). */
  usageStream?: ReadonlyArray<{ sessionId?: string; update: acp.SessionUpdate }>;
  contextOnResume?: { used: number; size: number };
  contextOnLoad?: { used: number; size: number };
  childContextDuringPrompt?: { used: number; size: number };
  cachedWriteTokens?: number;
  onInitialize?: (capabilities: acp.ClientCapabilities) => void;
  notices?: ReadonlyArray<{ severity: "info" | "warning" | "error"; title: string; description?: string }>;
  /** Negotiated agentCapabilities.promptCapabilities. Omitted fields default to unsupported. */
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  /**
   * Advertise the ACP steering extension (`InitializeResponse._meta.steering.supported`)
   * and implement `_session/steering` per the wire protocol: injects into a
   * pending prompt (`outcome: "injected"`), or honors the host's opt-in idle
   * fallback (`_meta.steering.idleBehavior === "promptRequired"`) by returning
   * `{ outcome: "promptRequired", reason: "noRunningTurn" }` without starting
   * any work when the session has no in-flight prompt.
   */
  steeringSupported?: boolean;
}

interface SteerRequestShape {
  sessionId: string;
  prompt: Array<{ type: string; text?: string }>;
  _meta?: { steering?: { idleBehavior?: "promptRequired" } } | null;
}

function persistSessions(sessions: Map<string, FakeSession>): void {
  const path = process.env.FAKE_ACP_STORE;
  if (!path) return;
  writeFileSync(path, JSON.stringify([...sessions.entries()].map(([id, session]) => [id, { history: session.history }])));
}

function effortConfigOption(currentValue: string): acp.SessionConfigOption {
  return {
    id: "effort",
    name: "Effort",
    type: "select",
    currentValue,
    options: ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value })),
  };
}

function fakeModelOptions(currentValue = "fixture-model-0"): acp.SessionConfigOption[] {
  if (!process.env.FAKE_ACP_MODELS) return [];
  return [{ id: "model", name: "Model", category: "model", type: "select", currentValue,
    options: Array.from({ length: 15 }, (_, index) => ({ value: `fixture-model-${index}`, name: `Fixture Model ${index}` })) }];
}

function restoreSessions(): Map<string, FakeSession> {
  const path = process.env.FAKE_ACP_STORE;
  const sessions = new Map<string, FakeSession>();
  if (!path || !existsSync(path)) return sessions;
  const rows = JSON.parse(readFileSync(path, "utf8")) as Array<[string, { history: FakeSession["history"] }]>;
  for (const [id, session] of rows) sessions.set(id, { history: session.history, pending: null });
  return sessions;
}

export function createFakeAcpAgent(options: FakeAcpAgentOptions = {}): acp.AgentApp {
  const sessions = restoreSessions();

  const get = (sessionId: string): FakeSession => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    return session;
  };

  let tokenUsageAdvertised = false;
  const fake = acp.agent({ name: "fake-acp-agent" })
    .onRequest(acp.methods.agent.initialize, async (ctx) => {
      options.onInitialize?.(ctx.params.clientCapabilities);
      tokenUsageAdvertised = Boolean(ctx.params.clientCapabilities?.session?.tokenUsage);
      if (options.initializeError) throw options.initializeError;
      return {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: options.loadSession ?? true,
          sessionCapabilities: {
            ...(options.resume ? { resume: {} } : {}),
            ...(options.close ? { close: {} } : {}),
            ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
          },
          ...(options.promptCapabilities ? { promptCapabilities: options.promptCapabilities } : {}),
        },
        ...(options.steeringSupported ? { _meta: { steering: { supported: true } } } : {}),
      };
    })
    .onRequest(acp.methods.agent.session.new, async (ctx) => {
      options.onSessionSystemPrompt?.(ctx.params.systemPrompt);
      const sessionId = `acp-${randomUUID()}`;
      sessions.set(sessionId, { history: [], pending: null });
      persistSessions(sessions);
      return {
        sessionId,
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "read-only", name: "Read Only" },
            { id: "agent-full-access", name: "Full Access" },
            { id: "ask", name: "Ask" },
            { id: "agent", name: "Agent" },
          ],
        },
        // Advertised so Bridge's per-provider effort session config (real
        // claude-acp requires this) can be applied against this fixture
        // regardless of which provider identity is driving it.
        configOptions: [effortConfigOption("medium"), ...fakeModelOptions()],
      };
    })
    .onRequest(acp.methods.agent.session.load, async (ctx) => {
      options.onSessionSystemPrompt?.(ctx.params.systemPrompt);
      const session = get(ctx.params.sessionId);
      if (options.contextOnLoad) await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: "usage_update", ...options.contextOnLoad },
      });
      for (const item of session.history) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: item.role === "user" ? "user_message_chunk" : "agent_message_chunk",
            content: { type: "text", text: item.text },
          },
        });
      }
      return {
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "read-only", name: "Read Only" },
            { id: "agent-full-access", name: "Full Access" },
            { id: "ask", name: "Ask" },
            { id: "agent", name: "Agent" },
          ],
        },
        configOptions: [effortConfigOption("medium"), ...fakeModelOptions()],
      };
    })
    .onRequest(acp.methods.agent.session.setMode, async () => {
      return {};
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
      if (process.env.FAKE_ACP_CONFIG_LOG) appendFileSync(process.env.FAKE_ACP_CONFIG_LOG, JSON.stringify(ctx.params) + "\n");
      return { configOptions: [effortConfigOption(ctx.params.value), ...fakeModelOptions(ctx.params.value)] };
    })
    .onRequest(acp.methods.agent.session.resume, async (ctx) => {
      options.onSessionSystemPrompt?.(ctx.params.systemPrompt);
      // ACP v1: session/resume never replays previous messages, unlike
      // session/load. Optional occupancy reports current context, not history.
      get(ctx.params.sessionId);
      if (options.contextOnResume) await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: "usage_update", ...options.contextOnResume },
      });
      return {
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "read-only", name: "Read Only" },
            { id: "agent-full-access", name: "Full Access" },
            { id: "ask", name: "Ask" },
            { id: "agent", name: "Agent" },
          ],
        },
      };
    })
    .onRequest(acp.methods.agent.session.close, async () => {
      options.onClose?.();
      return {};
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const session = get(ctx.params.sessionId);
      session.pending?.abort();
      session.pending = new AbortController();
      const text = ctx.params.prompt
        .map((block) => block.type === "text" ? block.text : "")
        .join("");
      session.history.push({ role: "user", text });

      if (process.env.FAKE_ACP_EXECUTION_LOG) appendFileSync(process.env.FAKE_ACP_EXECUTION_LOG, `${JSON.stringify(text)}\n`);
      if (process.env.FAKE_ACP_BLOCKS_LOG) appendFileSync(process.env.FAKE_ACP_BLOCKS_LOG, JSON.stringify(ctx.params.prompt) + "\n");
      if (text.includes("DETACHED_CONTAINMENT_FIXTURE")) {
        const pidFile = process.env.FAKE_ACP_DETACHED_PID;
        if (!pidFile) throw new Error("FAKE_ACP_DETACHED_PID is required");
        const child = spawn(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", pidFile],
          { detached: true, stdio: "ignore" });
        child.unref();
        while (!existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 10));
      }

      if (text.includes("THROW_PROVIDER_PERMISSION_ERROR")) {
        throw acp.RequestError.internalError({ message: "MCP tool permission denied: unauthorized" });
      }
      if (text.includes("THROW_PROVIDER_AUTH_REQUIRED")) {
        throw acp.RequestError.authRequired();
      }
      if (text.includes("THROW_CLAUDE_REFRESH_FAILURE")) {
        throw acp.RequestError.internalError(undefined, "Failed to refresh OAuth token: invalid_grant");
      }

      if (text.includes("THROW_CREDENTIAL_ERROR")) {
        throw acp.RequestError.internalError({
          message: "usage limit reached",
          additionalDetails: `credential=${process.env.CODEX_API_KEY ?? "none"}`,
          codexErrorInfo: "usageLimitExceeded",
        });
      }

      // Deterministic single-shot capacity-exhaustion trigger for exercising
      // Bridge's own provider fallback across two distinct spawned processes,
      // independent of provider identity (this fixture has none): the first
      // process to see this prompt text throws a fallback-eligible error and
      // leaves a marker; every later process (a different attempt/provider)
      // finds the marker and proceeds normally.
      if (text.includes("FAIL_ONCE_THEN_SUCCEED")) {
        const marker = process.env.FAKE_ACP_FAIL_ONCE_MARKER;
        if (!marker) throw new Error("FAKE_ACP_FAIL_ONCE_MARKER is required for FAIL_ONCE_THEN_SUCCEED");
        if (!existsSync(marker)) {
          writeFileSync(marker, "1");
          throw acp.RequestError.internalError({
            message: "usage limit reached",
            codexErrorInfo: "usageLimitExceeded",
          });
        }
      }

      if (text.includes("CANCEL_WITH_OUTPUT")) {
        const outputFile = process.env.FAKE_ACP_OUTPUT_FILE;
        if (!outputFile) throw new Error("FAKE_ACP_OUTPUT_FILE is required for CANCEL_WITH_OUTPUT");
        writeFileSync(outputFile, "partial output from provider-cancelled turn");
        return { stopReason: "cancelled" };
      }

      if (process.env.FAKE_ACP_DESK_ARTIFACT === "1" && text.includes("DESK_FIXTURE_ARTIFACT")) {
        // Only the real Run-specific delivery folder advertised by Bridge;
        // never a user-supplied path or an arbitrary absolute fixture path.
        const marker = /If you are explicitly asked to share or generate a file for the user, save it to (\/tmp\/bridge-out\/[^\s/]+) (?:—|\(the Bridge delivery folder)/.exec(text);
        const folder=marker?.[1], runId=process.env.AGENT_BRIDGE_RUN_ID;
        if(!folder || !runId || !folder.endsWith("-"+runId) || realpathSync(folder)!==folder || !statSync(folder).isDirectory()) throw new Error("Desk fixture delivery folder not proved");
        writeFileSync(folder+"/fixture-image.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=","base64"));
      }
      if (text.includes("EMPTY_END_TURN")) {
        return { stopReason: "end_turn" };
      }

      if (text.includes("KILL_UNCANCELLABLE")) {
        const outputFile = process.env.FAKE_ACP_OUTPUT_FILE;
        if (!outputFile) throw new Error("FAKE_ACP_OUTPUT_FILE is required for KILL_UNCANCELLABLE");
        writeFileSync(outputFile, "partial output from a turn that never acknowledges cancellation");
        // Deliberately ignores both the session cancel notification and the
        // ACP request's abort signal so the only way Bridge can end this
        // turn is a hard process kill (SIGTERM/SIGKILL) that severs the
        // stdio transport mid-request — reproducing a provider attempt that
        // throws instead of returning a graceful stopReason: "cancelled".
        await new Promise<void>(() => {});
      }

      if (text.includes("HANG")) {
        await new Promise<void>((resolve) => {
          const done = () => resolve();
          session.pending?.signal.addEventListener("abort", done, { once: true });
          ctx.signal.addEventListener("abort", done, { once: true });
        });
        return { stopReason: "cancelled" };
      }

      if (text.includes("WAIT_FOR_RELEASE")) {
        const startedFile = process.env.FAKE_ACP_STARTED_FILE;
        const releaseFile = process.env.FAKE_ACP_RELEASE_FILE;
        if (!startedFile || !releaseFile) throw new Error("WAIT_FOR_RELEASE requires start and release files");
        writeFileSync(startedFile, "started");
        while (!existsSync(releaseFile)) {
          if (session.pending?.signal.aborted || ctx.signal.aborted) return { stopReason: "cancelled" };
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }

      const permissionLog = process.env.FAKE_ACP_PERMISSION_LOG;
      const permissionKinds: Array<"read" | "edit"> = permissionLog ? ["read", "edit"]
        : options.permissionOn && text.includes(options.permissionOn) ? ["edit"] : [];
      const decisions: Record<string, string> = {};
      for (const kind of permissionKinds) {
        const { outcome } = await ctx.client.request(acp.methods.client.session.requestPermission, {
          sessionId: ctx.params.sessionId,
          toolCall: {
            toolCallId: `call-perm-${kind}`,
            title: kind === "read" ? "Read file" : "Edit file",
            kind,
            status: "pending",
          },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject once", kind: "reject_once" },
          ],
        });
        decisions[kind] = outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
      }
      if (permissionLog) {
        appendFileSync(permissionLog, JSON.stringify({
          runId: process.env.AGENT_BRIDGE_RUN_ID,
          provider: process.env.AGENT_BRIDGE_PROVIDER,
          ...decisions,
        }) + "\n");
      }

      for (const notice of options.notices ?? []) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "notice",
            ...notice,
            _meta: { providerSecret: "notice-update-secret" },
          } as acp.SessionUpdate,
          _meta: { providerSecret: "notice-envelope-secret" },
        } as acp.SessionNotification);
      }
      if (text.includes("CLAUDE_INTERIM_FIXTURE") || text.includes("AGY_INTERIM_FIXTURE")) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "claude-activity",
            title: "cat /secret/raw-command-argument secret-fixture-value",
            kind: "execute",
            status: "in_progress",
            rawInput: { [text.includes("AGY_INTERIM_FIXTURE") ? "toolSummary" : "description"]: "Inspecting secret-fixture-value", command: "cat /secret/raw-command-argument" },
          },
        });
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "thinking",
          kind: "think",
          status: "completed",
          ...(process.env.FAKE_ACP_SECRET_PROBE
            ? {
              rawInput: { command: `curl -H "Authorization: Bearer ${process.env.FAKE_ACP_SECRET_PROBE}"` },
              rawOutput: { body: `used key ${process.env.FAKE_ACP_SECRET_PROBE}` },
            }
            : {}),
        },
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: "usage_update", used: 12, size: 100_000 },
      });
      // Like a real agent, send token_usage only to a client that advertised session.tokenUsage.
      if (tokenUsageAdvertised && !options.usageUpdateOnly) {
        const stream = options.usageStream ?? [{ update: {
          sessionUpdate: "token_usage",
          usage: { totalTokens: 12, inputTokens: 4, outputTokens: 8, thoughtTokens: 1,
            ...(options.cachedWriteTokens === undefined ? {} : { cachedWriteTokens: options.cachedWriteTokens }) },
        } as acp.SessionUpdate }];
        for (const item of stream) {
          await ctx.client.notify(acp.methods.client.session.update, {
            sessionId: item.sessionId ?? ctx.params.sessionId,
            update: item.update,
          });
        }
      }
      if (options.childContextDuringPrompt) await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: "fixture-child-session",
        update: { sessionUpdate: "usage_update", ...options.childContextDuringPrompt },
      });
      if (text.includes("PHASED")) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "thinking out loud..." },
            _meta: { codex: { phase: "commentary" } },
          },
        });
      }
      if (process.env.FAKE_ACP_COLLABORATION === "1") {
        // Use the real helper with the environment issued to this provider
        // process. Never construct positive Run/session authority in a fixture.
        const { requestWorkstreamCollaboration } = await import("../../src/workstreamCollaboration.js");
        const { default: assert } = await import("node:assert/strict");
        const command = (args: string[]) => JSON.parse(requestWorkstreamCollaboration(args));
        const resumed = text.match(/\[Correlated Workstream question; task \d+; event (\d+)\]/);
        const delegated = text.match(/BRIDGE_FIXTURE_DELEGATE ([\w-]+)/);
        if (resumed) {
          command(["reply", "fixture-reply", resumed[1], "Use criterion A"]);
        } else if (text.includes("[Workstream reply to task ")) {
          assert.ok(text.includes("Use criterion A"));
        } else if (delegated) {
          const args = ["delegate", "fixture-task", delegated[1], "BRIDGE_FIXTURE_ASK", JSON.stringify({ resumeOn: "question" })];
          assert.equal(command(args).receiptId, command(args).receiptId);
        } else if (text.includes("BRIDGE_FIXTURE_ASK")) {
          const args = ["ask", "fixture-question", "Which criterion?"];
          assert.throws(() => requestWorkstreamCollaboration(args, { ...process.env, AGENT_BRIDGE_OUTWARD_SESSION_ID: undefined }),
            /AGENT_BRIDGE_OUTWARD_SESSION_ID is required/);
          // The positive operation must use the actual worker-issued identity.
          command(args);
          assert.throws(() => requestWorkstreamCollaboration(["ask", "unauthorised-question", "not allowed"],
            { ...process.env, AGENT_BRIDGE_OUTWARD_SESSION_ID: "not-an-authorised-workstream" }), /authority lost/);
        }
      }
      let reply = `live:${text}`;
      if (text.includes("CTX_RECALL_V1")) {
        // Deterministic session-continuity check: the answer must read a fact
        // from the same provider's persisted earlier *user* turn, not from
        // the current prompt, Bridge history replay or another Workstream.
        const factTurn = session.history.slice(0, -1).reverse().find((turn) =>
          turn.role === "user" && turn.text.includes("CTX_FACT_V1="));
        const value = factTurn?.text.match(/CTX_FACT_V1=([A-Z0-9_-]+)/)?.[1] ?? "missing";
        reply += `\nrecalled:${value}`;
      }
      if (text.includes("repository-grounding qualification")) {
        const source = readFileSync("src/repositoryGroundingFixture.ts", "utf8");
        const instructions = readFileSync("AGENTS.md", "utf8");
        reply = `${source}\n${instructions}`;
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply },
          ...(text.includes("PHASED") ? { _meta: { codex: { phase: "final_answer" } } } : {}),
        },
      });
      session.history.push({ role: "agent", text: reply });
      persistSessions(sessions);
      // The standalone Slack acceptance fixture uses the actual provider child
      // environment. Exercise the shipped outcome command there, rather than
      // weakening the production outcome requirement for this older fixture.
      if (process.env.FAKE_ACP_REPORT_OUTCOME === "handler" && process.env.AGENT_BRIDGE_OUTCOME_COMMAND) {
        // This process fixture exercises the same authenticated durable
        // outcome handler only when the actual command is advertised, without
        // the tsx CLI's optional IPC socket. Surface-neutral Run ingress
        // has no ordinary Workstream outcome authority. The
        // existing "1" fixtures still exercise the shipped CLI wrapper.
        const { requestAgentBridgeOutcome } = await import("../../src/runOutcome.js");
        requestAgentBridgeOutcome(["complete", "--evidence", "fixture reply verified"]);
      } else if (process.env.FAKE_ACP_REPORT_OUTCOME === "1") {
        const command = process.env.AGENT_BRIDGE_OUTCOME_COMMAND;
        if (!command) throw new Error("AGENT_BRIDGE_OUTCOME_COMMAND is required when FAKE_ACP_REPORT_OUTCOME=1");
        execFileSync(command, ["complete", "--evidence", "fixture reply verified"], {
          cwd: process.cwd(), env: process.env, stdio: "pipe",
        });
      }
      // Not in the 2.16 types, but real agents still send it and the SDK passes it through.
      return { stopReason: "end_turn", ...(options.promptResponseUsage ? { usage: options.promptResponseUsage } : {}) } as acp.PromptResponse;
    })
    .onNotification(acp.methods.agent.session.cancel, (ctx) => {
      sessions.get(ctx.params.sessionId)?.pending?.abort();
    });

  if (options.steeringSupported) {
    fake.onRequest(
      "_session/steering",
      (raw) => raw as SteerRequestShape,
      async (ctx) => {
        const session = get(ctx.params.sessionId);
        const idleBehavior = ctx.params._meta?.steering?.idleBehavior;
        if (!session.pending || session.pending.signal.aborted) {
          if (idleBehavior === "promptRequired") {
            return { outcome: "promptRequired", reason: "noRunningTurn" };
          }
          return { outcome: "startedNewTurn" };
        }
        const text = ctx.params.prompt.map((block) => block.type === "text" ? block.text ?? "" : "").join("");
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `steered:${text}` },
          },
        });
        return { outcome: "injected" };
      },
    );
  }

  return fake;
}

export function startFakeAcpStdioServer(): void {
  const stream = acp.ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );
  createFakeAcpAgent({
    loadSession: true,
    resume: process.env.FAKE_ACP_RESUME === "1",
    close: true,
    permissionOn: process.env.FAKE_ACP_PERMISSION_ON,
    ...(process.env.FAKE_ACP_IMAGE_CAPABILITY === "1" ? { promptCapabilities: { image: true } } : {}),
    ...(process.env.FAKE_ACP_SYSTEM_PROMPT_LOG ? {
      systemPrompt: {},
      onSessionSystemPrompt: (value: acp.SystemPrompt | null | undefined) => appendFileSync(process.env.FAKE_ACP_SYSTEM_PROMPT_LOG!, JSON.stringify(value ?? null) + "\n"),
    } : {}),
  }).connect(stream);
}

const isMain = Boolean((import.meta as ImportMeta & { main?: boolean }).main)
  || process.argv.some((arg) => arg.includes("fakeAcpAgent"));
if (isMain) startFakeAcpStdioServer();
