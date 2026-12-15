import * as acp from "@agentclientprotocol/sdk/unstable";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";

/**
 * Fake ACP agent for provider-qualification tests. Every real provider is
 * ACP-transport now, so qualifyProvider()'s bounded fresh/resume/grounding
 * probes speak real ACP JSON-RPC over stdio -- a plain oneshot script that
 * just prints JSON to stdout (the old native-CLI fixture shape) never
 * receives or answers those requests. This agent implements just enough of
 * the protocol to drive each qualification scenario deterministically,
 * selected via FAKE_ACP_MODE.
 *
 * Modes:
 *   pass              -- fresh/resume probes get a normal reply + session id.
 *   missing_session   -- session/prompt throws a "session"-mentioning error.
 *   malformed         -- writes an invalid JSON-RPC frame directly to stdout.
 *   capacity          -- throws an error containing "usage limit" (matches
 *                        capacity-classification patterns).
 *   grounding_pass | grounding_omit_instruction | grounding_omit_source --
 *     for the repository-grounding probe, replies with fact+marker, fact
 *     only, or marker only (read from the qualification fixture's cwd).
 */

if (process.argv.includes("--version")) {
  process.stdout.write(`${process.env.FAKE_ACP_VERSION ?? "1.0.0"}\n`);
  process.exit(0);
}

const mode = process.env.FAKE_ACP_MODE ?? "pass";
const requiredModel = process.env.FAKE_ACP_REQUIRED_MODEL;
// Multi-model catalogue: FAKE_ACP_MODEL_RESULTS maps model -> "error:<message>" or answer text.
const modelResults: Record<string, string> = process.env.FAKE_ACP_MODEL_RESULTS
  ? JSON.parse(process.env.FAKE_ACP_MODEL_RESULTS) : {};
const catalogue = Object.keys(modelResults);
let selectedModel = "unrequested-default";
const isSelectable = (value: string) => value === requiredModel || catalogue.includes(value);
const modelOptions = () => requiredModel || catalogue.length ? [{
  id: "model", name: "Model", category: "model" as const, type: "select" as const,
  currentValue: selectedModel,
  options: [{ value: "unrequested-default", name: "Default" },
    ...(requiredModel ? [{ value: requiredModel, name: "Requested" }] : []),
    ...catalogue.map((value) => ({ value, name: value }))],
}] : undefined;
const logEvent = (event: string) => {
  if (process.env.FAKE_ACP_EVENT_LOG) appendFileSync(process.env.FAKE_ACP_EVENT_LOG, `${event}\n`);
};

function readGroundingFixture(): { fact: string; marker: string } {
  const fact = readFileSync(join(process.cwd(), "src", "repositoryGroundingFixture.ts"), "utf8")
    .match(/"([^"]+)"/)?.[1] ?? "";
  const marker = readFileSync(join(process.cwd(), "AGENTS.md"), "utf8")
    .match(/AGENT_BRIDGE_GROUNDING_INSTRUCTION_[A-Za-z0-9]*/)?.[0] ?? "";
  return { fact, marker };
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);

acp.agent({ name: "fake-qualification-acp-agent" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false, sessionCapabilities: { resume: true } },
    authMethods: [],
  }))
  .onRequest(acp.methods.agent.session.new, async () => (logEvent("session.new"), {
    sessionId: randomUUID(),
    configOptions: modelOptions(),
    modes: {
      currentModeId: "ask",
      availableModes: [
        { id: "agent", name: "Agent" },
        { id: "plan", name: "Plan" },
        { id: "ask", name: "Ask" },
      ],
    },
  }))
  .onRequest(acp.methods.agent.session.resume, async (ctx) => {
    if (mode === "resume_transient") {
      throw acp.RequestError.internalError({ message: "ECONNRESET: socket hang up" });
    }
    return {
      sessionId: ctx.params.sessionId,
      configOptions: modelOptions(),
      modes: {
        currentModeId: "ask",
        availableModes: [
          { id: "agent", name: "Agent" },
          { id: "plan", name: "Plan" },
          { id: "ask", name: "Ask" },
        ],
      },
    };
  })
  // Cursor qualification selects the provider-owned execution mode before
  // prompting. Keep this protocol fixture aligned with the advertised modes
  // so it exercises the prompt/result contract rather than failing at the
  // optional session setup boundary.
  .onRequest(acp.methods.agent.session.setMode, async () => ({}))
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    if (ctx.params.configId !== "model" || !isSelectable(ctx.params.value)) throw acp.RequestError.invalidParams();
    selectedModel = ctx.params.value;
    return { configOptions: modelOptions() ?? [] };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    logEvent(`prompt:${selectedModel}`);
    if (process.env.FAKE_ACP_PROMPT_DELAY_MS) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ACP_PROMPT_DELAY_MS)));
    if (requiredModel && !catalogue.length && selectedModel !== requiredModel) throw acp.RequestError.internalError({ message: "requested qualification model was not selected" });
    const prompt = ctx.params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
    const isGrounding = prompt.includes("Agent Bridge repository-grounding qualification.");
    if ((mode === "spawn_descendant" || mode === "auth_probe_descendant") && !isGrounding) {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
      if (process.env.FAKE_ACP_DESCENDANT_PID_FILE) {
        const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
        const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        writeFileSync(process.env.FAKE_ACP_DESCENDANT_PID_FILE, JSON.stringify({ pid: child.pid, startTicks }));
      } else {
        writeFileSync(join(process.cwd(), "qualification-descendant.pid"), String(child.pid));
      }
      child.unref();
    }

    if (mode === "missing_session") {
      throw acp.RequestError.internalError({ message: "session identity missing from provider response" });
    }
    if (mode === "malformed") {
      process.stdout.write("{not-json\n");
      await new Promise((resolve) => setTimeout(resolve, 200));
      process.exit(1);
    }
    if (isGrounding && mode === "capacity") {
      throw acp.RequestError.internalError({ message: "usage limit reached" });
    }

    if (process.env.FAKE_ACP_CAPTURE_ENV) writeFileSync(process.env.FAKE_ACP_CAPTURE_ENV, JSON.stringify(process.env));
    let text = prompt === "Reply with exactly OK." ? "OK" : "native protocol response";
    if (prompt === "Reply with exactly OK." && process.env.FAKE_ACP_PROBE_ANSWER !== undefined) text = process.env.FAKE_ACP_PROBE_ANSWER;
    const modelResult = modelResults[selectedModel];
    if (modelResult !== undefined && prompt === "Reply with exactly OK.") {
      if (modelResult.startsWith("error:")) throw acp.RequestError.internalError({ message: modelResult.slice(6) });
      text = modelResult;
    }
    if (isGrounding) {
      const { fact, marker } = readGroundingFixture();
      text = mode === "grounding_omit_instruction" ? fact
        : mode === "grounding_omit_source" ? marker
        : `${fact} ${marker}`;
    }

    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    return { stopReason: process.env.FAKE_ACP_PROBE_STOP ?? "end_turn" };
  })
  .connect(stream);
