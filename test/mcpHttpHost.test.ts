import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { request } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalJWKSet } from "jose";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { createRemoteMcpHttpServer } from "../src/mcp/http.js";
import type { AcpPeer } from "../src/mcp/workstreamMcp.js";
import { StdioRpc, waitFor } from "./support/stdioRpc.js";

const issuer = "https://example.cloudflareaccess.com";
const audience = "bridge-app";
const ownerEmail = "owner@example.test";
const policy = { enabled: true, issuer, jwksUrl: issuer + "/cdn-cgi/access/certs", audience, ownerEmail, hostname: "mcp.example.test" };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = createLocalJWKSet({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] });
function token(claims: Record<string, unknown> = {}) {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test" })).toString("base64url");
  const now = Math.floor(Date.now()/1000);
  const body = Buffer.from(JSON.stringify({ iss: issuer, aud: [audience], sub: "owner-id", email: ownerEmail, exp: now+600, iat: now, ...claims })).toString("base64url");
  const input = head + "." + body;
  return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
}

it("authenticates each HTTP operation, restricts tools and preserves real ACP durable work across reconnects", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-")));
  const dbPath = join(root, "bridge.sqlite"), configPath = join(root, "remote.json");
  openDb(dbPath, { databaseRole: "interactive" }).close();
  const setPolicy = (patch: Record<string, unknown> = {}) => writeFileSync(configPath, JSON.stringify({ ...policy, ...patch }), { mode: 0o600 });
  setPolicy();
  const rpc = new StdioRpc(dbPath, root, root, { BRIDGE_TEST_FINISH_ACCEPTED: "1" });
  await rpc.initialize();
  let revokeBeforeMutation = false;
  const peer: AcpPeer = {
    async request(method, params) {
      const result = await rpc.request(method, params);
      if (revokeBeforeMutation) { revokeBeforeMutation = false; setPolicy(); }
      if (result.error) throw Object.assign(new Error(result.error.message), { code: result.error.code });
      return result.result;
    },
    onUpdate(listener) { rpc.updateListeners.add(listener); return () => rpc.updateListeners.delete(listener); },
  };
  const { server } = createRemoteMcpHttpServer(peer, root, configPath, keys);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no HTTP address");
  expect(address.address).toBe("127.0.0.1");
  const url = new URL("http://127.0.0.1:" + address.port + "/mcp");
  const clients: Client[] = [];
  const good = token();
  const connect = async () => {
    const client = new Client({ name: "remote-test", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { "cf-access-jwt-assertion": good } } }));
    return client;
  };
  const raw = (headers: Record<string,string>, body = JSON.stringify({ jsonrpc: "2.0", id: 80, method: "tools/call", params: { name: "list_workstreams", arguments: {} } })) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body });
  try {
    const read = await connect();
    expect(read.getInstructions()).toMatch(/read.only/i);
    expect(read.getInstructions()).not.toMatch(/create_workstream|send_message|stop_workstream|rotate_workstream/);
    expect((await read.listTools()).tools.map(t => t.name).sort()).toEqual(["get_workstream", "list_artifacts", "list_workstreams", "read_artifact"]);
    expect((await read.callTool({ name: "list_workstreams", arguments: {} })).structuredContent).toMatchObject({ workstreams: [] });
    for (const name of ["create_workstream", "send_message", "stop_workstream", "rotate_workstream"]) {
      const denied = await read.callTool({ name, arguments: {} }).catch(() => ({ isError: true }));
      expect(denied.isError).toBe(true);
    }
    for (const [index, headers] of [
      {}, { "cf-access-authenticated-user-email": ownerEmail }, { authorization: "Bearer " + good },
      { "cf-access-jwt-assertion": "invalid" }, { "cf-access-jwt-assertion": token({ aud: ["wrong"] }) },
      { "cf-access-jwt-assertion": token({ iss: "https://wrong.example.test" }) },
      { "cf-access-jwt-assertion": token({ email: "other@example.test" }) },
      { "cf-access-jwt-assertion": token({ exp: Math.floor(Date.now()/1000)-1 }) },
      { "cf-access-jwt-assertion": token({ nbf: Math.floor(Date.now()/1000)+3600 }) },
      { "cf-access-jwt-assertion": good, origin: "https://untrusted.invalid" },
    ].entries()) {
      const response = await raw(headers as Record<string,string>);
      expect([401,403], "negative authorization case " + index).toContain(response.status);
      await response.body?.cancel();
    }
    const invalidHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { method: "POST", headers: { host: "untrusted.invalid", "cf-access-jwt-assertion": good } }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject); req.end();
    });
    expect(invalidHost).toBe(403);
    const valid = { "cf-access-jwt-assertion": good };
    expect((await raw(valid, "x".repeat(140_000))).status).toBe(413);
    setPolicy({ mode: "read-write" });
    // A tool-only POST is still independently authorised without a session ID.
    const stateless = await raw(valid, JSON.stringify({ jsonrpc: "2.0", id: 81, method: "tools/list" }));
    expect((await stateless.json()).result.tools.map((t: { name: string }) => t.name).sort()).toEqual(["create_workstream", "get_workstream", "list_artifacts", "list_workstreams", "read_artifact", "rotate_workstream", "send_message", "stop_workstream"]);
    const writer = await connect();
    const id = (await writer.callTool({ name: "create_workstream", arguments: {} })).structuredContent!.workstreamId as string;
    const message = { workstreamId: id, message: "hold:remote", requestId: "remote-1" };
    revokeBeforeMutation = true;
    expect((await writer.callTool({ name: "send_message", arguments: message })).isError).toBe(true);
    expect(existsSync(join(root, "executions.log"))).toBe(false);
    setPolicy({ mode: "read-write" });
    const admitted = await connect();
    expect((await admitted.callTool({ name: "send_message", arguments: message })).structuredContent).toMatchObject({ outcome: "accepted", state: "running" });
    await admitted.close();
    const again = await connect();
    expect(again.getInstructions()).toContain("send_message");
    expect((await again.callTool({ name: "send_message", arguments: message })).structuredContent).toMatchObject({ outcome: "accepted" });
    expect((await again.callTool({ name: "get_workstream", arguments: { workstreamId: id } })).structuredContent).toMatchObject({ status: { state: "running" } });
    expect((await again.callTool({ name: "send_message", arguments: { workstreamId: id, message: "second", requestId: "remote-2" } })).structuredContent).toMatchObject({ outcome: "accepted", state: "queued" });
    setPolicy();
    const denied = await again.callTool({ name: "stop_workstream", arguments: { workstreamId: id } }).catch(() => ({ isError: true }));
    expect(denied.isError).toBe(true);
    setPolicy({ enabled: false });
    expect((await raw(valid)).status).toBe(403);
    setPolicy();
    chmodSync(configPath, 0o666);
    expect((await raw(valid)).status).toBe(403);
    chmodSync(configPath, 0o600);
    rmSync(configPath);
    expect((await raw(valid)).status).toBe(403);
    setPolicy({ mode: "read-write" });
    writeFileSync(join(root, "release-remote"), "");
    const recovered = await connect();
    await waitFor(async () => {
      const result = await recovered.callTool({ name: "get_workstream", arguments: { workstreamId: id } });
      return (result.structuredContent?.status as {state?: string})?.state === "idle";
    });
    const result = (await recovered.callTool({ name: "get_workstream", arguments: { workstreamId: id } })).structuredContent!;
    expect(result.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("done:hold:remote") })]));
    expect((await recovered.callTool({ name: "get_workstream", arguments: { workstreamId: "foreign" } })).isError).toBe(true);
    const stopId = (await recovered.callTool({ name: "create_workstream", arguments: {} })).structuredContent!.workstreamId;
    await recovered.callTool({ name: "send_message", arguments: { workstreamId: stopId, message: "hold:stop", requestId: "stop-1" } });
    expect((await recovered.callTool({ name: "stop_workstream", arguments: { workstreamId: stopId } })).structuredContent?.stop).toMatch(/^(confirmed|pending)$/);
    expect(readFileSync(join(root, "executions.log"), "utf8").split("\n").filter(line => line.includes("hold:remote"))).toHaveLength(1);
  } finally {
    writeFileSync(join(root, "release-remote"), "");
    writeFileSync(join(root, "release-stop"), "");
    await Promise.all(clients.map(c => c.close().catch(() => {})));
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rpc.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

it("delivers scoped HTTP notifications and closes an idle revoked stream", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-subscribe-")));
  const path = join(root, "remote.json");
  const setPolicy = (enabled: boolean) => writeFileSync(path, JSON.stringify({ ...policy, enabled, mode: "read-write" }), { mode: 0o600 });
  setPolicy(true);
  const rpc = new StdioRpc(join(root, "bridge.sqlite"), root, root, { BRIDGE_TEST_FINISH_ACCEPTED: "1" });
  await rpc.initialize();
  let samples = 0;
  const peer: AcpPeer = {
    async request(method, params) {
      if (params.observeSessionIds) samples++;
      const response = await rpc.request(method, params);
      if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
      return response.result;
    },
    onUpdate(listener) { rpc.updateListeners.add(listener); return () => { rpc.updateListeners.delete(listener); }; },
  };
  const { server } = createRemoteMcpHttpServer(peer, root, path, keys);
  let streamOpened = false, streamClosed = false;
  server.on("request", (req, res) => {
    if (req.method === "GET" && req.headers["mcp-session-id"] && !streamOpened) {
      streamOpened = true;
      res.once("close", () => { streamClosed = true; });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  const url = new URL("http://127.0.0.1:" + address.port + "/mcp");
  const client = new Client({ name: "notification-test", version: "1" });
  const headers = { "cf-access-jwt-assertion": token() };
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers }, reconnectionOptions: {
    maxRetries: 0, initialReconnectionDelay: 100, maxReconnectionDelay: 100, reconnectionDelayGrowFactor: 1,
  } });
  try {
    const changes: object[] = [];
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, event => { changes.push(event.params); });
    await client.connect(transport);
    const id = (await client.callTool({ name: "create_workstream", arguments: {} })).structuredContent!.workstreamId;
    const uri = `workstream:///${id}`;
    const args = { workstreamId: id, message: "hold:http-notify", requestId: "http-notify" };
    await client.callTool({ name: "send_message", arguments: args });
    await expect(client.subscribeResource({ uri: "workstream:///foreign" })).rejects.toThrow();
    await client.subscribeResource({ uri });
    writeFileSync(join(root, "release-http-notify"), "");
    await waitFor(() => changes.length);
    expect(changes).toEqual([{ uri }]);
    const n = samples;
    await client.unsubscribeResource({ uri });
    expect(streamOpened).toBe(true);
    setPolicy(false);
    await waitFor(() => streamClosed, 6000);
    expect(samples).toBe(n);
    // Standard SDK clients may keep sending the former optional session ID.
    // Existing tool access re-evaluates the current credential, not that ID.
    setPolicy(true);
    const rotated = { "cf-access-jwt-assertion": token({ iat: Math.floor(Date.now() / 1000) - 1 }),
      "mcp-session-id": transport.sessionId!, accept: "application/json, text/event-stream", "content-type": "application/json" };
    const request = (method: string) => fetch(url, {
      method: "POST", headers: rotated,
      body: JSON.stringify({ jsonrpc: "2.0", id: 91, method, params: method === "resources/subscribe" ? { uri } : {} }),
    });
    expect((await request("tools/list")).status).toBe(200);
    expect((await request("resources/subscribe")).status).toBe(404);

  } finally {
    writeFileSync(join(root, "release-http-notify"), "");
    await client.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rpc.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);


it("starts the real standalone HTTP entrypoint only with enabled policy and closes its listener on shutdown", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-entrypoint-")));
  const dbPath = join(root, "bridge.sqlite"), configPath = join(root, "remote.json");
  const reservation = createServer();
  const children: ReturnType<typeof launch>[] = [];
  let port: number;
  function launch() {
    const child = spawn(process.execPath, ["--import", "tsx", "src/mcp/stdio.ts", "--http"], {
      cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test", BRIDGE_PROJECT_DIR: root, DB_PATH: dbPath,
        BRIDGE_ACP_WORKSPACE_ROOT: root, BRIDGE_MCP_HTTP_CONFIG: configPath },
    });
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += String(chunk); });
    const exited = once(child, "close");
    const handle = { child, exited, stderr: () => stderr };
    children.push(handle);
    return handle;
  }
  try {
    openDb(dbPath, { databaseRole: "interactive" }).close();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const address = reservation.address();
    if (!address || typeof address === "string") throw new Error("no reserved port");
    port = address.port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    const url = "http://127.0.0.1:" + port + "/mcp";
    writeFileSync(configPath, JSON.stringify({ ...policy, port, enabled: false }), { mode: 0o600 });
    const disabled = launch();
    expect(await disabled.exited, disabled.stderr()).toEqual([78, null]);
    await expect(fetch(url, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    writeFileSync(configPath, JSON.stringify({ ...policy, port }), { mode: 0o600 });
    const enabled = launch();
    await waitFor(async () => {
      if (enabled.child.exitCode !== null || enabled.child.signalCode) throw new Error("HTTP host exited: " + enabled.stderr());
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(500) });
        await response.body?.cancel();
        return response.status === 401;
      } catch { return false; }
    });
    enabled.child.kill("SIGTERM");
    expect(await enabled.exited, enabled.stderr()).toEqual([0, null]);
    await expect(fetch(url, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
  } finally {
    if (reservation.listening) await new Promise<void>(resolve => reservation.close(() => resolve()));
    for (const { child, exited } of children) {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      await exited.catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
