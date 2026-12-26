import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb } from "../src/db.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { prepareOutputDir, cleanOutputDir } from "../src/fileOutput.js";
import { retainDeskArtifacts, deskArtifactDirectory, stagedDeskRunArtifacts } from "../src/acpServer/artifacts.js";
import { OUTWARD_ACP_SURFACE } from "../src/acpServer/execution.js";
import { persistProviderSession } from "../src/providers/sessionRuntime.js";
import { requestRunContinuation } from "../src/runContinuation.js";
import { createWorkstreamMcpServer, createWorkstreamObservation, createWorkstreamPollFloor, READ_WORKSTREAM_TOOLS, type AcpPeer } from "../src/mcp/workstreamMcp.js";
import { StdioRpc, waitFor } from "./support/stdioRpc.js";

// #1362: a standard MCP client drives the real outward ACP boundary (a real stdio
// ACP process with a controllable fake provider sharing one Bridge database).

let root: string;
let control: string;
let dbPath: string;
const cleanup: Array<() => Promise<void>> = [];

const executions = (): Array<{ prompt: string; ordinaryWorkstreamId?: string }> =>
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
  const created = await a.call("create_workstream", {});
  expect(created.isError, JSON.stringify(created.raw) + a.rpc.stderr).toBe(false);
  const id = created.body.workstreamId as string;
  return a.call("send_message", { workstreamId: id, message, requestId });
}

async function connect(extra: { events?: boolean; cwd?: string; admissionTimeoutMs?: number; deferred?: boolean; fallback?: boolean; onObserve?: () => void } = {}) {
  const rpc = new StdioRpc(dbPath, root, control, { BRIDGE_TEST_FINISH_ACCEPTED: "1", ...(extra.deferred ? { BRIDGE_TEST_DEFERRED: "1" } : {}), ...(extra.fallback ? { BRIDGE_TEST_FALLBACK: "1" } : {}) });
  await rpc.initialize();
  const peer = peerFor(rpc), cwd = extra.cwd ?? root;
  const observation = createWorkstreamObservation({
    async request(method, params) {
      const response = await peer.request(method, params);
      extra.onObserve?.();
      return response;
    },
  }, cwd);
  const server = createWorkstreamMcpServer(peer, { cwd, admissionTimeoutMs: extra.admissionTimeoutMs, observation, workstreamEvents: extra.events });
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

it("pace-limits a read-only grant across connections without delaying its issued backlog cursor", async () => {
  const poll = createWorkstreamPollFloor(2);
  const route = vi.fn(async () => ({ events: [], cursor: "next", truncated: false, hasMore: true, nextPollMs: 0 }));
  let authorised = true;
  const assertCurrent = () => { if (!authorised) throw new Error("revoked"); };
  const peer: AcpPeer = { request: async () => { throw new Error("wrong route"); }, onUpdate: () => () => {} };
  const connectRead = async (owner: string) => {
    const server = createWorkstreamMcpServer(peer, { cwd: root, workstreamEvents: true,
      tools: READ_WORKSTREAM_TOOLS, assertCurrent, pollWorkstreamEvents: params => poll(owner, params, route) });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "event-read", version: "1" });
    await Promise.all([server.connect(s), client.connect(c)]);
    cleanup.push(() => client.close());
    return client;
  };
  const a = await connectRead("one");
  const b = await connectRead("one");
  const other = await connectRead("two");
  expect((await b.listTools()).tools.map(t => t.name)).toContain("list_events");
  expect((await b.listTools()).tools.map(t => t.name)).not.toContain("send_message");
  const call = (client: Client, cursor: string | null, extra = {}) => client.callTool({ name: "list_events", arguments: { cursor, ...extra } });
  const body = (result: Awaited<ReturnType<typeof call>>) => result.structuredContent ?? JSON.parse((result.content as Array<{ text: string }>)[0].text);
  expect(body(await call(a, null))).toMatchObject({ cursor: "next", hasMore: true });
  expect(body(await call(b, "next", { name: "workstream.run.failed" }))).toMatchObject({ outcome: "rate_limited", nextPollMs: expect.any(Number) });
  expect(body(await call(b, null))).toMatchObject({ outcome: "rate_limited" });
  expect(body(await call(other, null))).toMatchObject({ cursor: "next" });
  expect(body(await call(b, "next"))).toMatchObject({ cursor: "next" });
  expect(body(await call(a, "next"))).toMatchObject({ outcome: "rate_limited" });
  authorised = false;
  expect((await call(b, null)).isError).toBe(true);
  expect(route).toHaveBeenCalledTimes(3);
});

