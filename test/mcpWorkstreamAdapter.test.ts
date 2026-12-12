import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb } from "../src/db.js";
import { createWorkstreamMcpServer, type AcpPeer } from "../src/mcp/workstreamMcp.js";
import { StdioRpc, waitFor } from "./support/stdioRpc.js";

// #1362: a standard MCP client drives the real outward ACP boundary (a real stdio
// ACP process with a controllable fake provider sharing one Bridge database).

let root: string;
let control: string;
let dbPath: string;
const cleanup: Array<() => Promise<void>> = [];

const executions = (): Array<{ prompt: string }> =>
  existsSync(join(control, "executions.log"))
    ? readFileSync(join(control, "executions.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
const release = (name: string) => writeFileSync(join(control, `release-${name}`), "");

function peerFor(rpc: StdioRpc): AcpPeer {
  return {
    async request(method, params) {
      const response = await rpc.request(method, params);
      if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
      return response.result;
    },
    onUpdate(listener) { rpc.updateListeners.add(listener); return () => rpc.updateListeners.delete(listener); },
  };
}

async function send(a: Awaited<ReturnType<typeof connect>>, message: string, requestId: string) {
  const id = (await a.call("create_workstream", {})).body.workstreamId as string;
  return a.call("send_message", { workstreamId: id, message, requestId });
}

async function connect(extra: { cwd?: string; admissionTimeoutMs?: number } = {}) {
  const rpc = new StdioRpc(dbPath, root, control, { BRIDGE_TEST_FINISH_ACCEPTED: "1" });
  await rpc.initialize();
  const server = createWorkstreamMcpServer(peerFor(rpc), { cwd: extra.cwd ?? root, admissionTimeoutMs: extra.admissionTimeoutMs });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  cleanup.push(async () => { await client.close(); await rpc.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, body: result.structuredContent as any, raw: result };
  };
  return { rpc, client, call };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-adapter-")));
  control = join(root, ".control");
  dbPath = join(root, "bridge.sqlite");
  openDb(dbPath, { databaseRole: "interactive" }).close();
  mkdirSync(control, { recursive: true });
});
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
  rmSync(root, { recursive: true, force: true });
});

