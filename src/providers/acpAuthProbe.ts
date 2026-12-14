import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { killRunOwnedDescendants, readProcessStartTicks, RUN_MARKER_ENV } from "../runOwnedProcesses.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/unstable";

const ACP_AUTH_PROBE_TIMEOUT_MS = 15_000;
const ACP_AUTH_PROBE_PROMPT = "Reply with exactly OK.";

export interface AcpApiKeyProbeOptions {
  readonly label: string;
  readonly credentialEnvVar?: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly authenticateMethodId?: string;
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
  /** When probing a metered model catalogue, authorize only an advertised matching model. */
  readonly selectModel?: (value: string) => boolean;
  readonly prepareEnv?: (root: string, env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

/**
 * Verify a provider key through the exact ACP program selected for production.
 * The probe is bounded, refuses permissions, creates an isolated HOME, drains
 * diagnostics without logging them, and always tears down the process group.
 */
export async function runAcpApiKeyProbe(options: AcpApiKeyProbeOptions): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `agent-bridge-${options.label.toLowerCase()}-acp-auth-`));
  const preparedEnv = options.prepareEnv
    ? options.prepareEnv(root, { ...options.env, HOME: root })
    : { ...options.env, HOME: root };

  const childEnv = Object.fromEntries(Object.entries(preparedEnv).filter(([key]) =>
    key !== "CREDENTIALS_DIRECTORY" &&
    (!/^(?:CODEX_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|GEMINI_API_KEY|GOOGLE_API_KEY|XAI_API_KEY|GROK_CODE_XAI_API_KEY|CURSOR_API_KEY|CURSOR_AUTH_TOKEN|OPENROUTER_API_KEY)$/.test(key)
      || key === options.credentialEnvVar),
  ));

  const probeId = randomUUID();
  const child = spawn(options.command, [...options.args], {
    cwd: root,
    env: { ...childEnv, [RUN_MARKER_ENV]: probeId },
    shell: false,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const known = new Map<number, string>();
  const startTicks = readProcessStartTicks(child.pid);
  if (child.pid && startTicks) known.set(child.pid, startTicks);
  let settled = false;
  let timer: NodeJS.Timeout | null = null;
  child.stderr?.on("data", () => { /* drain without logging credential-adjacent diagnostics */ });

  const spawnFailure = new Promise<never>((_resolve, reject) => {
    child.once("error", reject);
  });
  const earlyClose = new Promise<never>((_resolve, reject) => {
    child.once("close", (code, signal) => {
      if (!settled) reject(new Error(`${options.label} ACP auth probe exited early (code=${String(code)} signal=${String(signal)})`));
    });
  });
  spawnFailure.catch(() => undefined);
  earlyClose.catch(() => undefined);

  try {
    if (!child.stdin || !child.stdout) throw new Error(`${options.label} ACP auth probe is missing stdio pipes`);
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    let answer = "";
    const client = acp.client({ name: "agent-bridge-auth-probe" })
      .onRequest(acp.methods.client.session.requestPermission, () => ({
        outcome: { outcome: "cancelled" },
      }))
      .onNotification(acp.methods.client.session.update, ({ params: { update } }) => {
        if (update.sessionUpdate === "agent_message_chunk"
            && update.content.type === "text") answer += update.content.text;
      });

    const probe = client.connectWith(stream, async (agent) => {
      const initialized = await agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "agent-bridge-auth-probe", version: "1" },
      });
      if (options.authenticateMethodId) {
        const supported = initialized.authMethods?.some((method) => method.id === options.authenticateMethodId);
        if (!supported) {
          throw new Error(`${options.label} ACP adapter does not advertise auth method ${options.authenticateMethodId}`);
        }
        await agent.request(acp.methods.agent.authenticate, { methodId: options.authenticateMethodId });
      }
      const session = await agent.request(acp.methods.agent.session.new, {
        ...(options.sessionMeta ? { _meta: options.sessionMeta } : {}),
        cwd: root,
        mcpServers: [],
      });
      if (options.selectModel) {
        const config = session.configOptions?.find((option) => option.category === "model" && option.type === "select");
        if (!config || config.type !== "select") throw new Error(`${options.label} ACP auth probe has no model selector`);
        const model = config.options.find((option) => "value" in option && options.selectModel!(option.value));
        if (!model || !("value" in model)) throw new Error(`${options.label} ACP auth probe has no authorized model`);
        if (config.currentValue !== model.value) {
          const selected = await agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: session.sessionId, configId: config.id, value: model.value,
          });
          const confirmed = selected as { configOptions?: readonly { id: string; currentValue?: unknown }[] };
          if (!confirmed.configOptions?.some((option) => option.id === config.id && option.currentValue === model.value)) {
            throw new Error(`${options.label} ACP auth probe did not select the authorized model`);
          }
        }
      }
      const result = await agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: ACP_AUTH_PROBE_PROMPT }],
      });
      if ((result.stopReason !== "end_turn" || answer.trim() !== "OK")) {
        throw new Error(`${options.label} ACP auth probe did not complete a verified answer`);
      }
    });

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${options.label} ACP auth probe timed out after ${ACP_AUTH_PROBE_TIMEOUT_MS}ms`)), ACP_AUTH_PROBE_TIMEOUT_MS);
    });
    await Promise.race([probe, spawnFailure, earlyClose, timeout]);
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    try { child.stdin?.end(); } catch { /* already closed */ }
    try {
      const cleanup = await killRunOwnedDescendants(probeId, 1_000, process.pid, known);
      if (cleanup !== "absent") throw new Error(`${options.label} ACP auth probe cleanup ${cleanup}`);
    } finally {
      for (const stream of child.stdio) stream?.destroy();
      rmSync(root, { recursive: true, force: true });
    }
  }
}