it("projects numbers-only retained occupancy for the currently bound Workstream session", async () => {
  const a = await connect();
  const create = async () => {
    const result = await a.call("create_workstream", {});
    expect(result.isError, JSON.stringify(result.raw) + a.rpc.stderr).toBe(false);
    return result.body.workstreamId as string;
  };
  const id = await create(), sibling = await create();
  const status = async (sessionId = id) => {
    const response = await a.rpc.request("_agent-bridge/workstreams/status", { sessionId, cwd: root });
    expect(response.error, JSON.stringify(response) + a.rpc.stderr).toBeUndefined();
    return response.result;
  };
  const read = async (workstreamId = id) => {
    const result = await a.call("get_workstream", { workstreamId });
    expect(result.isError, JSON.stringify(result.raw) + a.rpc.stderr).toBe(false);
    return result.body.status.context;
  };
  const conversation = (await status()).workstream.conversationId as string;
  const siblingConversation = (await status(sibling)).workstream.conversationId as string;
  const scope = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: conversation };
  const db = openDb(dbPath, { databaseRole: "interactive" });
  const record = (id: string, sessionId: string, used: number | null, observedAt: number, options: {
    chatKey?: string; surfaceIdentity?: string; provider?: "codex" | "claude"; eventSessionId?: string;
  } = {}) => {
    const provider = options.provider ?? "codex";
    db.insertRun(id, { surfaceIdentity: options.surfaceIdentity ?? scope.surfaceIdentity, chatKey: options.chatKey ?? scope.chatKey }, provider);
    expect(db.updateRunCompleted(id, "", sessionId)).toBe(true);
    db.insertEvent(id, 1, "run.completed", new Date(observedAt).toISOString(), { sessionId: options.eventSessionId ?? sessionId, telemetry: {
      contextEndTokens: used, contextWindowTokens: used === null ? null : 250_000, contextObservedAtMs: used === null ? null : observedAt,
      unrelated: "not an occupancy field",
    } });
  };
  try {
    expect(await read()).toBeNull();
    const now = 1_797_744_000_000;
    record("first", "native-current", 145_000, now);
    record("compacted", "native-current", 60_000, now + 1);
    record("unobserved", "native-current", null, now + 2);
    record("retired", "native-retired", 149_000, now + 3);
    record("other-provider", "native-current", 151_000, now + 4, { provider: "claude" });
    record("other-workstream", "native-current", 152_000, now + 5, { chatKey: siblingConversation });
    record("other-surface", "native-current", 153_000, now + 6, { surfaceIdentity: "telegram" });
    record("wrong-event-binding", "native-current", 154_000, now + 7, { eventSessionId: "native-retired" });
    expect(await read()).toBeNull();
    persistProviderSession(db, scope, "codex", "native-current", "unobserved");
    const expected = { used: 60_000, size: 250_000, observedAt: now + 1 };
    expect(await read()).toEqual(expected);
    expect(await read(sibling)).toBeNull();
    expect((await status()).status.context).toEqual(expected);
    const list = (await a.call("list_workstreams", {})).body.workstreams;
    expect(list.find((row: { workstreamId: string }) => row.workstreamId === id)?.context).toEqual(expected);
    expect(list.find((row: { workstreamId: string }) => row.workstreamId === sibling)?.context).toBeNull();

    const reset = await a.rpc.request("_agent-bridge/commands/run", { sessionId: id, cwd: root, command: "reset", confirm: true });
    expect(reset.error).toBeUndefined();
    expect(await read()).toBeNull();
  } finally { db.close(); }
});

it("keeps only validated occupancy numbers at the MCP adapter boundary", async () => {
  const workstream = { sessionId: "fixture", title: null, archived: false };
  let context: unknown;
  const peer: AcpPeer = {
    async request(method) {
      const status = { state: "idle", queued: 0, context };
      if (method.endsWith("/list")) return { workstreams: [{ ...workstream, status }] };
      if (method.endsWith("/status")) return { workstream, status };
      return { messages: [] };
    },
    onUpdate: () => () => {},
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "occupancy-boundary", version: "1" });
  const server = createWorkstreamMcpServer(peer, { cwd: root });
  await Promise.all([client.connect(clientSide), server.connect(serverSide)]);
  cleanup.push(() => client.close());
  const sample = { used: 0, size: 100_000, observedAt: 1_797_744_000_000 };
  for (const [value, expected] of [[{ ...sample, sessionId: "private", text: "private" }, sample], [{ ...sample, used: "0" }, null], [undefined, null]]) {
    context = value;
    const get = await client.callTool({ name: "get_workstream", arguments: { workstreamId: workstream.sessionId } });
    const list = await client.callTool({ name: "list_workstreams", arguments: {} });
    expect(get.isError).not.toBe(true);
    expect(list.isError).not.toBe(true);
    expect((get.structuredContent as { status: { context: unknown } }).status.context).toEqual(expected);
    expect((list.structuredContent as { workstreams: Array<{ context: unknown }> }).workstreams[0].context).toEqual(expected);
  }
});

it("unsubscribe fences pending registration and does not stop another resource", async () => {
  let releaseRead!: () => void;
  let started = false, startedReads = 0, revision = 0;
  const wait = new Promise<void>(resolve => { releaseRead = resolve; });
  const peer: AcpPeer = {
    async request(_method, params) {
      const ids = params.observeSessionIds as string[];
      startedReads++;
      if (ids.includes("pending")) { started = true; await wait; }
      return { workstreams: ids.map(sessionId => ({ sessionId, artifactRevision: "retained", status: { historyRevision: revision } })) };
    },
    onUpdate: () => () => {},
  };
  const server = createWorkstreamMcpServer(peer, { cwd: root, observation: createWorkstreamObservation(peer, root) });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unsubscribe-test", version: "1" });
  const changes: string[] = [];
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { changes.push(event.params.uri); });
  vi.useFakeTimers();
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const pending = client.subscribeResource({ uri: "workstream:///pending" });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(true);
    await client.unsubscribeResource({ uri: "workstream:///pending" });
    releaseRead();
    await pending;
    await client.subscribeResource({ uri: "workstream:///kept" });
    revision++;
    await vi.advanceTimersByTimeAsync(1000);
    expect(changes).toEqual(["workstream:///kept"]);
    await client.close();
    const afterClose = startedReads;
    await vi.advanceTimersByTimeAsync(3000);
    expect(startedReads).toBe(afterClose);
  } finally { releaseRead(); await client.close(); vi.useRealTimers(); }
});

