import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import Database from "better-sqlite3";
import { openDb } from "../src/db.js";
import { OUTWARD_ACP_SURFACE } from "../src/acpServer/execution.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";

import { createOutwardAcpAgent } from "../src/acpServer/app.js";
import { connectWithAcpInitialization } from "./support/initializedAcpClient.js";
import { managedRolloutGateFixture } from "./support/managedRolloutGateFixture.js";
import { EventStore } from "../src/events/store.js";
import { IDLE_UPGRADE_FENCE_KEY } from "../src/rolloutAdmissionGate.js";

it("distinguishes unexpected prompt execution errors from invalid attachments", async () => {
  const root = mkdtempSync(join(tmpdir(), "outward-prompt-error-"));
  const db = openDb(":memory:", { databaseRole: "interactive" });
  try {
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const session = sessions.create({ sessionId: "errors", conversationId: "acp:errors", cwd: root });
    let calls = 0;
    const app = createOutwardAcpAgent({
      sessions, workspaceRoot: root,
      promptExecutor: {
        async execute() { calls++; throw new Error("provider failed after validation"); },
        async cancel() { return "confirmed"; },
        async cancelActive() { return "confirmed"; },
      },
    });
    await connectWithAcpInitialization(acp.client({ name: "error-test" }), app, async (client) => {
      const request = (prompt: acp.ContentBlock[]) =>
        client.request(acp.methods.agent.session.prompt, { sessionId: session.sessionId, prompt });
      await expect(request([{ type: "image", mimeType: "image/png", data: "!" }]))
        .rejects.toMatchObject({ code: -32602, data: { field: "prompt" } });
      expect(calls).toBe(0);
      for (const prompt of [
        [{ type: "text", text: "work" }],
        [{ type: "image", mimeType: "image/png", data: "AA==" }],
      ] satisfies acp.ContentBlock[][]) {
        await expect(request(prompt)).rejects.toMatchObject({ code: -32001 });
      }
      expect(calls).toBe(2);
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const fakeAgent = fileURLToPath(new URL("./support/fakeAcpAgent.ts", import.meta.url));

type JsonRpcResponse = {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result?: {
    readonly protocolVersion?: number;
    readonly agentCapabilities?: Record<string, unknown>;
    readonly agentInfo?: { readonly name?: string };
    readonly sessionId?: string;
    readonly stopReason?: string;
  };
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
};

type JsonRpcNotification = {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: {
    readonly sessionId?: string;
    readonly update?: unknown;
  };
};

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification;

type RunningOutwardAcp = {
  child: ChildProcessWithoutNullStreams;
  output: Interface;
  lines: AsyncIterator<string>;
  stderr: () => string;
};

function providerEnv(providerStore: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    BRIDGE_PROVIDER_LOCK: "codex",
    INTERACTIVE_CLI_CHAIN: "codex",
    CODEX_ACP_COMMAND: process.execPath,
    CODEX_ACP_ARGS: `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`,
    FAKE_ACP_STORE: providerStore,
    ...extra,
  };
}

/**
 * Two-provider unlocked chain, both processes backed by the same generic
 * fake ACP agent fixture. Sessions in FAKE_ACP_STORE are keyed by each
 * attempt's own randomly generated fake-provider session id, so codex and
 * claude attempts safely share one store file without colliding.
 */
function fallbackProviderEnv(store: string): NodeJS.ProcessEnv {
  const tsxCli = join(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  return {
    INTERACTIVE_CLI_CHAIN: "codex,claude",
    CODEX_ACP_COMMAND: process.execPath,
    CODEX_ACP_ARGS: `${tsxCli} ${fakeAgent}`,
    CLAUDE_ACP_COMMAND: process.execPath,
    CLAUDE_ACP_ARGS: `${tsxCli} ${fakeAgent}`,
    FAKE_ACP_STORE: store,
  };
}

// Canonical provider availability (shared with interactive routing) requires
// provider authentication; give the server a hermetic home with fake auth files.
const authHome = mkdtempSync(join(tmpdir(), "outward-acp-home-"));
mkdirSync(join(authHome, ".codex"), { recursive: true });
mkdirSync(join(authHome, ".claude"), { recursive: true });
writeFileSync(join(authHome, ".codex", "auth.json"), "{}");
writeFileSync(join(authHome, ".claude", ".credentials.json"), "{}");
afterAll(() => rmSync(authHome, { recursive: true, force: true }));

function outwardProcessEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AGENT_)?BRIDGE_/.test(name)));
}

function providerPermissionDecisions(path: string): Array<{ runId: string; provider: string; read: string; edit: string }> {
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

function startOutwardAcpProcess(dbPath: string, extraEnv: NodeJS.ProcessEnv = {}, entry = "src/acpServer/stdio.ts", cwd = process.cwd()): RunningOutwardAcp {
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd,
    env: {
      ...outwardProcessEnv(),
      CODEX_EXECUTION_MODE: undefined,
      CLAUDE_EXECUTION_MODE: undefined,
      HOME: authHome,
      DB_PATH: dbPath,
      BRIDGE_PROJECT_DIR: dirname(dbPath),
      NODE_ENV: "test",
      AGENT_BRIDGE_INSTALLATION_ID: "",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const output = createInterface({ input: child.stdout });
  return {
    child,
    output,
    lines: output[Symbol.asyncIterator](),
    stderr: () => stderr,
  };
}

function processExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function stopProcess(process: RunningOutwardAcp): Promise<void> {
  const { child, output } = process;
  if (!processExited(child)) {
    const gracefulExit = once(child, "exit");
    child.stdin.end();
    await Promise.race([gracefulExit, delay(1_000)]);
    if (!processExited(child)) {
      const terminated = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([terminated, delay(1_000)]);
    }
    if (!processExited(child)) {
      const forcedExit = once(child, "exit");
      child.kill("SIGKILL");
      await forcedExit;
    }
  }
  output.close();
}

async function waitForExit(process: RunningOutwardAcp, timeoutMs = 3_000): Promise<void> {
  if (processExited(process.child)) return;
  await Promise.race([
    once(process.child, "exit").then(() => undefined),
    delay(timeoutMs).then(() => {
      throw new Error(`outward ACP process did not exit after disconnect; stderr=${process.stderr()}`);
    }),
  ]);
}

async function nextMessage(process: RunningOutwardAcp): Promise<JsonRpcMessage> {
  const next = await process.lines.next();
  if (next.done) {
    throw new Error(`outward ACP process closed stdout before responding; stderr=${process.stderr()}`);
  }
  return JSON.parse(next.value) as JsonRpcMessage;
}

async function nextResponse(process: RunningOutwardAcp): Promise<JsonRpcResponse> {
  const message = await nextMessage(process);
  if (!("id" in message)) {
    throw new Error(`outward ACP process sent notification before expected response: ${message.method}`);
  }
  return message;
}

async function readThroughResponse(
  process: RunningOutwardAcp,
  id: number,
): Promise<{ response: JsonRpcResponse; notifications: JsonRpcNotification[] }> {
  const notifications: JsonRpcNotification[] = [];
  for (;;) {
    const message = await nextMessage(process);
    if ("method" in message) {
      notifications.push(message);
      continue;
    }
    if (message.id !== id) {
      throw new Error(`outward ACP process returned unexpected response id ${message.id}; expected ${id}`);
    }
    return { response: message, notifications };
  }
}

async function initialize(process: RunningOutwardAcp, id: number): Promise<JsonRpcResponse> {
  process.child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    },
  })}\n`);
  return nextResponse(process);
}

async function newSession(
  process: RunningOutwardAcp,
  id: number,
  cwd: string,
  extra: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  process.child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "session/new",
    params: { cwd, mcpServers: [], ...extra },
  })}\n`);
  return nextResponse(process);
}

function writePromptSession(
  process: RunningOutwardAcp,
  id: number,
  sessionId: string,
  text: string,
  metadata: Record<string, unknown> = {},
): void {
  process.child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: [{ type: "text", text }],
      _meta: metadata,
    },
  })}\n`);
}

async function promptSession(
  process: RunningOutwardAcp,
  id: number,
  sessionId: string,
  text: string,
): Promise<{ response: JsonRpcResponse; notifications: JsonRpcNotification[] }> {
  writePromptSession(process, id, sessionId, text);
  return readThroughResponse(process, id);
}

async function loadSession(
  process: RunningOutwardAcp,
  id: number,
  sessionId: string,
  cwd: string,
  extra: Record<string, unknown> = {},
): Promise<{ response: JsonRpcResponse; notifications: JsonRpcNotification[] }> {
  process.child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "session/load",
    params: { sessionId, cwd, mcpServers: [], ...extra },
  })}\n`);
  return readThroughResponse(process, id);
}

async function selectWorkstreamProvider(
  process: RunningOutwardAcp,
  id: number,
  sessionId: string,
  cwd: string,
  provider: "codex" | "claude",
): Promise<JsonRpcResponse> {
  process.child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "_agent-bridge/workstreams/select_provider",
    params: { sessionId, cwd, provider },
  })}\n`);
  return nextResponse(process);
}

function cancelSession(process: RunningOutwardAcp, sessionId: string): void {
  process.child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId },
  })}\n`);
}

function conversationIdForSession(dbPath: string, sessionId: string): string {
  const db = openDb(dbPath, { databaseRole: "interactive" });
  try {
    const row = db.raw.prepare(`
      SELECT conversation_id
      FROM outward_acp_sessions
      WHERE session_id = ?
    `).get(sessionId) as { conversation_id: string } | undefined;
    if (!row) throw new Error(`missing outward session ${sessionId}`);
    return row.conversation_id;
  } finally {
    db.close();
  }
}

async function waitForRunningRun(dbPath: string, conversationId: string, timeoutMs = 2_000): Promise<void> {
  const db = openDb(dbPath, { databaseRole: "interactive" });
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const row = db.raw.prepare(`
        SELECT status
        FROM bridge_runs
        WHERE chat_id = ?
        ORDER BY started_at DESC
        LIMIT 1
      `).get(conversationId) as { status: string } | undefined;
      if (row?.status === "running") return;
      await delay(10);
    }
    throw new Error(`outward ACP run did not become active for ${conversationId}`);
  } finally {
    db.close();
  }
}