describe("MCP adapter over the real outward ACP boundary", () => {
  it("lists exactly the five tools and accepts work durably before the provider finishes", async () => {
    const a = await connect();
    expect((await a.client.listTools()).tools.map((t) => t.name).sort())
      .toEqual(["create_workstream", "get_workstream", "list_workstreams", "send_message", "stop_workstream"]);

    const sent = await send(a, "hold:one", "req-1");
    expect(sent.isError).toBe(false);
    expect(sent.body).toMatchObject({ outcome: "accepted", state: "running", runId: expect.any(String) });
    const id = sent.body.workstreamId as string;
    await waitFor(() => executions().length === 1);

    const running = await a.call("get_workstream", { workstreamId: id });
    expect(running.body.status.state).toBe("running");
    expect(running.body.messages.map((m: any) => m.role)).toContain("user");

    // A retried request never executes twice.
    const retry = await a.call("send_message", { workstreamId: id, message: "hold:one", requestId: "req-1" });
    expect(retry.body.outcome).toBe("accepted");
    expect(executions()).toHaveLength(1);

    release("one");
    await waitFor(async () => (await a.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    const done = await a.call("get_workstream", { workstreamId: id });
    expect(done.body.messages.some((m: any) => m.role === "assistant" && m.text.includes("done:hold:one"))).toBe(true);
    expect((await a.call("list_workstreams", {})).body.workstreams).toEqual([
      expect.objectContaining({ workstreamId: id, state: "idle", archived: false }),
    ]);
  }, 60000);

  it("keeps accepted work and its result after the MCP/ACP connection closes", async () => {
    const a = await connect();
    const sent = await send(a, "hold:disc", "req-disc");
    const id = sent.body.workstreamId as string;
    await waitFor(() => executions().length === 1);
    // Closing stdin is a disconnect, not Stop: the process finishes the accepted Run.
    const closing = a.rpc.close();
    release("disc");
    await closing;
    const b = await connect();
    await waitFor(async () => (await b.call("get_workstream", { workstreamId: id })).body.messages.some((m: any) => m.text?.includes("done:hold:disc")));
    expect(executions()).toHaveLength(1);
  }, 60000);

  it("queues a second message behind running work and Stop discards it and reports confirmation", async () => {
    const a = await connect();
    const first = await send(a, "hold:stop", "req-a");
    const id = first.body.workstreamId as string;
    await waitFor(() => executions().length === 1);
    const second = await a.call("send_message", { workstreamId: id, message: "later", requestId: "req-b" });
    expect(second.body).toMatchObject({ outcome: "accepted", state: "queued" });
    const stopped = await a.call("stop_workstream", { workstreamId: id });
    expect(stopped.body.stop).toMatch(/^(confirmed|pending)$/);
    await waitFor(async () => (await a.call("get_workstream", { workstreamId: id })).body.status.state !== "running");
    expect(executions().map((e) => e.prompt)).toEqual(["hold:stop"]);
    const replay = await a.call("send_message", { workstreamId: id, message: "later", requestId: "req-b" });
    expect(replay.body.state).toBe("settled");
    expect(executions()).toHaveLength(1);
  }, 60000);

  it("fails closed for unknown or foreign Workstreams, archived targets and malformed arguments", async () => {
    const a = await connect();
    for (const [name, args] of [
      ["get_workstream", { workstreamId: "00000000-0000-0000-0000-000000000000" }],
      ["stop_workstream", { workstreamId: "nope" }],
      ["send_message", { workstreamId: "nope", message: "x", requestId: "r1" }],
    ] as const) {
      const result = await a.call(name, args);
      expect(result.isError).toBe(true);
      expect(result.body.outcome).toBe("rejected");
    }
    const created = await send(a, "first", "r2");
    const id = created.body.workstreamId as string;
    await waitFor(async () => (await a.call("get_workstream", { workstreamId: id })).body.status.state === "idle");

    const foreign = await connect({ cwd: join(root, "other") });
    expect((await foreign.call("get_workstream", { workstreamId: id })).isError).toBe(true);
    expect((await foreign.call("list_workstreams", {})).isError).toBe(true);

    await a.rpc.request("_agent-bridge/workstreams/update", { sessionId: id, cwd: root, archived: true });
    const archived = await a.call("send_message", { workstreamId: id, message: "x", requestId: "r3" });
    expect(archived.body).toMatchObject({ outcome: "rejected" });

    const bad = [
      { message: "x", requestId: "r4" },
      { create: true, workstreamId: id, message: "x", requestId: "r4" },
      { workstreamId: id, message: "x", requestId: "bad id!" },
      { workstreamId: id, message: "", requestId: "r4" },
      { workstreamId: id, message: "x", requestId: "r4", cwd: "/etc" },
    ];
    for (const args of bad) {
      const result = await a.client.callTool({ name: "send_message", arguments: args }).catch((error) => ({ isError: true, error }));
      expect(result.isError).toBe(true);
    }
    expect(executions().map((e) => e.prompt)).toEqual(["first"]);
  }, 60000);

  it("never executes twice when the response to the original request is lost and the caller retries it verbatim", async () => {
    const a = await connect();
    const created = await a.call("create_workstream", {});
    const id = created.body.workstreamId as string;
    const original = { workstreamId: id, message: "hold:lost", requestId: "req-lost" };
    const first = await a.call("send_message", original);
    // The caller never saw that response; it repeats the identical call, from a second connection too.
    expect((await a.call("send_message", original)).body).toMatchObject({ outcome: "accepted", runId: first.body.runId });
    const b = await connect();
    expect((await b.call("send_message", original)).body).toMatchObject({ outcome: "accepted" });
    release("lost");
    await waitFor(async () => (await b.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    expect((await b.call("send_message", original)).body).toMatchObject({ outcome: "accepted" });   // after completion too
    expect(executions().map((e) => e.prompt)).toEqual(["hold:lost"]);
    // Creation alone runs nothing, so a repeated creation can only leave an empty Workstream.
    await a.call("create_workstream", {});
    expect(executions()).toHaveLength(1);
  }, 60000);

  it("reports uncertain when admission is unconfirmed and a retry by workstreamId never runs the message twice", async () => {
    const a = await connect({ admissionTimeoutMs: 1 });
    const first = await send(a, "hold:late", "req-late");
    expect(first.body).toMatchObject({ outcome: "uncertain", requestId: "req-late", workstreamId: expect.any(String) });
    const id = first.body.workstreamId as string;
    await waitFor(() => executions().length === 1);
    const b = await connect();
    const retry = await b.call("send_message", { workstreamId: id, message: "hold:late", requestId: "req-late" });
    expect(retry.body).toMatchObject({ outcome: "accepted", workstreamId: id });
    release("late");
    await waitFor(async () => (await b.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    expect(executions()).toHaveLength(1);
    const long = await b.call("get_workstream", { workstreamId: id, maxChars: 100 });
    expect(long.body.messages.every((m: any) => m.text.length <= 100)).toBe(true);
  }, 60000);

  it("reports uncertain when the transport fails after the target is verified", async () => {
    const failing: AcpPeer = { request: async (m) => { if (m.endsWith("status")) return { workstream: { archived: false } }; throw new Error("socket closed"); }, onUpdate: () => () => undefined };
    const server = createWorkstreamMcpServer(failing, { cwd: root });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(s), client.connect(c)]);
    cleanup.push(() => client.close());
    const result = await client.callTool({ name: "send_message", arguments: { workstreamId: "w", message: "x", requestId: "r" } });
    expect(result.structuredContent).toMatchObject({ outcome: "uncertain", workstreamId: "w", requestId: "r" });
  });

  it("offers only the allowlisted tools and refuses crafted calls for the rest", async () => {
    const calls: string[] = [];
    const peer: AcpPeer = { request: async (method) => { calls.push(method); return { workstreams: [], workstream: { archived: false }, status: {} }; }, onUpdate: () => () => undefined };
    const server = createWorkstreamMcpServer(peer, { cwd: root, tools: ["list_workstreams", "get_workstream"] });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(s), client.connect(c)]);
    cleanup.push(() => client.close());
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["get_workstream", "list_workstreams"]);
    for (const [name, args] of [["create_workstream", {}], ["send_message", { workstreamId: "w", message: "x", requestId: "r" }], ["stop_workstream", { workstreamId: "w" }]] as const) {
      const result = await client.callTool({ name, arguments: args }).catch((error) => ({ isError: true, error }));
      expect(result.isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });
});