it("shares the observation batch without waiting for a slow notification receiver", async () => {
  const batches: string[][] = [];
  let revision = 0, slowDelivery = 0;
  let releaseDelivery!: () => void;
  const held = new Promise<void>(resolve => { releaseDelivery = resolve; });
  const peer: AcpPeer = {
    async request(_method, params) {
      const ids = params.observeSessionIds as string[];
      batches.push(ids);
      return { workstreams: ids.map(sessionId => ({ sessionId, artifactRevision: "retained", status: { historyRevision: revision } })) };
    },
    onUpdate: () => () => {},
  };
  const observation = createWorkstreamObservation(peer, root);
  async function subscriber(slow: boolean) {
    const server = createWorkstreamMcpServer(peer, { cwd: root, observation });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const send = serverSide.send.bind(serverSide);
    if (slow) serverSide.send = async message => {
      if ("method" in message && message.method === "notifications/resources/updated") {
        slowDelivery++;
        await held;
        return;
      }
      await send(message);
    };
    const client = new Client({ name: "batch-test", version: "1" });
    const changes: string[] = [];
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { changes.push(event.params.uri); });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    cleanup.push(() => client.close());
    return { client, changes };
  }

  vi.useFakeTimers();
  try {
    const slow = await subscriber(true), fast = await subscriber(false);
    await slow.client.subscribeResource({ uri: "workstream:///first" });
    await slow.client.subscribeResource({ uri: "workstream:///second" });
    await fast.client.subscribeResource({ uri: "workstream:///second" });
    revision++;
    await vi.advanceTimersByTimeAsync(1000);
    expect(batches.at(-1)).toEqual(["first", "second"]);
    expect(slowDelivery).toBe(1);
    expect(fast.changes).toEqual(["workstream:///second"]);
    await slow.client.unsubscribeResource({ uri: "workstream:///second" });
    await fast.client.unsubscribeResource({ uri: "workstream:///second" });
    releaseDelivery();
    await vi.advanceTimersByTimeAsync(0);
    expect(slowDelivery).toBe(1); // not even a previously snapshotted invalidation escapes
    await slow.client.close();
    const afterClose = batches.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(batches).toHaveLength(afterClose);
  } finally { releaseDelivery(); vi.useRealTimers(); }
});