describe("outward ACP stdio boundary", { timeout: 30_000 }, () => {
  it.each([
    ["create", "receipt"], ["title", "receipt"],
    ["create", "legacy"], ["title", "legacy"],
  ] as const)("refuses new Workstream %s mutations under the %s rollout fence, preserving readback and active-lane title edits when open", async (mutation, fence) => {
    const root = mkdtempSync(join(tmpdir(), "outward-rollout-metadata-"));
    const dbPath = join(root, "bridge.sqlite");
    const db = openDb(dbPath, { databaseRole: "interactive" });
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const gate = managedRolloutGateFixture(root, "accepted");
    const server = startOutwardAcpProcess(dbPath, {
      ...providerEnv(join(root, "provider.json")),
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require", gate.preload].filter(Boolean).join(" "),
    });
    const request = (id: number, method: string, params: Record<string, unknown>) => {
      server.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return nextResponse(server);
    };
    try {
      expect((await initialize(server, 1)).error).toBeUndefined();
      const created = await newSession(server, 2, root);
      expect(created.error).toBeUndefined();
      const sessionId = created.result!.sessionId!;
      const session = sessions.get(sessionId)!;
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
      const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
      new EventStore(db, identity).admitRun("active-title", identity.chatKey, "codex", { handle: lane, ids: [] });
      const params = { sessionId, cwd: root };
      const rename = (id: number, title: string) => request(id, "_agent-bridge/workstreams/update", { ...params, title });
      expect((await rename(3, "Allowed active title")).error).toBeUndefined();
      expect(sessions.get(sessionId)?.title).toBe("Allowed active title");
      const directoryRoot = dirname(session.executionCwd!);
      const directories = readdirSync(directoryRoot).sort();

      if (fence === "receipt") gate.publish("verifying");
      else db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(IDLE_UPGRADE_FENCE_KEY, "{}");
      const refused = mutation === "create"
        ? await newSession(server, 4, root)
        : await rename(4, "Refused active title");
      expect(refused.error).toMatchObject({ code: -32002, data: { reason: "workspace_rollout_in_progress" } });
      expect(sessions.list(root).map(row => row.sessionId)).toEqual([sessionId]);
      expect(sessions.get(sessionId)?.title).toBe("Allowed active title");
      expect(readdirSync(directoryRoot).sort()).toEqual(directories);
      expect((await loadSession(server, 5, sessionId, root)).response.error).toBeUndefined();
      expect((await request(6, "_agent-bridge/workstreams/status", params)).error).toBeUndefined();

      if (fence === "receipt") gate.publish("accepted");
      else db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      expect((await rename(7, "Recovered title")).error).toBeUndefined();
      expect(sessions.get(sessionId)?.title).toBe("Recovered title");
      expect(db.ownsLock(lane)).toBe(true);
    } finally {
      await stopProcess(server);
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });


  it("permits only root-private initialize while an exact transaction remains closed", () => {
    const root = mkdtempSync(join(tmpdir(), "outward-verifying-probe-"));
    const candidate = "a".repeat(40), previous = "b".repeat(40);
    const transactionId = "11111111-1111-4111-8111-111111111111";
    const unit = "agent-bridge-desk-acp-" + transactionId + ".service";
    const gate = managedRolloutGateFixture(root);
    const entry = "src/acpServer/stdio.ts", pointer = join(root, "current");
    const preload = join(root, "private-probe-preload.cjs");
    const dbPath = join(root, "bridge.sqlite"), authMarker = join(root, "provider-invoked");
    const provider = join(root, "fake-provider");
    const request = (id: number, method: string, params: object) => JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    const initializeRequest = request(1, "initialize", { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
    const forbidden = request(2, "session/new", { cwd: root, mcpServers: [] })
      + request(3, "session/prompt", { sessionId: "never-created", prompt: [{ type: "text", text: "never execute" }] });
    const record = {
      version: 1, phase: "verifying", transactionId, candidateCommit: candidate, previousCommit: previous,
      artifactSha256: "c".repeat(64), roles: [{ databaseIndex: 0, role: "interactive" }],
      precontainmentManifestSha256: "d".repeat(64), backupManifestSha256: "e".repeat(64),
      activeCommit: null, acceptedAt: null, outcome: null,
    };
    const publish = (value: object) => {
      const bytes = JSON.stringify(value);
      writeFileSync(gate.receipt + ".next", bytes, { mode: 0o644 });
      renameSync(gate.receipt + ".next", gate.receipt);
      return createHash("sha256").update(bytes).digest("hex");
    };
    const install = (commit: string) => {
      const path = join(root, commit);
      mkdirSync(path);
      cpSync("src", join(path, "src"), { recursive: true });
      symlinkSync(join(process.cwd(), "node_modules"), join(path, "node_modules"));
      const version = "2026.12.27-1";
      writeFileSync(join(path, "package.json"), JSON.stringify({ type: "module", version }));
      const bytes = readFileSync(join(path, entry));
      writeFileSync(join(path, "manifest.json"), JSON.stringify({
        schema_version: 1, commit, release: { tag: "release-2026.12.27-1", compatibility_version: version },
        files: [{ path: entry, type: "file", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
      }));
    };
    function setCurrent(commit: string) {
      rmSync(pointer, { force: true });
      symlinkSync(commit, pointer);
    }
    function launch(commit: string, generation: string | undefined, options: { owner?: number; group?: string; source?: "pipe" | "linked" | "writable"; db?: string } = {}) {
      // Local deterministic fixture simulates only UID and cgroup ownership.
      // The actual descriptor kind/link count/access flags, release bytes,
      // SQLite, trusted receipt parsing and ACP responses are real.
      writeFileSync(preload, `
const fs=require("node:fs"), mod=require("node:module");
const read=fs.readFileSync, ls=fs.lstatSync, fstat=fs.fstatSync;
function own(s,uid){ Object.defineProperty(s,"uid",{value:typeof s.uid==="bigint"?BigInt(uid):uid}); return s; }
fs.readFileSync=(path,...args)=>path==="/proc/self/cgroup"?${JSON.stringify(options.group ?? "0::/system.slice/" + unit + "\n")}:read(path,...args);
fs.lstatSync=(path,...args)=>{ const s=ls(path,...args); return typeof path==="string" && (path==="." || path===${JSON.stringify(root)} || path.startsWith(${JSON.stringify(root + "/")}))?own(s,0):s; };
fs.fstatSync=(fd,...args)=>fd===0?own(fstat(fd,...args),${options.owner ?? 0}):fstat(fd,...args);
mod.syncBuiltinESMExports();`);
      const input = join(root, "input");
      writeFileSync(input, initializeRequest + forbidden, { mode: 0o600 });
      const fd = openSync(input, options.source === "writable" ? "r+" : "r");
      if (options.source !== "linked") unlinkSync(input);
      try {
        return spawnSync(process.execPath, ["--import", "tsx", join(root, commit, entry)], {
          cwd: join(root, commit), encoding: "utf8", timeout: 15_000,
          stdio: [options.source === "pipe" ? "pipe" : fd, "pipe", "pipe"],
          input: options.source === "pipe" ? initializeRequest + forbidden : undefined,
          env: { PATH: process.env.PATH!, HOME: root, NODE_ENV: "production", DB_PATH: options.db ?? dbPath,
            BRIDGE_PROJECT_DIR: root, BRIDGE_ACP_WORKSPACE_ROOT: root, BRIDGE_CURRENT_RELEASE_DIR: pointer,
            AGENT_BRIDGE_DESK_ROLLOUT_GENERATION: generation,
            NODE_OPTIONS: "--require " + gate.preload + " --require " + preload,
            CODEX_API_KEY: "fixture-not-a-real-key", CODEX_ACP_COMMAND: provider, INTERACTIVE_CLI_CHAIN: "codex" },
        });
      } finally { closeSync(fd); rmSync(input, { force: true }); }
    }
    try {
      install(candidate); install(previous);
      writeFileSync(provider, '#!/bin/sh\nprintf invoked > "' + authMarker + '"\nexit 1\n', { mode: 0o700 });
      openDb(dbPath, { databaseRole: "interactive" }).close();
      const fingerprint = publish(record);
      for (const commit of [candidate, previous]) {
        setCurrent(commit);
        const result = launch(commit, fingerprint);
        expect(result.status, result.stderr || result.error?.message).toBe(0);
        const responses = result.stdout.trim().split("\n").map(line => JSON.parse(line));
        expect(responses.find(row => row.id === 1)).toMatchObject({ result: { protocolVersion: acp.PROTOCOL_VERSION,
          agentInfo: { name: "agent-bridge" }, agentCapabilities: { loadSession: true,
            _meta: { "agent-bridge": { releaseIdentity: { commit } } } } } });
        expect(responses.find(row => row.id === 2)).toMatchObject({ error: { code: -32601 } });
        expect(responses.find(row => row.id === 3)).toMatchObject({ error: { code: -32601 } });
      }
      // Recovery before any switching can verify only the prior root. It
      // cannot fabricate a backup digest, enable the candidate, or admit work.
      for (const phase of ["draining", "contained", "backed_up"] as const) {
        const early = publish({ ...record, phase, backupManifestSha256: phase === "backed_up" ? record.backupManifestSha256 : null });
        setCurrent(previous);
        const prior = launch(previous, early);
        expect(prior.status, prior.stderr || prior.error?.message).toBe(0);
        const responses = prior.stdout.trim().split("\n").map(line => JSON.parse(line));
        expect(responses.find(row => row.id === 1)).toMatchObject({ result: { agentCapabilities: { _meta: { "agent-bridge": { releaseIdentity: { commit: previous } } } } } });
        expect(responses.find(row => row.id === 2)).toMatchObject({ error: { code: -32601 } });
        setCurrent(candidate);
        expect(launch(candidate, early, { db: join(root, "early-forbidden.sqlite") }).status).toBe(75);
      }
      expect(existsSync(authMarker)).toBe(false);
      const missing = join(root, "must-not-open.sqlite");
      setCurrent(candidate);
      const negatives = [
        launch(candidate, fingerprint, { owner: 1234, db: missing }),
        launch(candidate, fingerprint, { source: "pipe", db: missing }),
        launch(candidate, fingerprint, { source: "linked", db: missing }),
        launch(candidate, fingerprint, { source: "writable", db: missing }),
        launch(candidate, fingerprint, { group: "0::/user.slice/" + unit + "\n", db: missing }),
        launch(candidate, "0".repeat(64), { db: missing }),
        launch(candidate, undefined, { db: missing }),
      ];
      setCurrent(previous);
      negatives.push(launch(candidate, fingerprint, { db: missing }));
      negatives.push(launch(previous, publish({ ...record, roles: [] }), { db: missing }));
      negatives.push(launch(previous, publish({ ...record, phase: "switching" }), { db: missing }));
      negatives.push(launch(previous, publish({ ...record, phase: "accepted", activeCommit: previous, acceptedAt: new Date().toISOString(), outcome: "rolled_back" }), { db: missing }));
      for (const result of negatives) {
        expect(result.status, result.stderr || result.error?.message).toBe(75);
        expect(result.stderr).toContain("DESK_ACP_FAILURE=workspace_rollout_in_progress");
        expect(result.stderr).not.toContain("DatabaseMissingError");
        expect(result.stdout).toBe("");
      }
      const readback = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        expect(readback.prepare("SELECT count(*) AS n FROM bridge_runs").get()).toEqual({ n: 0 });
        expect(readback.prepare("SELECT count(*) AS n FROM outward_acp_sessions").get()).toEqual({ n: 0 });
      } finally { readback.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  it("refuses delayed named managed ACP launch before opening a database; allows only the matching accepted artifact/generation", async () => {
    const root = mkdtempSync(join(tmpdir(), "outward-managed-launch-"));
    const commit = "a".repeat(40);
    const release = join(root, commit);
    const guestRoot = join(root, "guest-current");
    const preload = join(root, "managed-startup-preload.cjs");
    const gate = managedRolloutGateFixture(root, "accepted");
    const entry = "src/acpServer/stdio.ts";
    const generation = () => createHash("sha256").update(readFileSync(gate.receipt)).digest("hex");
    function installRelease(path: string) {
      mkdirSync(path);
      cpSync("src", join(path, "src"), { recursive: true });
      // Fixture-only DB opener redirects the fixed production name to the
      // isolated real SQLite copy AFTER the unchanged loaded-entry guard.
      // This must never attempt an actual production path in a test.
      const dbModule = join(path, "src/db.ts");
      const impression = "export function openProductionDb(dbPath: string, options: OpenDbOptions = {}): BridgeDb {";
      const original = readFileSync(dbModule, "utf8");
      expect(original.split(impression)).toHaveLength(2);
      writeFileSync(dbModule, original.replace(impression, impression +
        '\n  if (dbPath === "/var/lib/agent-bridge/interactive/bridge.sqlite") dbPath = ' +
        JSON.stringify(join(root, "bridge.sqlite")) + ";"));
      symlinkSync(join(process.cwd(), "node_modules"), join(path, "node_modules"));
      const version = "2026.12.20-1";
      writeFileSync(join(path, "package.json"), JSON.stringify({ type: "module", version }));
      const bytes = readFileSync(join(path, entry));
      writeFileSync(join(path, "manifest.json"), JSON.stringify({
        schema_version: 1, commit, release: { tag: "release-2026.12.20-1", compatibility_version: version },
        files: [{ path: entry, type: "file", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
      }));
    }
    // Simulate only systemd's fixed unit/canonical guest mount and trusted root
    // UID in subprocess. Artifacts, realpaths, opened receipts and DB are real.
    writeFileSync(preload, `
const fs = require("node:fs"), mod = require("node:module");
const actualRead = fs.readFileSync, actualStat = fs.lstatSync, actualFollow = fs.statSync, actualLink = fs.readlinkSync;
const roots = ${JSON.stringify(root)};
const canonicalParent = "/opt/agent-bridge/releases";
const canonicalPointer = canonicalParent + "/current";
const socketFixture = Boolean(process.env.BRIDGE_FIXTURE_SOCKET_UNIT);
const fixturePointer = roots + "/current";
const map = path => socketFixture && path === canonicalParent ? roots
  : socketFixture && path === canonicalPointer ? fixturePointer : path;
fs.statSync = (path,...args) => actualFollow(map(path),...args);
fs.readlinkSync = (path,...args) => actualLink(map(path),...args);
fs.readFileSync = (path, ...args) => path === "/proc/self/cgroup"
  ? (socketFixture
    ? "0::/" + (process.env.BRIDGE_FIXTURE_SOCKET_UNIT === "wrong-slice" ? "other.slice/" : "system.slice/") + "agent-bridge-desk-acp@" +
        (process.env.BRIDGE_FIXTURE_SOCKET_UNIT === "malformed" ? "future-peer-name" :
          process.env.BRIDGE_FIXTURE_SOCKET_UNIT === "v255" ? "0-123-1001" : "0-1-2692_13014-1001") + ".service" +
        (process.env.BRIDGE_FIXTURE_SOCKET_UNIT === "nested" ? "/subscope" : "") + "\\n"
    : ${JSON.stringify("0::/system.slice/agent-bridge-desk-acp-11111111-1111-4111-8111-111111111111.service\n")}) : actualRead(path,...args);
fs.lstatSync = (path, ...args) => {
  const target = path === "/opt/agent-bridge-ux" ? ${JSON.stringify(guestRoot)} : map(path);
  const info = actualStat(target,...args);
  if (typeof target === "string" && (target === "." || target === roots || target.startsWith(roots+"/"))) {
    Object.defineProperty(info,"uid",{value: typeof info.uid === "bigint" ? 0n : 0});
    if (socketFixture && target.startsWith(roots+"/"+${JSON.stringify(commit)}))
      Object.defineProperty(info,"mode",{value:typeof info.mode==="bigint"?info.mode & ~0o222n:info.mode & ~0o222});
  }
  return info;
};
mod.syncBuiltinESMExports();
`);
    const env = (expected?: string) => ({
      ...providerEnv(join(root, "provider.json")),
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require", gate.preload, "--require", preload].filter(Boolean).join(" "),
      AGENT_BRIDGE_DESK_ROLLOUT_GENERATION: expected,
      BRIDGE_CURRENT_RELEASE_DIR: join(root, "current"),
    });
    const socketEnv = {
      BRIDGE_FIXTURE_SOCKET_UNIT: "1", BRIDGE_CURRENT_RELEASE_DIR: "/opt/agent-bridge/releases/current",
      DB_PATH: "/var/lib/agent-bridge/interactive/bridge.sqlite",
    };
    async function refused(expected: string | undefined, path = release, socket: boolean | "malformed" | "wrong-slice" | "nested" = false, canonical = false) {
      // Missing database is intentional: observably distinguish refusal from
      // production DB startup. The process must not even attempt open.
      const server = startOutwardAcpProcess(join(root, "missing.sqlite"),
        { ...env(expected), BRIDGE_FIXTURE_SOCKET_UNIT: typeof socket === "string" ? socket : socket ? "1" : undefined, ...(canonical ? socketEnv : {}) }, join(path, entry), path);
      try {
        expect(await once(server.child, "exit"), server.stderr()).toEqual([75, null]);
        expect(server.stderr()).toContain("DESK_ACP_FAILURE=workspace_rollout_in_progress");
        expect(server.stderr()).not.toContain("DatabaseMissingError");
      } finally { await stopProcess(server); }
    }
    async function allowed(expected: string | undefined, path: string, externalIdentity: boolean, cwd = path, socket: boolean | "v255" = false) {
      const dbPath = join(root, "bridge.sqlite");
      const server = startOutwardAcpProcess(dbPath, { ...env(expected), ...(socket ? { ...socketEnv, BRIDGE_FIXTURE_SOCKET_UNIT: typeof socket === "string" ? socket : "1" } : {}) }, join(path, entry), cwd);
      try {
        const response = await initialize(server, 1);
        expect(response.error).toBeUndefined();
        expect(response.result?.agentCapabilities?._meta).toMatchObject({ "agent-bridge": { releaseIdentity: externalIdentity
          ? { commit } : { status: "unavailable" } } });
      } finally { await stopProcess(server); }
    }
    try {
      installRelease(release);
      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
      symlinkSync(release, join(root, "current"));
      installRelease(guestRoot);
      openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" }).close();
      const original = generation();
      gate.publish("verifying");
      await refused(original);
      gate.publish("accepted", "22222222-2222-2222-2222-222222222222");
      await refused(original); // same commit, new accepted transaction
      await refused("legacy");
      await refused(undefined);
      // The supported standalone MCP adapter starts its raw ACP child with
      // inherited workspace cwd, even if this is a named Desk descendant.
      const mcp = new Client({ name: "managed-descendant-test", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath, args: ["--import", "tsx", join(release, "src/mcp/stdio.ts")],
        cwd: root, stderr: "pipe",
        env: { PATH: process.env.PATH!, HOME: authHome, NODE_ENV: "test",
          NODE_OPTIONS: env().NODE_OPTIONS!, BRIDGE_PROJECT_DIR: root,
          DB_PATH: join(root, "bridge.sqlite"), BRIDGE_ACP_WORKSPACE_ROOT: root },
      });
      try {
        await mcp.connect(transport);
        expect((await mcp.callTool({ name: "list_workstreams", arguments: {} })).structuredContent)
          .toEqual({ workstreams: [], truncated: false });
      } finally { await mcp.close(); }
      gate.publish("accepted", "33333333-3333-3333-3333-333333333333", "b".repeat(40));
      await refused(generation()); // matching receipt fingerprint, wrong actual release
      gate.publish("accepted", "44444444-4444-4444-4444-444444444444");
      const current = generation();
      await allowed(current, release, true);
      const alternate = join(root, "alternate", commit);
      mkdirSync(dirname(alternate));
      installRelease(alternate);
      rmSync(join(root, "current"));
      symlinkSync(alternate, join(root, "current"));
      await refused(current, release); // same commit and receipt, wrong physical protected pointer
      rmSync(join(root, "current"));
      symlinkSync(release, join(root, "current"));
      await allowed(current, guestRoot, false);
      const previous = join(root, "guest-previous");
      renameSync(guestRoot, previous);
      installRelease(guestRoot);
      await refused(current, previous); // old WorkingDirectory, new canonical flat root
      // Even current root/commit must not authorize an unbound entrypoint.
      writeFileSync(join(guestRoot, entry), readFileSync(join(guestRoot, entry), "utf8") + "\n// changed\n");
      await refused(current, guestRoot);
      rmSync(gate.directory, { recursive: true });
      await allowed("legacy", release, true);
      await allowed(undefined, release, true); // old named launcher during legacy floor
      // A registered standalone socket instance cannot use the old generic
      // legacy path with an unrelated DB or a noncanonical active pointer.
      await refused("legacy", release, true);
      await refused(undefined, release, true);
      // The socket service prefix is authoritative even if a future systemd
      // generates an instance name that this release cannot contain.
      await refused("legacy", release, "malformed");
      await refused(undefined, release, "malformed");
      await refused("legacy", release, "wrong-slice");
      await refused("legacy", release, "nested");
      // Positive canonical launch and stale pointer refusal differ only in
      // the trusted symlink target. The loaded entry and DB are unchanged.
      rmSync(join(root, "current"));
      symlinkSync(commit, join(root, "current"));
      await allowed("legacy", release, true, release, true);
      await allowed("legacy", release, true, release, "v255");
      await allowed(undefined, release, true, root, true); // raw ACP descendant in valid fixed socket unit
      rmSync(join(root, "current"));
      symlinkSync(alternate, join(root, "current"));
      await refused("legacy", release, true, true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 90_000);

  it.each(["consistent", "mismatch", "missing", "replaceable"] as const)("reports installed release identity with a %s stamp", async (stamp) => {
    const root = mkdtempSync(join(tmpdir(), "outward-release-"));
    const current = join(root, "current");
    const version = "2026.12.20-1";
    const tag = "release-2026.12.20-1";
    const commit = "a".repeat(40);
    const release = join(root, stamp === "replaceable" ? "replaceable" : commit);
    let server: RunningOutwardAcp | undefined;
    try {
      mkdirSync(release);
      cpSync("src", join(release, "src"), { recursive: true });
      symlinkSync(join(process.cwd(), "node_modules"), join(release, "node_modules"));
      writeFileSync(join(release, "package.json"), JSON.stringify({ type: "module", version: stamp === "mismatch" ? "2026.12.20-2" : version }));
      if (stamp !== "missing") {
        writeFileSync(join(release, "manifest.json"), JSON.stringify({
          commit, release: { tag, compatibility_version: version },
        }));
      }
      symlinkSync(release, current);
      const dbPath = join(root, "bridge.sqlite");
      openDb(dbPath, { databaseRole: "interactive" }).close();
      server = startOutwardAcpProcess(dbPath, providerEnv(join(root, "provider.json")), join(current, "src/acpServer/stdio.ts"));
      const handshake = await initialize(server, 1);
      const expected = stamp === "consistent" ? { version, tag, commit } : { status: "unavailable" };
      expect(handshake.result?.agentCapabilities?._meta).toMatchObject({ "agent-bridge": { releaseIdentity: expected } });
      expect(handshake.result).toMatchObject({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: true } });
      if (stamp === "consistent") {
        const nextCommit = "b".repeat(40);
        const next = join(root, nextCommit);
        mkdirSync(next);
        writeFileSync(join(next, "package.json"), JSON.stringify({ version }));
        writeFileSync(join(next, "manifest.json"), JSON.stringify({
          commit: nextCommit, release: { tag, compatibility_version: version },
        }));
        rmSync(current);
        symlinkSync(next, current);
        const reinitialized = await initialize(server, 2);
        expect(reinitialized.result?.agentCapabilities?._meta).toMatchObject({ "agent-bridge": { releaseIdentity: expected } });
        expect((await newSession(server, 3, root)).result?.sessionId).toEqual(expect.any(String));
      }
    } finally {
      if (server) await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  it("preserves authenticated specialist collaboration and safe permissions through the resident worker without a Desk client", async () => {
    const root = mkdtempSync(join(tmpdir(), "outward-resident-collaboration-"));
    const dbPath = join(root, "bridge.sqlite");
    const db = openDb(dbPath, { databaseRole: "interactive" });
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const permissionLog = join(root, "permission-decisions.jsonl");
    const env = providerEnv(join(root, "provider-store.json"), {
      CODEX_EXECUTION_MODE: "safe", BRIDGE_EXECUTION_MODE: "trusted", FAKE_ACP_PERMISSION_LOG: permissionLog,
      FAKE_ACP_COLLABORATION: "1", FAKE_ACP_REPORT_OUTCOME: "1",
      AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS: "1", AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH: dbPath,
    });
    const desk = startOutwardAcpProcess(dbPath, { ...env, BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED: "1" });
    let worker: ChildProcessWithoutNullStreams | undefined;
    let workerOutput = "";
    const receipts = () => db.raw.prepare("SELECT id, event_kind, status, run_id, payload_json FROM event_receipts WHERE source = 'workstream-collaboration' ORDER BY id").all() as Array<{
      id: number; event_kind: string; status: string; run_id: string | null; payload_json: string;
    }>;
    // Synchronise on durable progress, with a watchdog for a stuck worker.
    const deadline = Date.now() + 90_000;
    const wait = async (predicate: () => boolean) => {
      while (!predicate() && worker && !processExited(worker) && Date.now() < deadline) await delay(50);
      expect(predicate(), `worker output=${workerOutput} receipts=${JSON.stringify(receipts())}`).toBe(true);
    };
    try {
      expect((await initialize(desk, 1)).result).toBeTruthy();
      const origin = (await newSession(desk, 2, root)).result!.sessionId!;
      const specialist = (await newSession(desk, 3, root)).result!.sessionId!;
      writePromptSession(desk, 4, origin, "BRIDGE_FIXTURE_DELEGATE " + specialist, { "agent-bridge/ordinary-continuations": 1 });
      const result = await readThroughResponse(desk, 4);
      expect(result.response.result?.stopReason, desk.stderr()).toBe("end_turn");
      const ordinaryRun = db.getLatestRunForConversation({
        surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: sessions.get(origin)!.conversationId,
      });
      expect(ordinaryRun?.status).toBe("done");
      await stopProcess(desk);
      expect(receipts()).toHaveLength(1);
      const task = receipts()[0];
      expect(task).toMatchObject({ event_kind: "task", status: "dispatching" });
      expect(db.pendingMsgCount(OUTWARD_ACP_SURFACE, sessions.get(specialist)!.conversationId)).toBe(1);
      worker = spawn(process.execPath, ["--import", "tsx", "src/acpServer/continuationWorker.ts"], {
        cwd: process.cwd(),
        env: { ...outwardProcessEnv(),
          ...env, HOME: authHome, DB_PATH: dbPath, BRIDGE_PROJECT_DIR: root, NODE_ENV: "test", AGENT_BRIDGE_INSTALLATION_ID: "" },
      });
      worker.stderr.on("data", data => { workerOutput += String(data); });
      worker.stdout.on("data", data => { workerOutput += String(data); });
      // Wait for the actual provider boundary to settle, even on the broken build.
      await wait(() => ["completed", "failed", "ambiguous", "cancelled"].includes(db.getEventReceipt(task.id)?.status ?? ""));
      const question = receipts().find(row => row.event_kind === "question");
      expect(question, workerOutput).toBeDefined();
      expect(JSON.parse(question!.payload_json)).toMatchObject({
        taskId: task.id, source: { sessionId: specialist }, destination: { sessionId: origin }, prompt: "Which criterion?",
      });
      await wait(() => receipts().filter(row => ["reply", "resume"].includes(row.event_kind) && row.status === "completed").length === 2);
      expect(receipts().map(row => row.event_kind).sort()).toEqual(["question", "reply", "resume", "task"]);
      expect(receipts().every(row => row.status === "completed")).toBe(true);
      const reply = receipts().find(row => row.event_kind === "reply")!;
      expect(JSON.parse(reply.payload_json)).toMatchObject({ taskId: task.id, questionId: question!.id,
        source: { sessionId: origin }, destination: { sessionId: specialist } });
      const resume = receipts().find(row => row.event_kind === "resume")!;
      expect(db.getRun(resume.run_id!)).toMatchObject({ chat_id: sessions.get(origin)!.conversationId, status: "done" });
      expect(db.getRun(reply.run_id!)).toMatchObject({ chat_id: sessions.get(specialist)!.conversationId, status: "done" });
      expect(db.getRun(db.getEventReceipt(task.id)!.run_id!)).toMatchObject({ chat_id: sessions.get(specialist)!.conversationId, status: "done" });
      expect(db.raw.prepare("SELECT COUNT(*) AS n FROM bridge_runs WHERE surface_identity = ?").get(OUTWARD_ACP_SURFACE)).toEqual({ n: 4 });
      await wait(() => db.executionCapacityCount() === 0 && db.pendingMessageCounts(OUTWARD_ACP_SURFACE).size === 0);
      const decisions = providerPermissionDecisions(permissionLog);
      const runIds = [ordinaryRun!.run_id, db.getEventReceipt(task.id)!.run_id, resume.run_id, reply.run_id];
      expect(decisions).toHaveLength(runIds.length);
      expect(decisions).toEqual(expect.arrayContaining(runIds.map((runId) => ({
        runId, provider: "codex", read: "allow", edit: "reject",
      }))));
    } finally {
      await stopProcess(desk);
      if (worker && !processExited(worker)) {
        const exited = once(worker, "exit");
        worker.kill("SIGTERM");
        await Promise.race([exited, delay(5_000)]);
        if (!processExited(worker)) { worker.kill("SIGKILL"); await exited; }
      }
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps a crashed ACP lane fenced while its provider child is still alive", async () => {
    const root = mkdtempSync(join(tmpdir(), "acp-live-child-"));
    const database = join(root, "bridge.sqlite");
    const runId = `live-provider-${process.pid}`;
    const setup = openDb(database, { serviceId: "acp:outward", runId: "different-lock-owner", lockLeaseMs: 10, databaseRole: "interactive" });
    new OutwardAcpSessionRepository(setup.raw).create({ sessionId: "live-s", conversationId: "acp:live", cwd: root });
    setup.insertRun(runId, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:live" }, "codex");
    expect(setup.acquireLock(OUTWARD_ACP_SURFACE, "acp:live")).not.toBeNull();
    setup.close();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: "ignore",
    });
    await once(child, "spawn");
    await delay(30);
    const server = startOutwardAcpProcess(database);
    try {
      await initialize(server, 1);
      const db = openDb(database, { databaseRole: "interactive" });
      try {
        expect(db.getRun(runId).status).toBe("running");
        expect(db.hasChatLock("acp:live")).toBe(true);
      } finally { db.close(); }
      expect((await promptSession(server, 2, "live-s", "do not replay")).response.error?.code).toBe(-32002);
    } finally {
      await stopProcess(server);
      child.kill("SIGKILL");
      await once(child, "exit");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("initializes while another connection holds the SQLite writer lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "acp-writer-lock-"));
    const dbPath = join(root, "bridge.sqlite");
    openDb(dbPath, { databaseRole: "interactive" }).close();
    const writer = new Database(dbPath);
    writer.exec("BEGIN IMMEDIATE");
    const server = startOutwardAcpProcess(dbPath);
    try {
      const result = await Promise.race([
        initialize(server, 1),
        delay(4000).then(() => { throw new Error("initialize blocked by SQLite writer"); }),
      ]);
      expect(result.result?.protocolVersion).toBe(acp.PROTOCOL_VERSION);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
      await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts a burst of clients during a live Run and a concurrent SQLite writer", async () => {
    const root = mkdtempSync(join(tmpdir(), "acp-burst-"));
    const dbPath = join(root, "bridge.sqlite");
    const setup = openDb(dbPath, { serviceId: "acp:outward", runId: "owner", databaseRole: "interactive" });
    setup.insertRun("active", { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:active" }, "codex");
    expect(setup.acquireLock(OUTWARD_ACP_SURFACE, "acp:active")).not.toBeNull();
    setup.close();
    const writer = new Database(dbPath);
    writer.exec("BEGIN IMMEDIATE");
    const clients = Array.from({ length: 4 }, () => startOutwardAcpProcess(dbPath));
    try {
      const results = await Promise.race([
        Promise.all(clients.map((client, index) => initialize(client, index + 1))),
        delay(10_000).then(() => { throw new Error("client burst blocked by SQLite writer"); }),
      ]);
      expect(results.map((result) => result.result?.protocolVersion)).toEqual([1, 1, 1, 1]);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
      await Promise.all(clients.map(stopProcess));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses a trusted launch workspace independent of the installation directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "acp-launch-root-"));
    const install = join(root, "install");
    const workspace = join(root, "workspace");
    mkdirSync(install);
    mkdirSync(workspace);
    symlinkSync(install, join(workspace, "escape"));
    const dbPath = join(install, "bridge.sqlite");
    openDb(dbPath, { databaseRole: "interactive" }).close();
    const server = startOutwardAcpProcess(dbPath, { ...providerEnv(join(root, "provider.json")), BRIDGE_ACP_WORKSPACE_ROOT: workspace });
    try {
      expect((await initialize(server, 1)).result?.protocolVersion).toBe(acp.PROTOCOL_VERSION);
      const sessionId = (await newSession(server, 2, workspace)).result?.sessionId;
      expect(sessionId).toBeTruthy();
      expect((await loadSession(server, 3, sessionId!, workspace)).response.result).toEqual({});
      expect((await promptSession(server, 4, sessionId!, "hello")).response.result?.stopReason).toBe("end_turn");
      expect((await newSession(server, 5, install)).error?.code).toBe(-32602);
      expect((await newSession(server, 6, join(workspace, "escape"))).error?.code).toBe(-32602);
    } finally {
      await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("initializes conservatively and persists stable outward session identity across process restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-"));
    const dbPath = join(root, "bridge.sqlite");
    const cwd = join(root, "workspace");
    mkdirSync(cwd);
    const setupDb = openDb(dbPath, { databaseRole: "interactive" });
    new OutwardAcpSessionRepository(setupDb.raw).create({
      sessionId: "legacy-nested-workstream",
      conversationId: "acp:legacy-nested-workstream",
      cwd,
    });
    const interruptedRunId = "interrupted-outward-run";
    const interruptedDb = openDb(dbPath, {
      ownerProcess: "00000000-0000-4000-8000-000000000000/1/1",
      runId: interruptedRunId,
      lockLeaseMs: 10,
      databaseRole: "interactive",
    });
    interruptedDb.insertRun(interruptedRunId, {
      surfaceIdentity: OUTWARD_ACP_SURFACE,
      chatKey: "acp:interrupted",
    }, "codex");
    expect(interruptedDb.acquireLock(OUTWARD_ACP_SURFACE, "acp:interrupted")).not.toBeNull();
    interruptedDb.close();
    setupDb.close();
    const staleAttachments = join(root, ".agent-bridge-attachments-after-crash");
    mkdirSync(staleAttachments, { mode: 0o700 });
    writeFileSync(join(staleAttachments, ".agent-bridge-staging-owner"), "agent-bridge-outward-attachment-v1\n", { mode: 0o600 });
    const nestedStaleAttachments = join(cwd, ".agent-bridge-attachments-nested-after-crash");
    mkdirSync(nestedStaleAttachments, { mode: 0o700 });
    writeFileSync(join(nestedStaleAttachments, ".agent-bridge-staging-owner"), "agent-bridge-outward-attachment-v1\n", { mode: 0o600 });
    const staleTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(staleAttachments, staleTime, staleTime);
    utimesSync(nestedStaleAttachments, staleTime, staleTime);
    await delay(20);

    let first: RunningOutwardAcp | null = null;
    let second: RunningOutwardAcp | null = null;
    try {
      first = startOutwardAcpProcess(dbPath, { BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED: "1" });
      const initialized = await initialize(first, 1);
      // The real stdio entrypoint (not a fake executor) must advertise
      // unattended ordinary continuations only with its supervised worker.
      expect((initialized.result?.agentCapabilities?._meta as
        Record<string, Record<string, unknown>> | undefined)?.["agent-bridge"]).toMatchObject({
          deferredCapacity: 1, ordinaryContinuations: 1, attachmentEnvelope: 1,
        });
      expect(existsSync(staleAttachments)).toBe(true);
      expect(existsSync(nestedStaleAttachments)).toBe(true);
      const recoveredDb = openDb(dbPath, { databaseRole: "interactive" });
      expect(recoveredDb.getRun(interruptedRunId)).toMatchObject({
        status: "failed",
        error: "Process interrupted by bridge restart",
      });
      recoveredDb.close();
      expect(initialized).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: "agent-bridge" },
        },
      });
      expect(initialized.result?.agentCapabilities).not.toHaveProperty("promptCapabilities");
      expect(initialized.result?.agentCapabilities).not.toHaveProperty("mcpCapabilities");

      const created = await newSession(first, 2, cwd);
      expect(created).toMatchObject({ jsonrpc: "2.0", id: 2, result: { sessionId: expect.any(String) } });
      const sessionId = created.result?.sessionId;
      expect(sessionId).toBeTruthy();

      const invalidCwd = await newSession(first, 3, "relative/workspace");
      expect(invalidCwd).toMatchObject({
        jsonrpc: "2.0",
        id: 3,
        error: { code: -32602, data: { field: "cwd" } },
      });

      const unsupportedDirectories = await newSession(first, 4, cwd, {
        additionalDirectories: [join(root, "other-workspace")],
      });
      expect(unsupportedDirectories).toMatchObject({
        jsonrpc: "2.0",
        id: 4,
        error: { code: -32602, data: { field: "additionalDirectories" } },
      });

      const unsupportedMcp = await newSession(first, 5, cwd, {
        mcpServers: [{ name: "test", command: "echo", args: [], env: [] }],
      });
      expect(unsupportedMcp).toMatchObject({
        jsonrpc: "2.0",
        id: 5,
        error: { code: -32602, data: { field: "mcpServers" } },
      });

      await stopProcess(first);
      first = null;

      const persisted = openDb(dbPath, { databaseRole: "interactive" });
      const row = persisted.raw.prepare(`
        SELECT session_id, conversation_id, cwd
        FROM outward_acp_sessions
        WHERE session_id = ?
      `).get(sessionId) as { session_id: string; conversation_id: string; cwd: string } | undefined;
      expect(row).toEqual({
        session_id: sessionId,
        conversation_id: expect.stringMatching(/^acp:[0-9a-f-]+$/),
        cwd,
      });
      expect(row?.conversation_id).not.toBe(sessionId);
      persisted.close();

      second = startOutwardAcpProcess(dbPath);
      await initialize(second, 6);
      const afterRestart = await newSession(second, 7, cwd);
      expect(afterRestart.result?.sessionId).toEqual(expect.any(String));
      expect(afterRestart.result?.sessionId).not.toBe(sessionId);
      await stopProcess(second);
      second = null;

      const reopened = openDb(dbPath, { databaseRole: "interactive" });
      expect(reopened.raw.prepare("SELECT COUNT(*) AS count FROM outward_acp_sessions").get()).toEqual({ count: 3 });
      expect(reopened.raw.prepare("SELECT conversation_id FROM outward_acp_sessions WHERE session_id = ?").get(sessionId)).toEqual({
        conversation_id: row?.conversation_id,
      });
      reopened.close();
    } finally {
      if (first) await stopProcess(first);
      if (second) await stopProcess(second);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resumes the same outward and inward sessions after restart without replaying the first answer", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-prompt-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    const env = providerEnv(providerStore);
    openDb(dbPath, { databaseRole: "interactive" }).close();

    let first: RunningOutwardAcp | null = null;
    let second: RunningOutwardAcp | null = null;
    try {
      first = startOutwardAcpProcess(dbPath, env);
      await initialize(first, 1);
      const created = await newSession(first, 2, root);
      const outwardSessionId = created.result?.sessionId;
      expect(outwardSessionId).toEqual(expect.any(String));
      const namingDb = openDb(dbPath, { databaseRole: "interactive" });
      try {
        new OutwardAcpSessionRepository(namingDb.raw).update(outwardSessionId!, { title: "Customer Portal" });
      } finally { namingDb.close(); }

      const firstTurn = await promptSession(first, 3, outwardSessionId!, "PHASED first wire prompt CTX_FACT_V1=ORCHID47");
      expect(firstTurn.response).toMatchObject({
        jsonrpc: "2.0",
        id: 3,
        result: { stopReason: "end_turn" },
      });
      const firstUpdates = firstTurn.notifications.filter((notification) => notification.method === "session/update");
      expect(firstUpdates.every((notification) => notification.params?.sessionId === outwardSessionId)).toBe(true);
      expect(JSON.stringify(firstUpdates)).not.toContain("thinking out loud");
      const firstAnswers = firstUpdates.filter((notification) => {
        const update = notification.params?.update as { sessionUpdate?: unknown } | undefined;
        return update?.sessionUpdate === "agent_message_chunk";
      });
      expect(firstAnswers).toHaveLength(1);
      expect(firstAnswers[0]?.params?.update).toMatchObject({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: expect.stringContaining("PHASED first wire prompt") },
      });

      expect(JSON.stringify(firstAnswers)).toContain(join(root, ".agent-bridge/context/workstreams", outwardSessionId!));
      expect(JSON.stringify(firstAnswers)).toContain("Customer Portal");
      expect(existsSync(join(root, ".agent-bridge/context"))).toBe(false);

      await stopProcess(first);
      first = null;

      const conversationId = conversationIdForSession(dbPath, outwardSessionId!);
      const afterFirst = openDb(dbPath, { databaseRole: "interactive" });
      const firstProviderSessionId = afterFirst.getAcpSessionBinding( { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversationId }, "codex")?.acpSessionId;
      expect(firstProviderSessionId).toEqual(expect.any(String));
      new OutwardAcpSessionRepository(afterFirst.raw).update(outwardSessionId!, { title: "Customer Self-Service" });
      afterFirst.close();

      second = startOutwardAcpProcess(dbPath, env);
      await initialize(second, 4);
      const secondTurn = await promptSession(second, 5, outwardSessionId!, "PHASED second wire prompt CTX_RECALL_V1");
      expect(secondTurn.response).toMatchObject({
        jsonrpc: "2.0",
        id: 5,
        result: { stopReason: "end_turn" },
      });
      const secondUpdates = secondTurn.notifications.filter((notification) => notification.method === "session/update");
      expect(secondUpdates.length).toBeGreaterThan(0);
      expect(secondUpdates.every((notification) => notification.params?.sessionId === outwardSessionId)).toBe(true);
      expect(JSON.stringify(secondUpdates)).not.toContain("PHASED first wire prompt");
      expect(JSON.stringify(secondUpdates)).not.toContain("thinking out loud");
      expect(secondUpdates.some((notification) => {
        const update = notification.params?.update as { sessionUpdate?: unknown } | undefined;
        return update?.sessionUpdate === "tool_call";
      })).toBe(true);
      expect(secondUpdates.some((notification) => {
        const update = notification.params?.update as { sessionUpdate?: unknown } | undefined;
        return update?.sessionUpdate === "usage_update";
      })).toBe(true);
      const secondAnswers = secondUpdates.filter((notification) => {
        const update = notification.params?.update as { sessionUpdate?: unknown } | undefined;
        return update?.sessionUpdate === "agent_message_chunk";
      });
      expect(secondAnswers).toHaveLength(1);
      expect(secondAnswers[0]?.params?.update).toMatchObject({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: expect.stringContaining("PHASED second wire prompt") },
      });
      // Only native provider-session resume can supply the earlier-turn fact:
      // no second prompt or outward replay contains ORCHID47.
      expect(JSON.stringify(secondAnswers[0]?.params?.update)).toContain("recalled:ORCHID47");
      expect(JSON.stringify(secondAnswers)).toContain(join(root, ".agent-bridge/context/workstreams", outwardSessionId!));
      expect(JSON.stringify(secondAnswers)).toContain("Customer Self-Service");
      expect(JSON.stringify(secondAnswers)).not.toContain("Customer Portal");

      await stopProcess(second);
      second = null;

      const persisted = openDb(dbPath, { databaseRole: "interactive" });
      const finalProviderSessionId = persisted.getAcpSessionBinding( { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversationId }, "codex")?.acpSessionId;
      expect(finalProviderSessionId).toBe(firstProviderSessionId);
      expect(finalProviderSessionId).not.toBe(outwardSessionId);
      expect(persisted.getRecentConvTurns(conversationId, 20, undefined, OUTWARD_ACP_SURFACE)
        .filter((turn) => turn.role === "user").map((turn) => turn.text))
        .toEqual(["PHASED first wire prompt CTX_FACT_V1=ORCHID47", "PHASED second wire prompt CTX_RECALL_V1"]);
      expect(persisted.raw.prepare(`
        SELECT COUNT(*) AS count
        FROM bridge_runs
        WHERE chat_id = ? AND status = 'done'
      `).get(conversationId)).toEqual({ count: 2 });
      persisted.close();
    } finally {
      if (first) await stopProcess(first);
      if (second) await stopProcess(second);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it("replays durable history on session/load without creating a new Run or leaking provider identity", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-load-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    const env = providerEnv(providerStore);
    openDb(dbPath, { databaseRole: "interactive" }).close();

    let first: RunningOutwardAcp | null = null;
    let second: RunningOutwardAcp | null = null;
    try {
      first = startOutwardAcpProcess(dbPath, env);
      await initialize(first, 1);
      const created = await newSession(first, 2, root);
      const outwardSessionId = created.result?.sessionId!;
      const conversationId = conversationIdForSession(dbPath, outwardSessionId);

      await promptSession(first, 3, outwardSessionId, "LOAD first wire prompt");
      await stopProcess(first);
      first = null;

      const runCountBefore = openDb(dbPath, { databaseRole: "interactive" });
      const before = runCountBefore.raw.prepare(`
        SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ? AND status = 'done'
      `).get(conversationId) as { count: number };
      runCountBefore.close();
      expect(before.count).toBe(1);

      second = startOutwardAcpProcess(dbPath, env);
      await initialize(second, 4);

      const badCwd = await loadSession(second, 5, outwardSessionId, join(root, "wrong-workspace"));
      expect(badCwd.response).toMatchObject({
        jsonrpc: "2.0",
        id: 5,
        error: { code: -32602, data: { field: "cwd" } },
      });

      const unknownSession = await loadSession(second, 6, "not-a-real-session", root);
      expect(unknownSession.response).toMatchObject({
        jsonrpc: "2.0",
        id: 6,
        error: { code: -32602, data: { field: "sessionId" } },
      });

      const loaded = await loadSession(second, 7, outwardSessionId, root);
      expect(loaded.response).toMatchObject({ jsonrpc: "2.0", id: 7, result: {} });
      const replayUpdates = loaded.notifications.filter((notification) => notification.method === "session/update");
      expect(replayUpdates.every((notification) => notification.params?.sessionId === outwardSessionId)).toBe(true);
      expect(JSON.stringify(replayUpdates)).toContain("LOAD first wire prompt");
      expect(JSON.stringify(replayUpdates)).not.toMatch(/codex-session|acpSessionId/);

      const runCountAfterLoad = openDb(dbPath, { databaseRole: "interactive" });
      const afterLoad = runCountAfterLoad.raw.prepare(`
        SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?
      `).get(conversationId) as { count: number };
      runCountAfterLoad.close();
      expect(afterLoad.count).toBe(1);

      const secondTurn = await promptSession(second, 8, outwardSessionId, "LOAD second wire prompt");
      expect(secondTurn.response).toMatchObject({ jsonrpc: "2.0", id: 8, result: { stopReason: "end_turn" } });
      const secondUpdates = secondTurn.notifications.filter((notification) => notification.method === "session/update");
      expect(JSON.stringify(secondUpdates)).not.toContain("LOAD first wire prompt");

      await stopProcess(second);
      second = null;
    } finally {
      if (first) await stopProcess(first);
      if (second) await stopProcess(second);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it("resolves inward provider permission requests under Bridge policy without ever exposing them to the outward client", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-permission-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    openDb(dbPath, { databaseRole: "interactive" }).close();

    let server: RunningOutwardAcp | null = null;
    try {
      // No CODEX_EXECUTION_MODE/BRIDGE_EXECUTION_MODE override -> defaults to
      // "safe", so the fake provider's non-read/search/think permission
      // request must be denied by Bridge policy, not by the outward client
      // (which is never asked at all).
      server = startOutwardAcpProcess(dbPath, providerEnv(providerStore, { FAKE_ACP_PERMISSION_ON: "ESCALATE" }));
      await initialize(server, 1);
      const created = await newSession(server, 2, root);
      const outwardSessionId = created.result?.sessionId!;

      const turn = await promptSession(server, 3, outwardSessionId, "ESCALATE the edit");
      expect(turn.response).toMatchObject({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

      // The permission negotiation happens entirely on the inward Bridge<->provider
      // pipe; every message that actually crosses the outward stdio boundary is
      // a plain session/update notification, never a permission request/response.
      expect(turn.notifications.every((notification) => notification.method === "session/update")).toBe(true);
      expect(turn.notifications.some((notification) => notification.method === acp.methods.client.session.requestPermission)).toBe(false);

      await stopProcess(server);
      server = null;
    } finally {
      if (server) await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it("honors server-configured trusted execution mode for inward permission requests, still never exposed outward", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-permission-trusted-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    openDb(dbPath, { databaseRole: "interactive" }).close();

    let server: RunningOutwardAcp | null = null;
    try {
      // The outward client has no field anywhere in session/new or
      // session/prompt to request trusted execution -- this is a
      // server-side/env-configured Bridge policy, not a client choice.
      server = startOutwardAcpProcess(dbPath, providerEnv(providerStore, {
        FAKE_ACP_PERMISSION_ON: "ESCALATE",
        CODEX_EXECUTION_MODE: "trusted",
      }));
      await initialize(server, 1);
      const created = await newSession(server, 2, root);
      const outwardSessionId = created.result?.sessionId!;

      const turn = await promptSession(server, 3, outwardSessionId, "ESCALATE the edit");
      expect(turn.response).toMatchObject({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
      expect(turn.notifications.every((notification) => notification.method === "session/update")).toBe(true);
      expect(turn.notifications.some((notification) => notification.method === acp.methods.client.session.requestPermission)).toBe(false);

      await stopProcess(server);
      server = null;
    } finally {
      if (server) await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it.each(["safe", "trusted"] as const)("keeps the outward session stable and honours the fallback provider's configured %s permissions", async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-fallback-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    openDb(dbPath, { databaseRole: "interactive" }).close();

    const permissionLog = join(root, "permission-decisions.jsonl");
    const failOnceMarker = join(root, "fail-once-marker");
    let server: RunningOutwardAcp | null = null;
    try {
      // No BRIDGE_PROVIDER_LOCK -> unlocked chain "codex,claude": Bridge, not
      // the outward server, owns provider selection/fallback via the same
      // generic ProviderFallbackChain/router Telegram and autonomy use.
      server = startOutwardAcpProcess(dbPath, {
        ...fallbackProviderEnv(providerStore),
        FAKE_ACP_FAIL_ONCE_MARKER: failOnceMarker,
        FAKE_ACP_PERMISSION_LOG: permissionLog,
        BRIDGE_EXECUTION_MODE: mode === "safe" ? "trusted" : "safe",
        CLAUDE_EXECUTION_MODE: mode,
      });
      await initialize(server, 1);
      const created = await newSession(server, 2, root);
      const outwardSessionId = created.result?.sessionId!;
      const conversationId = conversationIdForSession(dbPath, outwardSessionId);

      const firstTurn = await promptSession(server, 3, outwardSessionId, "hello there");
      expect(firstTurn.response).toMatchObject({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

      const beforeFallback = openDb(dbPath, { databaseRole: "interactive" });
      expect(beforeFallback.getAcpSessionBinding( { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversationId }, "codex")).not.toBeNull();
      expect(beforeFallback.getAcpSessionBinding( { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversationId }, "claude")).toBeNull();
      beforeFallback.close();

      // codex's fake provider throws a usage-limit-classified error on this
      // first attempt only; Bridge's existing capacity-exhaustion routing
      // must fall back to claude within this single outward turn, invisibly
      // to the outward client.
      const fallbackTurn = await promptSession(server, 4, outwardSessionId, "FAIL_ONCE_THEN_SUCCEED");
      expect(fallbackTurn.response).toMatchObject({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
      const fallbackUpdates = fallbackTurn.notifications.filter((notification) => notification.method === "session/update");
      expect(fallbackUpdates.every((notification) => notification.params?.sessionId === outwardSessionId)).toBe(true);
      // Provider identities are permitted only in Bridge-owned, empty
      // metadata transitions, never in the displayed assistant text or native
      // session IDs. The fallback remains otherwise invisible to the client.
      const fallbackMarkers = fallbackUpdates.filter((notification) =>
        (notification.params?.update as any)?._meta?.["agent-bridge/provider-fallback"]);
      expect(fallbackMarkers).toHaveLength(1);
      expect(fallbackMarkers[0].params?.update).toMatchObject({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: { "agent-bridge/provider-fallback": {
          fromProvider: "codex", toProvider: "claude", reason: "capacity",
        } },
      });
      const visibleUpdates = fallbackUpdates.filter((notification) => !fallbackMarkers.includes(notification));
      expect(JSON.stringify(visibleUpdates)).not.toMatch(/claude|codex/i);

      const afterFallback = openDb(dbPath, { databaseRole: "interactive" });
      expect(afterFallback.getAcpSessionBinding( { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversationId }, "claude")).not.toBeNull();
      const runs = afterFallback.raw.prepare(`
        SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ? AND status = 'done'
      `).get(conversationId) as { count: number };
      // Exactly one durable Run per outward turn -- the abandoned codex
      // attempt inside the fallback turn must not leave a second completed
      // Run, and the fallback turn's Run must not be missing either.
      const fallbackRun = afterFallback.getLatestRunForConversation({ surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversationId });
      afterFallback.close();
      expect(runs.count).toBe(2);
      expect(fallbackRun?.bot).toBe("claude");
      expect(providerPermissionDecisions(permissionLog)).toEqual([
        expect.objectContaining({ provider: "codex", read: "allow", edit: mode === "safe" ? "allow" : "reject" }),
        { runId: fallbackRun!.run_id, provider: "claude", read: "allow", edit: mode === "safe" ? "reject" : "allow" },
      ]);

      // The router keeps its fallback position for the rest of this process:
      // a third turn should go straight to claude, not retry exhausted codex.
      const thirdTurn = await promptSession(server, 5, outwardSessionId, "sticks with the fallback provider");
      expect(thirdTurn.response).toMatchObject({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } });

      await stopProcess(server);
      server = null;
    } finally {
      if (server) await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);


  it("preserves Workstream context while switching providers away and back across an ACP restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-1075-provider-handoff-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    openDb(dbPath, { databaseRole: "interactive" }).close();
    let first: RunningOutwardAcp | null = null;
    let second: RunningOutwardAcp | null = null;
    try {
      first = startOutwardAcpProcess(dbPath, fallbackProviderEnv(providerStore));
      await initialize(first, 1);
      const created = await newSession(first, 2, root);
      const outwardSession = created.result?.sessionId!;
      expect(outwardSession).toEqual(expect.any(String));
      const conversation = conversationIdForSession(dbPath, outwardSession);
      expect((await promptSession(first, 3, outwardSession, "first on codex")).response.result?.stopReason).toBe("end_turn");

      let db = openDb(dbPath, { databaseRole: "interactive" });
      const codexBefore = db.getAcpSessionBinding(
        { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversation }, "codex",
      )?.acpSessionId;
      expect(codexBefore).toEqual(expect.any(String));
      db.close();

      expect((await selectWorkstreamProvider(first, 4, outwardSession, root, "claude")).error).toBeUndefined();
      expect((await promptSession(first, 5, outwardSession, "second on claude")).response.result?.stopReason).toBe("end_turn");

      db = openDb(dbPath, { databaseRole: "interactive" });
      const claudeBefore = db.getAcpSessionBinding(
        { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversation }, "claude",
      )?.acpSessionId;
      expect(claudeBefore).toEqual(expect.any(String));
      expect(claudeBefore).not.toBe(codexBefore);
      expect(db.getAcpSessionBinding(
        { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversation }, "codex",
      )?.acpSessionId).toBe(codexBefore);
      db.close();

      await stopProcess(first);
      first = null;
      second = startOutwardAcpProcess(dbPath, fallbackProviderEnv(providerStore));
      await initialize(second, 6);
      expect((await selectWorkstreamProvider(second, 7, outwardSession, root, "codex")).error).toBeUndefined();

      db = openDb(dbPath, { databaseRole: "interactive" });
      // Switching back clears the *target* provider's stale native session
      // and requires a fresh handoff; the other provider remains isolated.
      expect(db.getAcpSessionBinding(
        { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversation }, "codex",
      )).toBeNull();
      expect(db.getAcpSessionBinding(
        { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversation }, "claude",
      )?.acpSessionId).toBe(claudeBefore);
      db.close();

      expect((await promptSession(second, 8, outwardSession, "third on codex")).response.result?.stopReason).toBe("end_turn");
      db = openDb(dbPath, { databaseRole: "interactive" });
      const codexAfter = db.getAcpSessionBinding(
        { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversation }, "codex",
      )?.acpSessionId;
      expect(codexAfter).toEqual(expect.any(String));
      expect(codexAfter).not.toBe(codexBefore);
      expect(codexAfter).not.toBe(claudeBefore);
      expect((db.raw.prepare(`SELECT COUNT(*) AS count FROM bridge_runs
        WHERE surface_identity = ? AND chat_id = ? AND status = 'done'`)
        .get(OUTWARD_ACP_SURFACE, conversation) as { count: number }).count).toBe(3);
      expect(conversationIdForSession(dbPath, outwardSession)).toBe(conversation);
      db.close();
    } finally {
      if (first) await stopProcess(first);
      if (second) await stopProcess(second);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45000);

  it("routes session/cancel through Bridge execution ownership and settles the Run as cancelled", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-cancel-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    openDb(dbPath, { databaseRole: "interactive" }).close();

    let server: RunningOutwardAcp | null = null;
    try {
      server = startOutwardAcpProcess(dbPath, providerEnv(providerStore));
      await initialize(server, 1);
      const created = await newSession(server, 2, root);
      const outwardSessionId = created.result?.sessionId;
      expect(outwardSessionId).toEqual(expect.any(String));
      const conversationId = conversationIdForSession(dbPath, outwardSessionId!);

      writePromptSession(server, 3, outwardSessionId!, "HANG");
      await waitForRunningRun(dbPath, conversationId);
      cancelSession(server, outwardSessionId!);
      const turn = await readThroughResponse(server, 3);
      expect(turn.response).toMatchObject({
        jsonrpc: "2.0",
        id: 3,
        result: { stopReason: "cancelled" },
      });
      expect(JSON.stringify(turn.notifications)).not.toContain("agent_message_chunk");

      await stopProcess(server);
      server = null;

      const persisted = openDb(dbPath, { databaseRole: "interactive" });
      expect(persisted.raw.prepare(`
        SELECT status
        FROM bridge_runs
        WHERE chat_id = ?
        ORDER BY started_at DESC
        LIMIT 1
      `).get(conversationId)).toEqual({ status: "cancelled" });
      persisted.close();
    } finally {
      if (server) await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("honors JSON-RPC request cancellation while transport loss alone preserves an accepted Run", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-request-cancel-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    openDb(dbPath, { databaseRole: "interactive" }).close();

    let server: RunningOutwardAcp | null = null;
    try {
      server = startOutwardAcpProcess(dbPath, providerEnv(providerStore));
      await initialize(server, 1);
      const created = await newSession(server, 2, root);
      const sessionId = created.result?.sessionId!;
      const conversationId = conversationIdForSession(dbPath, sessionId);
      writePromptSession(server, 3, sessionId, "HANG");
      await waitForRunningRun(dbPath, conversationId);
      server.child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 3 },
      })}\n`);
      const cancelled = await readThroughResponse(server, 3);
      expect(cancelled.response.error?.code === -32800 || cancelled.response.result?.stopReason === "cancelled").toBe(true);

      const db = openDb(dbPath, { databaseRole: "interactive" });
      expect(db.raw.prepare(`
        SELECT status FROM bridge_runs WHERE chat_id = ? ORDER BY started_at DESC LIMIT 1
      `).get(conversationId)).toEqual({ status: "cancelled" });
      db.close();
    } finally {
      if (server) await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finishes an accepted Run that keeps logging after both client pipes have closed", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-closed-pipes-"));
    const dbPath = join(root, "bridge.sqlite");
    const [started, logged, release, readerPid, provider] = ["started", "logged", "release", "reader", "provider.sh"].map((name) => join(root, name));
    openDb(dbPath, { databaseRole: "interactive" }).close();
    // Keeps writing to stderr after the disconnect; each line is forwarded to the server's own stderr.
    writeFileSync(provider, `#!/bin/bash
( until [ -e "$FAKE_ACP_STARTED_FILE.closed" ]; do sleep 0.05; done
  for line in 1 2 3 4 5; do echo "provider diagnostic $line" >&2; sleep 0.1; done; touch "${logged}" ) &
exec "${process.execPath}" "${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")}" "${fakeAgent}"
`, { mode: 0o755 });
    // spawn() pipes are sockets. Production uses kernel pipes, whose closed-reader errors differ.
    const child = spawn("/bin/bash", ["-c", `exec "$@" 2> >(echo $BASHPID > "${readerPid}"; exec cat > /dev/null)`, "bash",
      process.execPath, "--import", "tsx", "src/acpServer/stdio.ts"], {
      env: {
        ...outwardProcessEnv(), HOME: authHome, DB_PATH: dbPath, BRIDGE_PROJECT_DIR: root, NODE_ENV: "test", AGENT_BRIDGE_INSTALLATION_ID: "",
        ...providerEnv(join(root, "provider-sessions.json"), {
          CODEX_ACP_COMMAND: provider, CODEX_ACP_ARGS: "", FAKE_ACP_STARTED_FILE: started, FAKE_ACP_RELEASE_FILE: release,
        }),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const output = createInterface({ input: child.stdout });
    const server: RunningOutwardAcp = { child, output, lines: output[Symbol.asyncIterator](), stderr: () => "" };
    const until = async (path: string) => {
      const deadline = Date.now() + 10_000;
      while (!existsSync(path) && Date.now() < deadline) await delay(20);
      expect(existsSync(path)).toBe(true);
    };
    try {
      await initialize(server, 1);
      const sessionId = (await newSession(server, 2, root)).result!.sessionId!;
      const conversationId = conversationIdForSession(dbPath, sessionId);
      writePromptSession(server, 3, sessionId, "WAIT_FOR_RELEASE");
      await until(started);
      child.stdin.end();
      child.stdout.destroy();
      process.kill(Number(readFileSync(readerPid, "utf8")));
      writeFileSync(`${started}.closed`, "");
      const logDeadline = Date.now() + 10_000;
      while (!existsSync(logged) && !processExited(child) && Date.now() < logDeadline) await delay(20);
      writeFileSync(release, "continue");
      await waitForExit(server, 10_000);
      expect(child.exitCode).toBe(0);
      const db = openDb(dbPath, { databaseRole: "interactive" });
      expect(db.raw.prepare("SELECT status FROM bridge_runs WHERE chat_id = ?").all(conversationId)).toEqual([{ status: "done" }]);
      expect(db.raw.prepare("SELECT COUNT(*) AS count FROM conversation_turns WHERE chat_key = ? AND role = 'assistant'")
        .get(conversationId)).toEqual({ count: 1 });
      db.close();
    } finally {
      await stopProcess(server);
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it("finishes an accepted Run and retains its answer after the ACP client disconnects", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-acp-disconnect-"));
    const dbPath = join(root, "bridge.sqlite");
    const providerStore = join(root, "provider-sessions.json");
    const providerStarted = join(root, "provider-started");
    const providerRelease = join(root, "provider-release");
    openDb(dbPath, { databaseRole: "interactive" }).close();

    let server: RunningOutwardAcp | null = null;
    let reconnect: RunningOutwardAcp | null = null;
    try {
      server = startOutwardAcpProcess(dbPath, providerEnv(providerStore, {
        FAKE_ACP_STARTED_FILE: providerStarted,
        FAKE_ACP_RELEASE_FILE: providerRelease,
      }));
      await initialize(server, 1);
      const created = await newSession(server, 2, root);
      const outwardSessionId = created.result?.sessionId;
      expect(outwardSessionId).toEqual(expect.any(String));
      const conversationId = conversationIdForSession(dbPath, outwardSessionId!);

      const requestId = "desk-operation-continuity-1";
      writePromptSession(server, 3, outwardSessionId!, "WAIT_FOR_RELEASE", { "agent-bridge/request-id": requestId });
      await waitForRunningRun(dbPath, conversationId);
      const startDeadline = Date.now() + 2_000;
      while (!existsSync(providerStarted) && Date.now() < startDeadline) await delay(10);
      expect(existsSync(providerStarted)).toBe(true);
      server.child.stdin.end();
      await delay(100);
      expect(processExited(server.child)).toBe(false);
      writeFileSync(providerRelease, "continue");
      await waitForExit(server, 5_000);

      const persisted = openDb(dbPath, { databaseRole: "interactive" });
      const run = persisted.raw.prepare(`
        SELECT status
        FROM bridge_runs
        WHERE chat_id = ?
        ORDER BY started_at DESC
        LIMIT 1
      `).get(conversationId);
      expect(run).toEqual({ status: "done" });
      expect(persisted.raw.prepare(`
        SELECT COUNT(*) AS count FROM conversation_turns
        WHERE chat_key = ? AND surface_identity = 'acp:outward' AND role = 'assistant'
      `).get(conversationId)).toEqual({ count: 1 });
      expect(persisted.raw.prepare(`
        SELECT COUNT(*) AS count FROM conversation_turns
        WHERE chat_key = ? AND surface_identity = 'acp:outward' AND role = 'user'
      `).get(conversationId)).toEqual({ count: 1 });
      expect(persisted.raw.prepare(`
        SELECT COUNT(*) AS count FROM settings
        WHERE key LIKE 'outward-user-turn-operation:v1:%' AND value = ?
      `).get(requestId)).toEqual({ count: 1 });
      persisted.close();

      server.output.close();
      server = null;
      reconnect = startOutwardAcpProcess(dbPath, providerEnv(providerStore));
      await initialize(reconnect, 4);
      const loaded = await loadSession(reconnect, 5, outwardSessionId!, root);
      expect(loaded.response).toMatchObject({ jsonrpc: "2.0", id: 5, result: {} });
      expect(JSON.stringify(loaded.notifications)).toContain("WAIT_FOR_RELEASE");
      expect(JSON.stringify(loaded.notifications)).toContain("continue");
      const sameRunCount = openDb(dbPath, { databaseRole: "interactive" });
      expect(sameRunCount.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get(conversationId))
        .toEqual({ count: 1 });
      sameRunCount.close();
    } finally {
      if (server) await stopProcess(server);
      if (reconnect) await stopProcess(reconnect);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function writeSocketFixtureProvider(provider: string, loader: string): void {
  writeFileSync(provider, `#!/usr/bin/env -S node --import ${loader}
import { startFakeAcpStdioServer } from ${JSON.stringify(fakeAgent)};
startFakeAcpStdioServer();
`, { mode: 0o700 });
}

async function boundedSocketFixtureOperation<T>(operation: Promise<T>, description: string, timeoutMs = 12_000): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([operation, delay(timeoutMs, undefined, { signal: controller.signal })
      .then(() => { throw new Error(description + " timed out"); })]);
  } finally { controller.abort(); }
}

// Exercise the same shebang entry used by the hosted mechanism fixture. This
// does not need systemd, credentials, a provider account, or a Bridge Run.
it("starts the hosted socket fixture fake agent and reaches its bounded prompt marker", async () => {
  const root = mkdtempSync(join(tmpdir(), "desk-socket-provider-entry-"));
  const provider = join(root, "provider.mjs");
  const started = join(root, "started");
  const release = join(root, "release");
  writeSocketFixtureProvider(provider, join(process.cwd(), "node_modules/tsx/dist/loader.mjs"));
  const child = spawn(provider, [], {
    cwd: root, env: { HOME: root, PATH: dirname(process.execPath) + ":/usr/bin:/bin",
      FAKE_ACP_STARTED_FILE: started, FAKE_ACP_RELEASE_FILE: release },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const output = createInterface({ input: child.stdout });
  const server: RunningOutwardAcp = { child, output, lines: output[Symbol.asyncIterator](), stderr: () => stderr };
  try {
    expect((await boundedSocketFixtureOperation(initialize(server, 1), "fixture initialize", 4_000)).result?.protocolVersion).toBe(acp.PROTOCOL_VERSION);
    const session = (await boundedSocketFixtureOperation(newSession(server, 2, root), "fixture session/new", 4_000)).result!.sessionId!;
    writePromptSession(server, 3, session, "WAIT_FOR_RELEASE");
    const deadline = Date.now() + 4_000;
    while (!existsSync(started) && Date.now() < deadline) await delay(20);
    expect(existsSync(started), server.stderr()).toBe(true);
    writeFileSync(release, "continue");
    expect((await boundedSocketFixtureOperation(readThroughResponse(server, 3), "fixture prompt response", 4_000)).response.result?.stopReason).toBe("end_turn");
  } finally {
    await stopProcess(server);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

const socketFixtureInstancePattern = /^agent-bridge-desk-acp@[0-9][0-9_-]*(?:-unknown)?\.service$/;
interface StoppedSocketFixtureRecord {
  activeState: string;
  subState: string;
  mainPid: string;
  controlPid: string;
  controlGroup: string;
  cgroupExists: boolean;
}

function assertObservedSocketFixtureUnit(unit: string, allowed: ReadonlySet<string>): void {
  expect(unit).toMatch(socketFixtureInstancePattern);
  expect(allowed.has(unit), "unexpected retained socket instance").toBe(true);
}

function assertStoppedSocketFixtureRecord(unit: string, allowed: ReadonlySet<string>, record: StoppedSocketFixtureRecord): string {
  assertObservedSocketFixtureUnit(unit, allowed);
  // A retained failed record (e.g. ExecStartPre interrupted during stop)
  // is not a surviving process. Match the rollout owner's terminal pairs.
  expect(record.activeState === "inactive" && ["dead", "exited"].includes(record.subState) ||
    record.activeState === "failed" && ["dead", "failed"].includes(record.subState)).toBe(true);
  expect(record.mainPid).toBe("0");
  expect(record.controlPid).toBe("0");
  expect(record.controlGroup).toBe("");
  expect(record.cgroupExists).toBe(false);
  return record.activeState;
}

it("accepts only exact terminal socket fixture records with no surviving processes or cgroup", () => {
  const unit = "agent-bridge-desk-acp@1-234-1001.service";
  const observed = new Set([unit]);
  const stopped = { activeState: "failed", subState: "failed", mainPid: "0", controlPid: "0", controlGroup: "", cgroupExists: false };
  expect(assertStoppedSocketFixtureRecord(unit, observed, stopped)).toBe("failed");
  expect(assertStoppedSocketFixtureRecord(unit, observed, { ...stopped, activeState: "inactive", subState: "dead" })).toBe("inactive");
  expect(() => assertStoppedSocketFixtureRecord("agent-bridge-desk-acp@2-345-1001.service", observed, stopped)).toThrow();
  const malformed = "agent-bridge-desk-acp@unexpected.service";
  expect(() => assertStoppedSocketFixtureRecord(malformed, new Set([malformed]), stopped)).toThrow();
  for (const changed of [
    { activeState: "active", subState: "running" }, { subState: "running" },
    { mainPid: "123" }, { controlPid: "456" },
    { controlGroup: "/system.slice/" + unit }, { cgroupExists: true },
  ]) {
    expect(() => assertStoppedSocketFixtureRecord(unit, observed, { ...stopped, ...changed })).toThrow();
  }
});

// Real socket transport and the existing containment owner. The isolated
// fixture uses the raw ACP entry from a workspace cwd; installed release and
// launch identity are tested separately. Never run on a self-hosted machine.
it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
  process.env.GITHUB_REPOSITORY === "Farstax/agent-bridge" &&
  process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "contains native Desk socket instances after accepted Run survives proxy death", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-socket-mechanism-"));
    const prefix = "agent-bridge-desk-acp";
    const socketUnit = `${prefix}.socket`;
    const serviceTemplate = `${prefix}@.service`;
    const httpUnit = "agent-bridge-desk.service";
    const runDir = `/run/bridge-socket-fixture-${randomUUID().replaceAll("-", "")}`;
    const socketPath = `${runDir}/acp.sock`;
    const httpRunName = `${runDir.slice("/run/".length)}-owner`;
    const httpRunDir = `/run/${httpRunName}`;
    const httpReady = join(root, "http-ready.json");
    const httpDefaults = join(root, "http-defaults");
    const unitDir = "/run/systemd/system";
    const uid = process.getuid!();
    const gid = process.getgid!();
    const dbPath = join(root, "bridge.sqlite");
    const providerStarted = join(root, "provider-started");
    const providerRelease = join(root, "provider-release");
    const nodeDir = join(root, "node-bin");
    const decoyDir = join(root, "decoy");
    const nodeCalls = join(root, "node-calls");
    const decoyMarker = join(root, "decoy-used");
    const provider = join(root, "provider.mjs");
    const hold = join(root, "hold-activation");
    const clients: RunningOutwardAcp[] = [];
    const rootCommand = (program: string, ...args: string[]) =>
      execFileSync("sudo", ["-n", program, ...args], { encoding: "utf8", timeout: 10_000 });
    const systemctl = (...args: string[]) => rootCommand("/usr/bin/systemctl", ...args);
    const instancePattern = socketFixtureInstancePattern;
    const instances = () => systemctl("list-units", "--all", "--type=service", "--plain", "--no-legend", "--no-pager")
      .split("\n").map(line => line.trim().split(/\s+/)[0])
      .filter(name => name.startsWith(prefix + "@"));
    function show(unit: string, property: string): string {
      return systemctl("show", unit, "--property=" + property, "--value").trim();
    }
    const until = async (message: string, predicate: () => boolean, timeout = 15_000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await delay(50);
      }
      throw new Error(message);
    };

    const observedInstances = new Set<string>();
    const unitPropertyEvidence = (name: string) => {
      // AF_UNIX instance naming varies by systemd version: counter, PID, UID,
      // and newer versions may include peer cookie and pidfd identifiers.
      expect(name).toMatch(instancePattern);
      const evidence = Object.fromEntries(["Transient", "TriggeredBy", "FragmentPath", "DropInPaths", "ControlGroup"]
        .map(property => [property, show(name, property)]));
      expect(evidence).toEqual({
        Transient: "no", TriggeredBy: socketUnit, FragmentPath: join(unitDir, serviceTemplate),
        DropInPaths: "", ControlGroup: "/system.slice/" + name,
      });
      observedInstances.add(name);
      console.log("socket instance proof", name, JSON.stringify(evidence));
      return evidence.ControlGroup;
    };
    const awaitCollection = async (allowed: ReadonlySet<string>) => {
      const inventory = () => {
        const remaining = instances();
        for (const unit of remaining) assertObservedSocketFixtureUnit(unit, allowed);
        return remaining;
      };
      let remaining = inventory();
      const deadline = Date.now() + 2_000;
      while (remaining.length && Date.now() < deadline) {
        await delay(50);
        remaining = inventory();
      }
      return remaining;
    };
    const assertStoppedRecord = (unit: string, allowed: ReadonlySet<string>) =>
      assertStoppedSocketFixtureRecord(unit, allowed, {
        activeState: show(unit, "ActiveState"), subState: show(unit, "SubState"),
        mainPid: show(unit, "MainPID"), controlPid: show(unit, "ControlPID"),
        controlGroup: show(unit, "ControlGroup"),
        cgroupExists: existsSync("/sys/fs/cgroup/system.slice/" + unit),
      });
    // A separate proxy process stands in for Desk. Killing it closes the only
    // client FD; the accepted systemd service has no parent-death dependency.
    const connect = () => {
      const child = spawn(process.execPath, ["-e", `
        const net = require("node:net");
        const socket = net.createConnection(process.argv[1]);
        process.stdin.pipe(socket); socket.pipe(process.stdout);
        socket.on("error", e => { console.error(e.code); process.exit(1); });
        socket.on("close", () => process.exit(0));
      `, socketPath], { stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
      const output = createInterface({ input: child.stdout });
      const client: RunningOutwardAcp = { child, output, lines: output[Symbol.asyncIterator](), stderr: () => stderr };
      clients.push(client);
      return client;
    };
    const connectionProbe = `
      const socket = require("node:net").createConnection(process.argv[1]);
      socket.on("error", e => { console.log(e.code); process.exit(1); });
      socket.on("connect", () => { socket.destroy(); process.exit(0); });
    `;
    function readRun(conversationId: string) {
      const db = openDb(dbPath, { databaseRole: "interactive" });
      try {
        return db.raw.prepare("SELECT run_id, status FROM bridge_runs WHERE chat_id = ?").all(conversationId);
      } finally { db.close(); }
    }
    const readHttpReady = () => {
      try {
        const ready = JSON.parse(readFileSync(httpReady, "utf8")) as { pid: number; port: number };
        return Number.isSafeInteger(ready.pid) && ready.pid > 0 && Number.isSafeInteger(ready.port) &&
          ready.port > 0 && ready.port <= 65535 && String(ready.pid) === show(httpUnit, "MainPID") ? ready : undefined;
      } catch { return undefined; }
    };
    const assertFixtureHttpReady = async (previousPid?: number) => {
      await until("weak Wants did not start the fixture HTTP service", () => {
        const ready = readHttpReady();
        return !!ready && ready.pid !== previousPid && show(httpUnit, "ActiveState") === "active";
      });
      const ready = readHttpReady()!;
      expect(show(httpUnit, "ControlGroup")).toBe(`/system.slice/${httpUnit}`);
      expect(show(httpUnit, "FragmentPath")).toBe(join(unitDir, httpUnit));
      expect(show(httpUnit, "DropInPaths")).toBe("");
      expect(lstatSync(httpRunDir)).toMatchObject({ uid, gid });
      expect(lstatSync(httpRunDir).mode & 0o777).toBe(0o700);
      const status = readFileSync(`/proc/${ready.pid}/status`, "utf8");
      for (const [field, id] of [["Uid", uid], ["Gid", gid]] as const) {
        const identities = status.match(new RegExp("^" + field + ":\\s*(.*)$", "m"))?.[1].trim().split(/\s+/).map(Number);
        expect(identities).toEqual([id, id, id, id]);
      }
      const response = await fetch(`http://127.0.0.1:${ready.port}/fixture/api/auth/session`, { signal: AbortSignal.timeout(2000) });
      expect(response.status).toBe(401); await response.text();
      return ready.pid;
    };
    const enableLinks = [join(unitDir, `${socketUnit}.wants`, httpUnit), join(unitDir, "sockets.target.wants", socketUnit)];
    let fixtureStarted = false;
    const enabledUnits: string[] = [];
    let directoryOwned = false;
    const installedUnits: string[] = [];
    const cleanupErrors: unknown[] = [];
    let primaryFailure: unknown;
    const cleanup = (operation: () => unknown) => {
      try { operation(); } catch (error) { cleanupErrors.push(error); }
    };
    try {
      expect(uid).not.toBe(0);
      expect(uid).not.toBe(65534);
      expect(existsSync(runDir)).toBe(false);
      expect(existsSync(httpRunDir)).toBe(false);
      expect(existsSync(join(unitDir, httpUnit))).toBe(false);
      expect(existsSync("/etc/systemd/system/" + httpUnit)).toBe(false);
      for (const link of enableLinks) {
        expect(() => lstatSync(link)).toThrow();
        expect(() => lstatSync(link.replace(unitDir, "/etc/systemd/system"))).toThrow();
      }
      const loadedServices = systemctl("list-units", "--all", "--type=service", "--plain", "--full", "--no-legend", "--no-pager")
        .split("\n").map(line => line.trim().split(/\s+/)[0]);
      expect(loadedServices).not.toContain(httpUnit);
      expect(existsSync(join(unitDir, socketUnit))).toBe(false);
      expect(existsSync("/etc/systemd/system/" + socketUnit)).toBe(false);
      expect(existsSync("/etc/systemd/system/" + serviceTemplate)).toBe(false);
      expect(existsSync(join(unitDir, serviceTemplate))).toBe(false);
      expect(instances()).toEqual([]);

      openDb(dbPath, { databaseRole: "interactive" }).close();
      const loader = join(process.cwd(), "node_modules/tsx/dist/loader.mjs");
      mkdirSync(nodeDir); mkdirSync(decoyDir);
      writeFileSync(join(nodeDir, "node"), `#!/usr/bin/bash
printf '%s\\n' "$*" >> "${nodeCalls}"
exec "${process.execPath}" "$@"
`, { mode: 0o700 });
      writeFileSync(join(decoyDir, "node"), `#!/usr/bin/bash
touch "${decoyMarker}"
exit 67
`, { mode: 0o700 });
      writeSocketFixtureProvider(provider, loader);
      const env = {
        ...providerEnv(join(root, "provider-sessions.json"), {
          CODEX_ACP_COMMAND: provider, CODEX_ACP_ARGS: "",
          FAKE_ACP_STARTED_FILE: providerStarted, FAKE_ACP_RELEASE_FILE: providerRelease,
        }),
        HOME: authHome, DB_PATH: dbPath, BRIDGE_PROJECT_DIR: root, NODE_ENV: "test", AGENT_BRIDGE_INSTALLATION_ID: "",
        BRIDGE_ROOT_DIR: root, NODE_BIN: join(nodeDir, "node"), PATH: decoyDir + ":/usr/bin:/bin",
      };
      // No inherited runner environment/secrets; every input is synthetic.
      // The schedule capability comes only from the fixed machine unit.
      expect(env).not.toHaveProperty("BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED");
      const envLines = Object.entries(env).map(([name, value]) => `Environment=${JSON.stringify(name + "=" + value)}`).join("\n");
      // All paths and commands fixed by this isolated fixture; no browser or
      // arbitrary request arguments can become systemd unit parameters.
      const pre = join(root, "delay-start.sh");
      writeFileSync(pre, `#!/usr/bin/bash
if [[ -e "${hold}" ]]; then
  touch "${root}/starting-$1"
  while [[ -e "${hold}" ]]; do sleep 0.1; done
fi
`, { mode: 0o700 });
      const socketSource = readFileSync(join(process.cwd(), "systemd", socketUnit), "utf8");
      const serviceSource = readFileSync(join(process.cwd(), "systemd", serviceTemplate), "utf8");
      writeFileSync(join(root, socketUnit), socketSource.replaceAll("BRIDGE_USER", String(uid))
        .replace("/run/agent-bridge-desk-acp/acp.sock", socketPath)
        .replace("MaxConnections=16", "MaxConnections=2")
        .replace("/var/lib/agent-bridge-rollouts/.rollout-in-progress", join(root, "sentinel"))
        .replace("/etc/agent-bridge/rollout-transaction", join(root, "managed-receipt")));
      writeFileSync(join(root, serviceTemplate), serviceSource.replaceAll("BRIDGE_USER", String(uid))
        .replace("WorkingDirectory=/opt/agent-bridge/releases/current", "WorkingDirectory=" + root)
        .replace(/^Environment(?:File)?=(?!BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED=1$).*\n/gm, "")
        .replace(/^ExecStart=.*$/m, line => `ExecStartPre=/usr/bin/bash "${pre}" %i
${line.replace("./dist/acpServer/stdio.js", `--import "${loader}" "${join(process.cwd(), "src/acpServer/stdio.ts")}"`)}
${envLines}
TimeoutStopSec=3`));
      // Real rendered HTTP unit/dependency only. A synthetic inert HTTP
      // entry exercises the manager's lifecycle, not production auth or
      // immutable installed release checks (which must reject this fixture).
      const httpSource = readFileSync(join(process.cwd(), "systemd", httpUnit), "utf8");
      writeFileSync(join(root, httpUnit), httpSource.replaceAll("BRIDGE_USER", String(uid))
        .replace("/run/agent-bridge-desk-acp/acp.sock", socketPath)
        .replace("WorkingDirectory=/opt/agent-bridge/releases/current", "WorkingDirectory=" + root)
        .replace("EnvironmentFile=/etc/default/agent-bridge-desk", "EnvironmentFile=" + httpDefaults)
        .replace("RuntimeDirectory=agent-bridge-desk-owner", "RuntimeDirectory=" + httpRunName));
      mkdirSync(join(root, "dist/desk"), { recursive: true });
      writeFileSync(join(root, "dist/desk/localAuthCli.js"), `
const http = require("node:http");
const fs = require("node:fs");
if (process.argv[2] !== "serve" || process.env.BRIDGE_DESK_BASE_PATH !== "/fixture") process.exit(2);
const listener = http.createServer((req, res) => {res.writeHead(401); res.end();});
listener.listen(0, "127.0.0.1", () => fs.writeFileSync(${JSON.stringify(httpReady)}, JSON.stringify({pid: process.pid, port: listener.address().port})));
`);
      writeFileSync(httpDefaults, ["BRIDGE_DESK_ENABLED=1", "BRIDGE_DESK_INSTALLATION_ID=fixture", "BRIDGE_DESK_BASE_PATH=/fixture",
        "BRIDGE_DESK_PORT=0", `BRIDGE_DESK_SOCKET=${httpRunDir}/owner.sock`, `BRIDGE_ROOT_DIR=${root}`, `NODE_BIN=${join(nodeDir, "node")}`].join("\n") + "\n", { mode: 0o600 });
      directoryOwned = true; // manager creates only the unique fresh fixture parent
      for (const unit of [socketUnit, serviceTemplate, httpUnit]) {
        rootCommand("/usr/bin/install", "-o", "root", "-g", "root", "-m", "0644", join(root, unit), join(unitDir, unit));
        installedUnits.push(unit);
      }
      systemctl("daemon-reload");
      fixtureStarted = true;
      // Same weak wants and enable order as the fixed owner, with runtime-
      // only links in this disposable real systemd fixture.
      for (const unit of [httpUnit, socketUnit]) {
        enabledUnits.push(unit);
        systemctl("enable", "--runtime", unit);
      }
      for (const link of enableLinks) expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(show(socketUnit, "Wants").split(/\s+/)).toContain(httpUnit);
      expect(show(httpUnit, "After").split(/\s+/)).toContain(socketUnit);
      for (const property of ["Requires", "PartOf"]) expect(show(httpUnit, property).split(/\s+/)).not.toContain(socketUnit);
      systemctl("start", socketUnit);
      const initialHttpPid = await assertFixtureHttpReady();
      expect(show(socketUnit, "SubState")).toBe("listening");
      expect(show(socketUnit, "MaxConnections")).toBe("2");
      expect(lstatSync(runDir)).toMatchObject({ uid: 0, gid: 0 });
      expect(lstatSync(runDir).mode & 0o777).toBe(0o755);
      expect(lstatSync(socketPath).isSocket()).toBe(true);
      expect(lstatSync(socketPath)).toMatchObject({ uid, gid });
      expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
      const denied = spawnSync("sudo", ["-n", "-u", "#65534", "--", "/usr/bin/python3", "-c",
        "import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])", socketPath],
        { encoding: "utf8", timeout: 4_000 });
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain("PermissionError");
      expect(instances()).toEqual([]);

      const prompt = connect();
      const initialized = await boundedSocketFixtureOperation(initialize(prompt, 1), "first initialize");
      expect(initialized.result?.protocolVersion).toBe(acp.PROTOCOL_VERSION);
      expect((initialized.result?.agentCapabilities?._meta as
        Record<string, Record<string, unknown>> | undefined)?.["agent-bridge"]).toMatchObject({
        deferredCapacity: 1, ordinaryContinuations: 1, schedules: 1,
      });
      const sessionId = (await boundedSocketFixtureOperation(newSession(prompt, 2, root), "session/new")).result!.sessionId!;
      const conversationId = conversationIdForSession(dbPath, sessionId);
      const [promptUnit] = instances();
      expect(instances()).toHaveLength(1);
      const promptGroup = unitPropertyEvidence(promptUnit);
      const processStatus = readFileSync(`/proc/${show(promptUnit, "MainPID")}/status`, "utf8");
      for (const [field, id] of [["Uid", uid], ["Gid", gid]] as const) {
        const identities = processStatus.match(new RegExp("^" + field + ":\\s*(.*)$", "m"))?.[1].trim().split(/\s+/).map(Number);
        expect(identities).toEqual([id, id, id, id]);
      }
      const requestId = "fixture-socket-exact-once";
      writePromptSession(prompt, 3, sessionId, "WAIT_FOR_RELEASE", { "agent-bridge/request-id": requestId });
      await waitForRunningRun(dbPath, conversationId, 10_000);
      await until("fake provider did not start", () => existsSync(providerStarted));
      expect(readFileSync(nodeCalls, "utf8").trim().split("\n").some(line => line.endsWith(" " + provider))).toBe(true);
      expect(existsSync(decoyMarker)).toBe(false);
      const initial = readRun(conversationId) as Array<{ run_id: string; status: string }>;
      expect(initial).toEqual([{ run_id: expect.any(String), status: "running" }]);
      const mainPid = show(promptUnit, "MainPID");
      systemctl("restart", httpUnit);
      const restartedHttpPid = await assertFixtureHttpReady(initialHttpPid);
      expect(show(socketUnit, "SubState")).toBe("listening");
      expect(show(promptUnit, "MainPID")).toBe(mainPid);
      expect(readRun(conversationId)).toEqual(initial);
      const terminated = once(prompt.child, "exit");
      prompt.child.kill("SIGKILL");
      await terminated;
      expect(prompt.child.signalCode).toBe("SIGKILL");
      await delay(200);
      expect(show(promptUnit, "MainPID")).toBe(mainPid);
      expect(readRun(conversationId)).toEqual(initial);
      writeFileSync(providerRelease, "continue");
      await until("same accepted Run did not finish after killed proxy",
        () => (readRun(conversationId) as Array<{ status: string }>).some(row => row.status === "done"));
      expect(readRun(conversationId)).toEqual([{ run_id: initial[0].run_id, status: "done" }]);
      await until("accepted service was not collected", () => !instances().includes(promptUnit));
      expect(existsSync("/sys/fs/cgroup" + promptGroup)).toBe(false);
      const persisted = openDb(dbPath, { databaseRole: "interactive" });
      try {
        for (const role of ["user", "assistant"]) {
          expect(persisted.raw.prepare("SELECT COUNT(*) AS count FROM conversation_turns WHERE chat_key = ? AND surface_identity = 'acp:outward' AND role = ?")
            .get(conversationId, role)).toEqual({ count: 1 });
        }
        expect(persisted.raw.prepare("SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'outward-user-turn-operation:v1:%' AND value = ?")
          .get(requestId)).toEqual({ count: 1 });
      } finally { persisted.close(); }

      const idle = connect();
      expect((await boundedSocketFixtureOperation(initialize(idle, 4), "reconnected initialize")).result?.protocolVersion).toBe(acp.PROTOCOL_VERSION);
      const loaded = await boundedSocketFixtureOperation(loadSession(idle, 5, sessionId, root), "recovered session/load");
      expect(loaded.response).toMatchObject({ jsonrpc: "2.0", id: 5, result: {} });
      expect(JSON.stringify(loaded.notifications)).toContain("WAIT_FOR_RELEASE");
      expect(JSON.stringify(loaded.notifications)).toContain("continue");
      expect(readRun(conversationId)).toEqual([{ run_id: initial[0].run_id, status: "done" }]);
      const [idleUnit] = instances();
      expect(instances()).toHaveLength(1);
      const idleGroup = unitPropertyEvidence(idleUnit);

      // Create an activating service that has registered but has not started
      // its ACP process yet. A listener stop must not miss that exact writer.
      writeFileSync(hold, "");
      connect();
      await until("delayed activation did not enter ExecStartPre", () =>
        readdirSync(root).some(name => name.startsWith("starting-")));
      expect(instances()).toHaveLength(2);
      const delayedUnit = instances().find(name => name !== idleUnit)!;
      const delayedGroup = unitPropertyEvidence(delayedUnit);
      expect(show(delayedUnit, "ActiveState")).toBe("activating");
      expect(show(delayedUnit, "MainPID")).toBe("0");
      const excess = connect();
      await waitForExit(excess, 5_000);
      expect(instances().sort()).toEqual([idleUnit, delayedUnit].sort());
      expect(show(socketUnit, "NConnections")).toBe("2");

      // Run the real rollout containment owner. The fake profile is already
      // verified here; the real identity, stop ordering and cgroup proofs are
      // not mocked. Before its inventory read, prove new connect is refused.
      const manager = join(root, "systemctl-fixture");
      writeFileSync(manager, `#!/usr/bin/bash
set -Eeuo pipefail
if [[ "$1" == stop && "$2" == "${socketUnit}" ]]; then
  sudo -n /usr/bin/systemctl is-active --quiet "${httpUnit}"
  sudo -n /usr/bin/systemctl "$@"
  # Weak Wants must not propagate the listener stop to HTTP; the actual
  # rollout owner closes HTTP explicitly before its instance inventory.
  sudo -n /usr/bin/systemctl is-active --quiet "${httpUnit}"
  [[ ! -e "${socketPath}" ]]
  if "${process.execPath}" -e '${connectionProbe}' "${socketPath}" > "${root}/closed-proof"; then exit 1; fi
  grep -Fx ENOENT "${root}/closed-proof" > /dev/null
  exit 0
fi
exec sudo -n /usr/bin/systemctl "$@"
`, { mode: 0o700 });
      const result = spawnSync("bash", ["-c", `
set -Eeuo pipefail
source "$1"
artifact_dir="$2"; cgroup_root=/sys/fs/cgroup; systemctl_cmd="$3"; systemd_unit_dir="$4"
units=(); declare -A selected_units=(); remote_mcp_installed=0; desk_socket_installed=1; desk_socket_enabled=1; desk_http_installed=1
contain_sqlite_writers() { touch "$artifact_dir/holder-proof"; }
stop_and_verify_all_services
`, "--", join(process.cwd(), "scripts/rollout-agent-bridge.sh"), root, manager, unitDir],
      { encoding: "utf8", timeout: 20_000 });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(join(root, "closed-proof"), "utf8").trim()).toBe("ENOENT");
      expect(show(socketUnit, "ActiveState")).toBe("inactive");
      const evidence = JSON.parse(readFileSync(join(root, "containment-evidence.json"), "utf8"));
      expect(evidence.units.map((row: { unit: string }) => row.unit).sort()).toEqual([idleUnit, delayedUnit, httpUnit].sort());
      expect(show(httpUnit, "ActiveState")).toBe("inactive");
      expect(show(httpUnit, "MainPID")).toBe("0");
      expect(existsSync(httpRunDir)).toBe(false);
      expect(existsSync("/sys/fs/cgroup/system.slice/" + httpUnit)).toBe(false);
      expect(evidence.units.every((row: { remainingCgroupPids: number[] }) => row.remainingCgroupPids.length === 0)).toBe(true);
      // The fixture hook proves the containment owner reached its holder
      // check; actual SQLite holder inspection is covered separately.
      expect(existsSync(join(root, "holder-proof"))).toBe(true);
      const expectedStopped = new Set([idleUnit, delayedUnit]);
      for (const unit of await awaitCollection(expectedStopped)) {
        assertStoppedRecord(unit, expectedStopped);
      }
      expect(existsSync("/sys/fs/cgroup" + idleGroup)).toBe(false);
      expect(existsSync("/sys/fs/cgroup" + delayedGroup)).toBe(false);
      expect(readRun(conversationId)).toEqual([{ run_id: initial[0].run_id, status: "done" }]);

      // No migration or accepted DB restoration is performed by this
      // fixture. The owner calls this exact helper after its separately
      // tested acceptance/fence/sentinel gates. Prove the real manager
      // reopens HTTP through the weak link without launching a new ACP Run.
      const reopen = spawnSync("bash", ["-c", `
set -Eeuo pipefail
source "$1"
systemctl_cmd="$2"; desk_socket_stopped=1; desk_socket_enabled=1; desk_http_installed=1
reopen_standalone_desk_listener
`, "--", join(process.cwd(), "scripts/rollout-agent-bridge.sh"), manager], { encoding: "utf8", timeout: 20_000 });
      expect(reopen.status, reopen.stdout + reopen.stderr).toBe(0);
      await assertFixtureHttpReady(restartedHttpPid);
      expect(show(socketUnit, "SubState")).toBe("listening");
      expect(lstatSync(socketPath).isSocket()).toBe(true);
      expect(readRun(conversationId)).toEqual([{ run_id: initial[0].run_id, status: "done" }]);

    } catch (error) {
      primaryFailure = error;
      // Only fixture systemd state; no inherited environment, live logs, or
      // other unit data. Preserve primary failure even if diagnostics fail.
      if (fixtureStarted) {
        try {
          const units = instances().filter(name => instancePattern.test(name));
          console.error("fixture failure state", show(socketUnit, "ActiveState"), units
            .map(unit => ({ unit, state: show(unit, "ActiveState"), result: show(unit, "Result") })));
          const calls = existsSync(nodeCalls) ? readFileSync(nodeCalls, "utf8").trim().split("\n").slice(-20) : [];
          // Only counts/statuses and categorical error evidence from fixture
          // units. Never emit raw environment, journal lines, argv, prompts,
          // record IDs or other unit data.
          const db = new Database(dbPath, { readonly: true, fileMustExist: true });
          const runStates = db.prepare("SELECT status,COUNT(*) AS count FROM bridge_runs GROUP BY status").all();
          db.close();
          console.error("fixture provider evidence", {
            configuredNodeCalls: calls.length,
            providerNodeCalls: calls.filter(line => line.endsWith(" " + provider)).length,
            decoyUsed: existsSync(decoyMarker), providerStarted: existsSync(providerStarted), runStates,
          });
          for (const unit of units) {
            const journal = rootCommand("/usr/bin/journalctl", "--unit", unit, "--lines=20", "--no-pager", "--output=cat");
            const categories = journal.match(/\b(?:ERR_[A-Z_]+|ENOENT|EPERM|EACCES|SyntaxError|ReferenceError|TypeError|Parse error|connection closed|closed before responding|Permission denied|invalid option)\b/gi) ?? [];
            console.error("fixture journal categories", unit, [...new Set(categories)].slice(0, 12));
          }
        } catch { /* primary failure is authoritative */ }
      }
      throw error;
    } finally {
      if (fixtureStarted) {
        cleanup(() => systemctl("stop", socketUnit));
        cleanup(() => systemctl("stop", httpUnit));
        cleanup(() => { const remaining = instances(); if (remaining.length) systemctl("stop", ...remaining); });
      }
      for (const client of clients) {
        try { await stopProcess(client); } catch (error) { cleanupErrors.push(error); }
      }
      if (fixtureStarted) {
        try {
          // Client FDs are closed and the exact units stopped. Remove only
          // retained failed fixture records, after independently verifying
          // their terminal state; never reset an unknown or live unit.
          for (const unit of await awaitCollection(observedInstances)) {
            if (assertStoppedRecord(unit, observedInstances) === "failed") systemctl("reset-failed", unit);
          }
          expect(await awaitCollection(observedInstances), "fixture socket instances were not collected").toEqual([]);
        } catch (error) { cleanupErrors.push(error); }
      }
      for (const unit of enabledUnits.reverse()) cleanup(() => systemctl("disable", "--runtime", unit));
      if (enabledUnits.length) for (const link of enableLinks) cleanup(() => expect(() => lstatSync(link)).toThrow());
      if (installedUnits.length) {
        cleanup(() => rootCommand("/usr/bin/rm", "-f", ...installedUnits.map(unit => join(unitDir, unit))));
        cleanup(() => systemctl("daemon-reload"));
        cleanup(() => expect(instances()).toEqual([]));
      }
      if (directoryOwned && existsSync(runDir)) cleanup(() => rootCommand("/usr/bin/rmdir", runDir));
      if (directoryOwned) cleanup(() => expect(existsSync(httpRunDir)).toBe(false));
      rmSync(root, { recursive: true, force: true });
      if (cleanupErrors.length && primaryFailure) console.error("fixture cleanup also failed", cleanupErrors);
      else expect(cleanupErrors, "fixture cleanup failed").toEqual([]);
    }
  }, 150_000,
);
