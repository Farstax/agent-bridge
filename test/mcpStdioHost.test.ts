import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { WorkstreamChangeLog } from "../src/repositories/workstreamChangeLog.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// #1362: the standalone host serves the four tools to a standard MCP stdio client
// over the real production outward ACP entrypoint.
let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("serves the Workstream tools to a standard MCP client over stdio", async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-stdio-")));
  openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" }).close();
  const client = new Client({ name: "test-client", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "src/mcp/stdio.ts"], cwd: process.cwd(), stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NODE_ENV: "test", BRIDGE_PROJECT_DIR: root, DB_PATH: join(root, "bridge.sqlite"), BRIDGE_ACP_WORKSPACE_ROOT: root },
  }));
  try {
    expect((await client.listTools()).tools.map((tool) => tool.name).sort())
      .toEqual(["create_workstream", "get_workstream", "list_artifacts", "list_events", "list_workstreams", "read_artifact", "rotate_workstream", "send_message", "stop_workstream"]);
    expect((await client.callTool({ name: "list_workstreams", arguments: {} })).structuredContent).toEqual({ workstreams: [], truncated: false });
    const listed = (await client.listTools()).tools.find(tool => tool.name === "list_events");
    expect(listed?.outputSchema?.properties).toHaveProperty("events");
    const poll = async (args: Record<string, unknown>) => client.callTool({ name: "list_events", arguments: args });
    const first = (await poll({ cursor: null })).structuredContent as { cursor: string; events: unknown[] };
    expect(first).toMatchObject({ events: [], cursor: expect.any(String), truncated: false });
    const workstreamId = "local";
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    try {
      const sessions = new OutwardAcpSessionRepository(db.raw);
      sessions.create({ sessionId: workstreamId, conversationId: workstreamId, cwd: root });
      sessions.create({ sessionId: "foreign", conversationId: "foreign", cwd: foreign });
      const log = new WorkstreamChangeLog(db.raw);
      log.append(root, { name: "workstream.run.completed", data: {
        workstreamId: workstreamId, runId: "run-1", state: "idle", historyRevision: "1", outcome: "unconfirmed",
      } });
      log.append(foreign, { name: "workstream.state.changed", data: {
        workstreamId: "foreign", state: "running", historyRevision: "1", from: "idle", to: "running", queued: 0,
      } });
    } finally { db.close(); }
    const page = (await poll({ cursor: first.cursor })).structuredContent;
    expect(page).toMatchObject({ events: [expect.objectContaining({ name: "workstream.run.completed",
      eventId: expect.any(String), data: { workstreamId, outcome: "unconfirmed", runId: "run-1", state: "idle", historyRevision: "1" } })], hasMore: false });
    expect((await poll({ cursor: first.cursor })).structuredContent).toEqual(page);
    const denied = await poll({ cursor: first.cursor, workstreamId: "foreign" });
    expect(denied.isError).toBe(true);
    expect(denied.content).toEqual((await poll({ cursor: first.cursor, workstreamId: "missing" })).content);
    const missing = await client.callTool({ name: "get_workstream", arguments: { workstreamId: "unknown" } });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({ outcome: "rejected" });
  } finally { await client.close(); }
}, 60000);

it("ends the real stdio host cleanly on EOF with an active subscription", async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-stdio-eof-")));
  const dbPath = join(root, "bridge.sqlite");
  openDb(dbPath, { databaseRole: "interactive" }).close();
  const child = spawn(process.execPath, ["--import", "tsx", "src/mcp/stdio.ts"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NODE_ENV: "test",
      BRIDGE_PROJECT_DIR: root, DB_PATH: dbPath, BRIDGE_ACP_WORKSPACE_ROOT: root },
  });
  const exited = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method: string, params: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const response = JSON.parse((await lines.next()).value ?? "{}");
    expect(response).toMatchObject({ id, result: expect.any(Object) });
    return response.result;
  }
  try {
    await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "eof-test", version: "1" } });
    const result = await request("tools/call", { name: "create_workstream", arguments: {} });
    await request("resources/subscribe", { uri: `workstream:///${result.structuredContent.workstreamId}` });
    child.stdin.end();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise(resolve => { timeout = setTimeout(() => resolve(["EOF did not close the host"]), 5000); });
      expect(await Promise.race([exited, deadline])).toEqual([0, null]);
    } finally { clearTimeout(timeout); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}, 20_000);