describe("MCP adapter over the real outward ACP boundary", () => {
  it("lists the original and artifact tools and accepts work durably before the provider finishes", async () => {
    const a = await connect();
    expect((await a.client.listTools()).tools.map((t) => t.name).sort())
      .toEqual(["create_workstream", "get_workstream", "list_artifacts", "list_workstreams", "read_artifact", "rotate_workstream", "send_message", "stop_workstream"]);

    const sent = await send(a, "hold:one", "req-1");
    expect(sent.isError).toBe(false);
    expect(sent.body).toMatchObject({ outcome: "accepted", state: "running", runId: expect.any(String) });
    const id = sent.body.workstreamId as string;
    await waitFor(() => executions().length === 1);

    const running = await a.call("get_workstream", { workstreamId: id });
    expect(running.body.status.state).toBe("running");
    expect(running.body.messages.map((m: any) => m.role)).toContain("user");
    expect(running.body.messages.find((m: any) => m.role === "user")).toMatchObject({ id: expect.any(String), operationId: expect.stringContaining("req-1") });
    expect(running.body.status).toMatchObject({ selectedProvider: "codex", providers: expect.arrayContaining([expect.objectContaining({ id: "codex", available: true })]) });
    const display = (await a.rpc.request("_agent-bridge/workstreams/history_page", { sessionId: id, cwd: root })).result;
    expect(display.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "user", text: "hold:one", collaborationOrigin: { kind: "mcp", title: null } })]));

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

  it("replays committed Run and artifact references across MCP connections, never publishing staged content", async () => {
    const a = await connect({ events: true });
    const first = await a.call("list_events", { cursor: null });
    expect(first.isError).toBe(false);
    // The fixture supplies the durable Workstream up front; repository
    // materialization is not a prerequisite for polling or Run settlement.
    const id = "durable-feed-workstream";
    const db = openDb(dbPath, { databaseRole: "interactive" });
    new OutwardAcpSessionRepository(db.raw).create({ sessionId: id, conversationId: id, cwd: root });
    expect((await a.call("send_message", { workstreamId: id, message: "hold:durable-feed", requestId: "durable-feed" })).isError).toBe(false);
    const { result } = await a.rpc.request("_agent-bridge/workstreams/status", { sessionId: id, cwd: root });
    const { runId } = result.status.lastRun;
    const conversationId = result.workstream.conversationId;
    const dir = await prepareOutputDir(conversationId, "codex", runId);
    try {
      writeFileSync(join(dir, "private-no-feed-filename.txt"), "private-no-feed-bytes");
      expect(await retainDeskArtifacts(dir, conversationId, runId, 1, db)).toMatchObject({ retained: 1 });
      const before = await a.call("list_events", { cursor: first.body.cursor });
      expect(before.body.events.map((e: any) => e.name)).toEqual(["workstream.state.changed"]);
      expect(before.body.events[0].data).toMatchObject({ from: "idle", to: "running" });
      await a.client.close();
      release("durable-feed");
      const b = await connect({ events: true });
      const current = await waitFor(async () => {
        const status = (await b.call("get_workstream", { workstreamId: id, requestId: "durable-feed" })).body;
        return status.status?.state === "idle" ? status : undefined;
      });
      const events = (await b.call("list_events", { cursor: before.body.cursor })).body.events;
      expect(events.map((e: any) => e.name)).toEqual(["workstream.run.completed", "workstream.artifact.created", "workstream.state.changed"]);
      expect(events[0].data).toMatchObject({ workstreamId: id, runId, outcome: "unconfirmed", state: current.status.state });
      const artifacts = (await b.call("list_artifacts", { workstreamId: id })).body.artifacts;
      expect(events[1].data).toMatchObject({ workstreamId: id, runId, artifactId: artifacts[0].id, size: 21, mimeType: "text/plain" });
      expect(JSON.stringify(events)).not.toMatch(/private-no-feed|hold:durable-feed/);
      expect(events[2].data).toMatchObject({ from: "running", to: "idle" });
      expect((await b.call("list_events", { cursor: before.body.cursor })).body.events).toEqual(events);

    } finally {
      release("durable-feed");
      db.close();
      await cleanOutputDir(dir);
    }
  }, 60000);

  it("notifies a standard subscriber when a different ACP process settles a Run", async () => {
    const writer = await connect();
    const sent = await send(writer, "hold:observed", "observed");
    expect(sent.body, JSON.stringify(sent.raw) + writer.rpc.stderr).toMatchObject({ outcome: "accepted" });
    const id = sent.body.workstreamId as string;
    const observer = await connect();
    const uri = `workstream:///${id}`;
    const changes: string[] = [];
    observer.client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { changes.push(event.params.uri); });
    await observer.client.subscribeResource({ uri });
    mkdirSync(join(root, "other"));
    const foreign = await connect({ cwd: join(root, "other") });
    await expect(foreign.client.subscribeResource({ uri })).rejects.toThrow(/Unknown Workstream resource/);
    release("observed");
    await waitFor(() => changes.includes(uri));
    const state = await observer.call("get_workstream", { workstreamId: id, requestId: "observed" });
    expect(state.body.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "assistant", text: expect.stringContaining("done:hold:observed") })]));
    await observer.client.close();
    const missed = await writer.call("send_message", { workstreamId: id, message: "while disconnected", requestId: "missed" });
    expect(missed.body.outcome).toBe("accepted");
    const reconnected = await connect();
    await waitFor(async () => (await reconnected.call("get_workstream", { workstreamId: id, requestId: "missed" }))
      .body.messages.some((m: any) => m.text === "done:while disconnected"));
    expect(executions()).toHaveLength(2);
  }, 60000);

  it("creates a titled Workstream using the existing title contract", async () => {
    const a = await connect();
    const created = await a.call("create_workstream", { title: "  Image qualification  " });
    expect(created.isError).not.toBe(true);
    const before = (await a.call("list_workstreams", {})).body.workstreams;
    for (const title of ["", "   ", "x".repeat(201), "bad\nname", 42]) {
      expect((await a.call("create_workstream", { title })).isError).toBe(true);
    }
    expect((await a.call("list_workstreams", {})).body.workstreams).toEqual(before);
    const untitled = await a.call("create_workstream", {});
    expect(untitled.isError).not.toBe(true);
    expect((await a.call("get_workstream", { workstreamId: untitled.body.workstreamId })).body.title).toBeNull();
    const id = created.body.workstreamId;
    expect((await a.call("get_workstream", { workstreamId: id })).body.title).toBe("Image qualification");
    expect((await a.call("list_workstreams", {})).body.workstreams.find((w: any) => w.workstreamId === id).title).toBe("Image qualification");
  }, 60000);

  it("observes fallback success and terminal cancellation without treating the rejected attempt as failure", async () => {
    const a = await connect({ fallback: true });
    const id = (await a.call("create_workstream", {})).body.workstreamId;
    const uri = `workstream:///${id}`;
    let changes = 0;
    a.client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { if (event.params.uri === uri) changes++; });
    await a.client.subscribeResource({ uri });
    const read = (requestId: string) => a.call("get_workstream", { workstreamId: id, requestId });
    try {
      const sent = await a.call("send_message", { workstreamId: id, message: "hold:fallback", requestId: "fallback" });
      expect(sent.body.outcome).toBe("accepted");
      await waitFor(() => executions().length === 1 && changes > 0);
      expect(readFileSync(join(control, "fallback.log"), "utf8")).toContain("codex refused before submission");
      const inProgress = (await read("fallback")).body;
      expect(inProgress, JSON.stringify(inProgress)).toMatchObject({ status: { state: "running" }, requestEvidence: { objectiveDisposition: "unknown" } });
      const before = changes;
      release("fallback");
      await waitFor(() => changes > before);
      const done = (await read("fallback")).body;
      expect(done.status).toMatchObject({ state: "idle", lastRun: { provider: "claude", status: "done" } });
      expect(done.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: "done:hold:fallback" })]));

      await a.call("send_message", { workstreamId: id, message: "fixture terminal failure", requestId: "failed" });
      await waitFor(async () => (await read("failed")).body.status.state === "failed");
      const beforeStop = changes;
      await a.call("send_message", { workstreamId: id, message: "hold:observe-stop", requestId: "observe-stop" });
      await waitFor(() => executions().length > 2);
      expect((await a.call("stop_workstream", { workstreamId: id })).body.stop).toMatch(/confirmed|pending/);
      await waitFor(() => changes > beforeStop);
      await waitFor(async () => (await read("observe-stop")).body.status.state === "cancelled");
      expect((await read("observe-stop")).body.messages).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: "done:hold:observe-stop" })]));

      const beforeUncertain = changes;
      await a.call("send_message", { workstreamId: id, message: "fixture ambiguous provider outcome", requestId: "uncertain-outcome" });
      await waitFor(() => changes > beforeUncertain);
      const uncertain = await waitFor(async () => {
        const current = (await read("uncertain-outcome")).body;
        return current.status.state === "failed" ? current : undefined;
      });
      expect(uncertain.requestEvidence).toMatchObject({ objectiveDisposition: "unknown" });
      expect(uncertain.messages).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: "done:fixture ambiguous provider outcome" })]));
    } finally { release("fallback"); release("observe-stop"); }
  }, 60000);

  it("does not publish staged output or a rolled-back terminal settlement", async () => {
    let samples = 0;
    const a = await connect({ onObserve: () => { samples++; } });
    const sent = await send(a, "hold:rollback", "rollback");
    const id = sent.body.workstreamId;
    const { result } = await a.rpc.request("_agent-bridge/workstreams/status", { sessionId: id, cwd: root });
    const runId = result.status.lastRun.runId;
    const dir = await prepareOutputDir(result.workstream.conversationId, "codex", runId);
    const uri = `workstream:///${id}`;
    const changes: string[] = [];
    a.client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { changes.push(event.params.uri); });
    await a.client.subscribeResource({ uri });
    const db = openDb(dbPath, { databaseRole: "interactive" });
    try {
      db.raw.exec(`CREATE TRIGGER reject_test_settlement BEFORE UPDATE OF status ON bridge_runs
        WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'fixture settlement rollback'); END`);
      writeFileSync(join(dir, "candidate.txt"), "not available until settlement");
      expect(await retainDeskArtifacts(dir, result.workstream.conversationId, runId, 1, db)).toMatchObject({ retained: 1 });
      const [staged] = stagedDeskRunArtifacts(result.workstream.conversationId, runId, db);
      const stagePath = join(deskArtifactDirectory(db, result.workstream.conversationId, runId), ".desk-artifacts.json");
      const pending = JSON.parse(readFileSync(stagePath, "utf8"));
      pending.artifacts[0].availability = "evicted";
      writeFileSync(stagePath, JSON.stringify(pending));
      // Uncompleted tombstone IDs must be no existence oracle across ACP.
      expect((await a.rpc.request("_agent-bridge/artifacts/read", { sessionId: id, cwd: root, artifactId: staged!.id })).result).toEqual({ status: "not_found" });
      const baseline = samples;
      await waitFor(() => samples >= baseline + 2);
      expect(changes).toEqual([]);
      expect((await a.call("list_artifacts", { workstreamId: id })).body.artifacts).toEqual([]);
      release("rollback");
      await waitFor(() => changes.includes(uri));
      const rolledBack = (await a.call("get_workstream", { workstreamId: id, requestId: "rollback" })).body;
      expect(rolledBack).toMatchObject({ status: { state: "failed", lastRun: { status: "failed" } },
        requestEvidence: { objectiveDisposition: "unknown" } });
      expect(rolledBack.messages).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: "done:hold:rollback" })]));
      expect((await a.call("list_artifacts", { workstreamId: id })).body.artifacts).toEqual([]);
      expect(executions()).toHaveLength(1);
    } finally {
      db.raw.exec("DROP TRIGGER IF EXISTS reject_test_settlement");
      db.close();
      release("rollback");
      await cleanOutputDir(dir);
    }
  }, 60000);

  it("lists and reads only completed Workstream artifacts by opaque id through ACP", async () => {
    const a = await connect();
    const sent = await send(a, "artifact fixture", "artifact-request");
    const id = sent.body.workstreamId as string;
    await waitFor(async () => (await a.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    const { result } = await a.rpc.request("_agent-bridge/workstreams/status", { sessionId: id, cwd: root });
    const runId = result.status.lastRun.runId;
    const conversationId = result.workstream.conversationId;
    const dir = await prepareOutputDir(conversationId, "codex", runId);
    const bytes = Buffer.from("exact artifact bytes\n");
    const uri = `workstream:///${id}`;
    const changes: object[] = [];
    const db = openDb(dbPath, { databaseRole: "interactive" });
    const retainedDir = deskArtifactDirectory(db, conversationId, runId);
    a.client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { changes.push(event.params); });
    await a.client.subscribeResource({ uri });
    try {
      writeFileSync(join(dir, "report.txt"), bytes);
      expect(await retainDeskArtifacts(dir, conversationId, runId, 1, db)).toMatchObject({ retained: 1 });
      await waitFor(() => changes.length === 1);
      expect(changes).toEqual([{ uri }]);
      const listed = await a.call("list_artifacts", { workstreamId: id });
      expect(listed.body.artifacts).toEqual([expect.objectContaining({ id: expect.any(String), runId, name: "report.txt", size: bytes.length, mimeType: "text/plain", expiresAt: expect.any(String) })]);
      const artifactId = listed.body.artifacts[0].id;
      expect((await a.call("read_artifact", { workstreamId: id, artifactId })).body).toMatchObject({ status: "found", base64: bytes.toString("base64") });
      const other = (await a.call("create_workstream", {})).body.workstreamId;
      expect((await a.call("read_artifact", { workstreamId: other, artifactId })).isError).toBe(true);
      const foreign = await connect({ cwd: join(root, "other") });
      expect((await foreign.call("list_artifacts", { workstreamId: id })).isError).toBe(true);
      expect((await a.call("read_artifact", { workstreamId: id, artifactId: "../report.txt" })).isError).toBe(true);
      // The original manifest cannot authorize an oversized replacement.
      truncateSync(join(retainedDir, `.artifact-${artifactId}`), 8 * 1024 * 1024 + 1);
      expect((await a.call("read_artifact", { workstreamId: id, artifactId })).isError).toBe(true);
      writeFileSync(join(retainedDir, `.artifact-${artifactId}`), bytes);
      const manifestPath = join(retainedDir, ".desk-artifacts.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.expiresAt = new Date(0).toISOString();
      manifest.artifacts[0].expiresAt = manifest.expiresAt;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect((await a.call("read_artifact", { workstreamId: id, artifactId })).isError).toBe(true);
      await waitFor(() => changes.length === 2);
      expect((await a.call("list_artifacts", { workstreamId: id })).body.artifacts).toEqual([expect.objectContaining({ id: artifactId, availability: "expired" })]);
      expect((await a.call("read_artifact", { workstreamId: id, artifactId })).body.status).toBe("expired");
      expect(executions()).toHaveLength(1);
    } finally { db.close(); await cleanOutputDir(dir); }
  }, 60000);

  it("reads exact request evidence during queueing, after settlement and after an unrelated Run", async () => {
    const a = await connect();
    const first = await send(a, "hold:evidence", "evidence-first");
    const id = first.body.workstreamId;
    const second = await a.call("send_message", { workstreamId: id, message: "second objective", requestId: "evidence-second" });
    expect(second.body.state).toBe("queued");
    try {
      const running = await a.call("get_workstream", { workstreamId: id, requestId: "evidence-first" });
      expect(running.body.requestEvidence).toMatchObject({ requestId: "evidence-first", status: "running", runId: first.body.runId });
      const queued = await a.call("get_workstream", { workstreamId: id, requestId: "evidence-second" });
      expect(queued.body.requestEvidence).toMatchObject({ requestId: "evidence-second", status: "queued", queueId: second.body.queueId });
    } finally { release("evidence"); }
    await waitFor(async () => executions().length === 2 && (await a.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    const settled = await a.call("get_workstream", { workstreamId: id, requestId: "evidence-first" });
    expect(settled.body.requestEvidence).toMatchObject({ requestId: "evidence-first", status: "done", runId: first.body.runId, objectiveDisposition: "unknown" });
    expect(settled.body.status.lastRun.runId).not.toBe(first.body.runId);
    // Fixtures for an explicit provider disposition and an authoritative
    // Stop receipt: a completed exchange must not override a cancelled input.
    const retained = openDb(dbPath, { databaseRole: "interactive" });
    try {
      retained.raw.prepare("UPDATE bridge_runs SET outcome_status = 'complete' WHERE run_id = ?").run(first.body.runId);
      const read = () => a.call("get_workstream", { workstreamId: id, requestId: "evidence-first" });
      expect((await read()).body.requestEvidence.objectiveDisposition).toBe("complete");
      const key = `outward-queue-receipt:acp-request:${id}:evidence-first`;
      const receipt = retained.getSetting(key)!;
      retained.setSetting(key, JSON.stringify({ ...JSON.parse(receipt), status: "cancelled" }));
      expect((await read()).body.requestEvidence).toMatchObject({ status: "cancelled", objectiveDisposition: "unknown" });
      for (const status of ["steered", "uncertain"]) {
        retained.setSetting(key, JSON.stringify({ ...JSON.parse(receipt), status }));
        expect((await read()).body.requestEvidence).toMatchObject({ status, objectiveDisposition: "unknown", runs: [], continuations: [] });
      }
      retained.setSetting(key, receipt);
    } finally { retained.close(); }
    expect((await a.call("get_workstream", { workstreamId: id, requestId: "missing" })).body.requestEvidence).toMatchObject({ status: "unavailable" });
    expect(executions()).toHaveLength(2);
  }, 60000);

  it("projects scoped continuation evidence without treating intermediate completion as objective success", async () => {
    const a = await connect({ deferred: true });
    const first = await send(a, "hold:continuation-evidence", "continuation-request");
    const id = first.body.workstreamId;
    const { result } = await a.rpc.request("_agent-bridge/workstreams/status", { sessionId: id, cwd: root });
    const db = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const wake = requestRunContinuation(db, { originRunId: first.body.runId, surfaceIdentity: "acp:outward",
        chatKey: result.workstream.conversationId, provider: "codex", reason: "wait for evidence", afterSeconds: 120, outwardSessionId: id });
      const read = await a.call("get_workstream", { workstreamId: id, requestId: "continuation-request" });
      expect(read.body.requestEvidence).toMatchObject({ status: "running", objectiveDisposition: "unknown",
        continuations: [{ id: wake.id, originRunId: first.body.runId, state: "pending", successorRunId: null }] });
      expect(read.body.requestEvidence.continuations[0]).not.toHaveProperty("claimToken");
      expect(db.queuedRequestEvidence("acp:outward", result.workstream.conversationId, `acp-request:${id}:continuation-request`,
        `outward-queue-receipt:acp-request:${id}:continuation-request`, `outward-queue-run:acp-request:${id}:continuation-request`)).toMatchObject({ kind: "run", status: "running" });
      expect(executions()).toHaveLength(1);
    } finally { db.close(); release("continuation-evidence"); }
  }, 60000);

  it("projects correlated question state only to its authorized recipient through MCP", async () => {
    const a = await connect();
    const origin = (await a.call("create_workstream", {})).body.workstreamId;
    const specialist = (await a.call("create_workstream", {})).body.workstreamId;
    const uri = `workstream:///${origin}`;
    const changes: object[] = [];
    a.client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { changes.push(event.params); });
    await a.client.subscribeResource({ uri });
    await a.client.subscribeResource({ uri: `workstream:///${specialist}` });
    const originSession = (await a.rpc.request("_agent-bridge/workstreams/status", { sessionId: origin, cwd: root })).result.workstream;
    const specialistSession = (await a.rpc.request("_agent-bridge/workstreams/status", { sessionId: specialist, cwd: root })).result.workstream;
    const db = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const now = new Date().toISOString();
      const { receipt } = db.admitEventReceipt({
        source: "workstream-collaboration", event_kind: "question", event_id: "readback-question",
        idempotency_key: "readback-question-key", authority_scope: root, received_at: now, occurred_at: now,
        payload_json: JSON.stringify({ version: 1, originRunId: "fixture", taskId: 123, prompt: "Which branch?",
          source: { surfaceIdentity: "acp:outward", chatKey: specialistSession.conversationId, sessionId: specialist },
          destination: { surfaceIdentity: "acp:outward", chatKey: originSession.conversationId, sessionId: origin } }),
      });
      expect(db.claimEventReceiptDispatch(receipt.id)).toBe(true);
      await waitFor(() => changes.length === 1);
      const read = () => a.call("get_workstream", { workstreamId: origin });
      const first = await read();
      expect(first.body.messages).toEqual([expect.objectContaining({ id: "collaboration-question:" + receipt.id,
        question: { questionId: receipt.id, operationId: "readback-question", taskId: 123, fromWorkstreamId: specialist, state: "open", replyReceiptId: null } })]);
      expect(first.body.capabilities.externalReply).toBe("unavailable");
      expect((await a.call("get_workstream", { workstreamId: specialist })).body.messages).toEqual([]);
      db.finishEventReceipt(receipt.id, { status: "completed", result_reference: "456", preservePayload: true });
      expect((await read()).body.messages).toEqual([expect.objectContaining({ id: "collaboration-question:" + receipt.id,
        question: expect.objectContaining({ state: "answered", replyReceiptId: 456 }) })]);
      await waitFor(() => changes.length === 2);
      expect(changes).toEqual([{ uri }, { uri }]);
      expect(executions()).toHaveLength(0);
    } finally { db.close(); }
  }, 60000);

  it("reads only bounded existing shared and Workstream context, never a sibling or alias", async () => {
    const a = await connect();
    const id = (await a.call("create_workstream", {})).body.workstreamId;
    const other = (await a.call("create_workstream", {})).body.workstreamId;
    const context = join(root, ".agent-bridge", "context");
    const shared = join(context, "shared");
    const own = join(context, "workstreams", id);
    const sibling = join(context, "workstreams", other);
    for (const dir of [shared, own, sibling]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(shared, "README.md"), "shared note");
    writeFileSync(join(own, "README.md"), "own note");
    writeFileSync(join(sibling, "README.md"), "sibling-only");
    symlinkSync(join(sibling, "README.md"), join(own, "alias.md"));
    writeFileSync(join(own, "oversize.md"), "x".repeat(100_000));
    const read = (scope: string, filename: string) => a.call("get_workstream", { workstreamId: id, context: { scope, filename } });
    expect((await read("shared", "README.md")).body.context).toMatchObject({ status: "found", source: "shared/README.md", text: "shared note" });
    expect((await read("workstream", "README.md")).body.context).toMatchObject({ status: "found", source: "workstream/README.md", text: "own note" });
    for (const filename of ["../" + other + "/README.md", join(sibling, "README.md"), "alias.md", "oversize.md"]) {
      const result = await read("workstream", filename);
      expect(result.isError || result.body.context?.status === "unavailable").toBe(true);
    }
    const foreign = await connect({ cwd: join(root, "other") });
    expect((await foreign.call("get_workstream", { workstreamId: id, context: { scope: "shared", filename: "README.md" } })).isError).toBe(true);
    expect(executions()).toHaveLength(0);
  }, 60000);

  it("searches the authorized history page without changing stable references or starting work", async () => {
    const a = await connect();
    const sent = await send(a, "needle-unique", "search-request");
    const id = sent.body.workstreamId;
    await waitFor(async () => (await a.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    const all = await a.call("get_workstream", { workstreamId: id });
    const found = await a.call("get_workstream", { workstreamId: id, query: "NEEDLE-UNIQUE" });
    expect(found.body.messages.map((m: any) => m.id)).toEqual(all.body.messages.filter((m: any) => m.text.includes("needle-unique")).map((m: any) => m.id));
    expect((await a.call("get_workstream", { workstreamId: id, query: "no-match-here" })).body.messages).toEqual([]);
    expect(executions()).toHaveLength(1);
  }, 60000);

  it("reports effective grants and retained usage without implying a charge or objective success", async () => {
    const a = await connect();
    const sent = await send(a, "usage-fixture", "usage-request");
    const id = sent.body.workstreamId;
    await waitFor(async () => (await a.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    const result = await a.call("get_workstream", { workstreamId: id, includeUsage: true });
    expect(result.body.capabilities).toMatchObject({ tools: expect.arrayContaining(["get_workstream", "read_artifact"]), externalReply: "unavailable" });
    expect(result.body.usage.runs).toEqual([expect.objectContaining({ runId: sent.body.runId, inputTokens: 12, outputTokens: 3, costUsd: null })]);
    expect(result.body.usage.aggregate).toMatchObject({ inputTokens: { reportedTotal: 12, reportedRuns: 1 }, costUsd: { reportedTotal: null, reportedRuns: 0 } });
    const other = (await a.call("create_workstream", {})).body.workstreamId;
    expect((await a.call("get_workstream", { workstreamId: other, includeUsage: true })).body.usage.runs).toEqual([]);
    expect(executions()).toHaveLength(1);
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

  it("settles outstanding ACP calls and rejects new calls when the connection closes", async () => {
    const a = await connect();
    const id = (await a.call("create_workstream", {})).body.workstreamId as string;
    const pending = a.rpc.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "hold:close" }] });
    await waitFor(() => executions().length === 1);
    const closing = a.rpc.close();
    release("close");
    await closing;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("ACP request left unresolved on closed connection")), 500); });
      const completed = await Promise.race([pending, deadline]);
      expect(completed.result || completed.error).toBeTruthy();
      expect(await Promise.race([a.rpc.request("initialize", {}), deadline])).toMatchObject({ error: { code: -32000 } });
    } finally { clearTimeout(timer); }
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

  it("gives MCP-submitted Runs the same ordinary-continuation authority as Desk, immediately and when queued (#1350)", async () => {
    const a = await connect({ deferred: true });
    const desk = (await a.call("create_workstream", {})).body.workstreamId as string;
    // What Desk sends for the same kind of Workstream: the reference for the authority a resident Run must hold.
    void a.rpc.request("session/prompt", { sessionId: desk, prompt: [{ type: "text", text: "hold:desk" }],
      _meta: { "agent-bridge/busy-messages": 1, "agent-bridge/request-id": "desk-1", "agent-bridge/defer-capacity": 1, "agent-bridge/ordinary-continuations": 1 } });
    await waitFor(() => executions().length === 1);
    expect(executions()[0]!.ordinaryWorkstreamId).toBe(desk);

    const mcp = (await a.call("create_workstream", {})).body.workstreamId as string;
    await a.call("send_message", { workstreamId: mcp, message: "hold:mcp-now", requestId: "mcp-now" });         // immediate admission
    await waitFor(() => executions().length === 2);
    await a.call("send_message", { workstreamId: mcp, message: "mcp-queued", requestId: "mcp-queued" });         // queued behind it
    release("mcp-now");
    await waitFor(() => executions().length === 3);
    expect(executions().slice(1).map((e) => [e.prompt, e.ordinaryWorkstreamId])).toEqual([["hold:mcp-now", mcp], ["mcp-queued", mcp]]);
    release("desk");
  }, 60000);

  it.each([
    ["legacy confirmation", {}],
    ["matching provider", { provider: "codex" }],
  ])("rotates through the real ACP command with %s and returns what was kept", async (_label, provider) => {
    const a = await connect();
    const { body } = await a.call("create_workstream", {});
    const id = body.workstreamId as string;
    await a.call("send_message", { workstreamId: id, message: "before rotate", requestId: "rotate-origin" });
    await waitFor(async () => (await a.call("get_workstream", { workstreamId: id })).body.status.state === "idle");
    const rotated = await a.call("rotate_workstream", { workstreamId: id, confirm: true, ...provider });
    expect(rotated.isError).toBe(false);
    expect(rotated.body).toMatchObject({
      workstreamId: id, session: { state: "fresh_on_next_run", provider: "codex" },
      kept: ["history", "working_notes", "collaboration_context", "pending_work"],
    });
    expect((await a.call("get_workstream", { workstreamId: id })).body.messages)
      .toEqual(expect.arrayContaining([expect.objectContaining({ text: "before rotate" })]));
    const retained = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const rows = retained.raw.prepare("SELECT data_json FROM workstream_change_events WHERE name = 'workstream.session.rotated'")
        .pluck().all() as string[];
      expect(rows.map(row => JSON.parse(row))).toEqual([{ workstreamId: id, initiator: "mcp", initiatorEvidence: "adapter_report", provider: "codex", context: null }]);
    } finally { retained.close(); }
  }, 60000);

  it("refuses unconfirmed or stale-provider Rotate without cancelling the active Run", async () => {
    const a = await connect();
    const sent = await send(a, "hold:rotate-fence", "rotate-fence");
    expect(sent.isError).toBe(false);
    const { workstreamId, runId } = sent.body;
    await waitFor(() => executions().length === 1);
    const running = { state: "running", selectedProvider: "codex", lastRun: { runId, status: "running" } };
    try {
      expect((await a.call("get_workstream", { workstreamId })).body.status).toMatchObject(running);
      const unconfirmed = await a.call("rotate_workstream", { workstreamId, confirm: false, provider: "codex" });
      expect(unconfirmed.isError).toBe(true);
      expect((await a.call("get_workstream", { workstreamId })).body.status).toMatchObject(running);

      const stale = await a.call("rotate_workstream", { workstreamId, confirm: true, provider: "claude" });
      expect((await a.call("get_workstream", { workstreamId })).body.status).toMatchObject(running);
      expect(stale.isError).toBe(true);
      expect(JSON.stringify(stale.raw)).toContain("selected provider changed before Rotate");
    } finally { release("rotate-fence"); }
    await waitFor(async () => (await a.call("get_workstream", { workstreamId })).body.status.state === "idle");
    expect((await a.call("get_workstream", { workstreamId })).body.status.lastRun)
      .toMatchObject({ runId, status: "done" });
  }, 60000);

  it("delivers the coordination brief through initialize instructions and, for clients that ignore them, send_message (#1367)", async () => {
    const peer: AcpPeer = { request: async () => ({}), onUpdate: () => () => undefined };
    const server = createWorkstreamMcpServer(peer, { cwd: root, guidance: "HOST-GUIDANCE-MARKER: ask for business setup." });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(s), client.connect(c)]);
    cleanup.push(() => client.close());
    const instructions = client.getInstructions() ?? "";
    for (const phrase of ["durably accepted", "poll get_workstream", "repeat the identical call", "inspect what it can actually do", "owner's approval", "queued", "HOST-GUIDANCE-MARKER"]) expect(instructions).toContain(phrase);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["create_workstream", "get_workstream", "list_artifacts", "list_workstreams", "read_artifact", "rotate_workstream", "send_message", "stop_workstream"]);
    const send = tools.find((t) => t.name === "send_message")!.description ?? "";
    for (const phrase of ["durably accepted", "poll get_workstream", "repeat the identical call", "inspect what it can actually do", "queued", "HOST-GUIDANCE-MARKER"]) expect(send).toContain(phrase);
    // Generic by default: no product guidance and no hosting concepts.
    const plain = createWorkstreamMcpServer(peer, { cwd: root });
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    const plainClient = new Client({ name: "t", version: "1" });
    await Promise.all([plain.connect(s2), plainClient.connect(c2)]);
    cleanup.push(() => plainClient.close());
    expect(plainClient.getInstructions()).not.toMatch(/HOST-GUIDANCE|Farstax|OAuth|Stack/i);
  });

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
    for (const [name, args] of [["create_workstream", {}], ["send_message", { workstreamId: "w", message: "x", requestId: "r" }], ["stop_workstream", { workstreamId: "w" }], ["rotate_workstream", { workstreamId: "w", confirm: true }]] as const) {
      const result = await client.callTool({ name, arguments: args }).catch((error) => ({ isError: true, error }));
      expect(result.isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });
});
