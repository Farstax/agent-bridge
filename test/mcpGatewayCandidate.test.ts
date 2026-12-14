import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/db.js";
import { waitFor } from "./support/stdioRpc.js";

// Candidate evaluation only; no new runtime dependency or deployment.
async function gatewayFixture(write = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bridge-gateway-")));
  const dbPath = join(root, "bridge.sqlite");
  openDb(dbPath, { databaseRole: "interactive" }).close();
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = join(root, "jwks.json");
  writeFileSync(jwks, JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] }));
  const issuer = "https://test.cloudflareaccess.com", audience = "bridge-read";
  const token = (claims: Record<string, unknown> = {}) => {
    const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ iss: issuer, aud: [audience], sub: "owner", exp: Math.floor(Date.now()/1000)+600, ...claims })).toString("base64url");
    const input = head + "." + body;
    return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  };
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const port = address.port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const url = new URL("http://127.0.0.1:" + port + "/mcp");
  const cfg = join(root, "gateway.json");
  writeFileSync(cfg, JSON.stringify({
    gateways: { default: { port, bindAddress: "127.0.0.1", jwtAuth: { mode: "strict", issuer, audiences: [audience], jwks: { file: jwks }, location: { header: { name: "cf-access-jwt-assertion" } } } } },
    routes: [{ matches: [{ path: { exact: "/mcp" } }], policies: {
      authorization: { rules: ['jwt.sub == "owner" && !has(request.headers.origin)'] },
      mcpAuthorization: { rules: [write ? 'mcp.tool.name in ["list_workstreams", "get_workstream", "create_workstream", "send_message", "stop_workstream"]' : 'mcp.tool.name in ["list_workstreams", "get_workstream"]'] },
      timeout: { backendRequestTimeout: "45s" }
    }, backends: [{ mcp: { targets: [{ name: "bridge", stdio: { cmd: process.execPath, args: ["--import", "tsx", write ? "test/support/gatewayDrainProbe.ts" : "src/mcp/stdio.ts"], env: { BRIDGE_PROJECT_DIR: root, BRIDGE_ACP_WORKSPACE_ROOT: root, DB_PATH: dbPath, NODE_ENV: "test" } } }] } }] }]
  }));
  const gateway = spawn(process.env.GATEWAY_BIN!, ["-f", cfg], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  gateway.stdout.on("data", b => { logs += b.toString(); });
  gateway.stderr.on("data", b => { logs += b.toString(); });
  const good = token();
  const client = new Client({ name: "gateway-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { "cf-access-jwt-assertion": good } } });
  const close = async () => {
    await client.close().catch(() => {});
    gateway.kill("SIGTERM");
    await new Promise<void>(resolve => {
      if (gateway.exitCode !== null || gateway.signalCode !== null) return resolve();
      const timer = setTimeout(() => gateway.kill("SIGKILL"), 3000);
      gateway.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    rmSync(root, { recursive: true, force: true });
  };
  return { root, url, gateway, client, transport, good, token, close, logs: () => logs };
}


it.skipIf(!process.env.GATEWAY_BIN)("agentgateway authenticates and restricts actual Bridge MCP calls on loopback", async () => {
  const { url, client, transport, gateway, good, token, close, logs } = await gatewayFixture();
  try {
    await waitFor(async () => {
      if (gateway.exitCode !== null) throw new Error("gateway exited: " + logs());
      try { return (await fetch(url, { signal: AbortSignal.timeout(500) })).status === 401; } catch { return false; }
    });
    await client.connect(transport);
    expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(["get_workstream", "list_workstreams"]);
    expect((await client.callTool({ name: "list_workstreams", arguments: {} })).structuredContent).toMatchObject({ workstreams: [] });
    const denied = await client.callTool({ name: "create_workstream", arguments: {} }).catch(() => ({ isError: true }));
    expect(denied.isError).toBe(true);
    const raw = (headers: Record<string,string>) => fetch(url, { method: "POST", headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": transport.sessionId ?? "", ...headers
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 80, method: "tools/call", params: { name: "list_workstreams", arguments: {} } }) });
    for (const headers of [
      {}, { authorization: "Bearer " + good }, { "cf-access-jwt-assertion": "invalid" },
      { "cf-access-jwt-assertion": token({ aud: ["other"] }) },
      { "cf-access-jwt-assertion": token({ sub: "other" }) },
      { "cf-access-jwt-assertion": token({ exp: Math.floor(Date.now()/1000)-300 }) },
      { "cf-access-jwt-assertion": good, origin: "https://untrusted.invalid" },
    ]) {
      const response = await raw(headers);
      expect([401,403]).toContain(response.status);
      await response.body?.cancel();
    }
  } catch (error) { console.error(logs()); throw error; }
  finally { await close(); }
}, 60000);

it.skipIf(!process.env.GATEWAY_BIN)("agentgateway does not interrupt accepted ACP work while the stdio host drains on session termination", async () => {
  const { root, url, gateway, client, transport, close, logs } = await gatewayFixture(true);
  try {
    await waitFor(async () => {
      if (gateway.exitCode !== null) throw new Error("gateway exited: " + logs());
      try { return (await fetch(url, { signal: AbortSignal.timeout(500) })).status === 401; } catch { return false; }
    });
    await client.connect(transport);
    expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(["create_workstream", "get_workstream", "list_workstreams", "send_message", "stop_workstream"]);
    const id = (await client.callTool({ name: "create_workstream", arguments: {} })).structuredContent!.workstreamId;
    const sent = await client.callTool({ name: "send_message", arguments: { workstreamId: id, message: "hold:gateway-drain", requestId: "gateway-drain" } });
    expect(sent.structuredContent).toMatchObject({ outcome: "accepted", state: "running" });
    const terminating = transport.terminateSession();
    await waitFor(() => existsSync(join(root, "draining")));
    // Longer than rmcp 3.9.0's fixed 3-second EOF grace before SIGTERM.
    await new Promise(resolve => setTimeout(resolve, 4500));
    writeFileSync(join(root, "release-gateway-drain"), "");
    await terminating;
    await waitFor(() => existsSync(join(root, "drained")), 8000);
  } catch (error) { console.error(logs()); throw error; }
  finally { writeFileSync(join(root, "release-gateway-drain"), ""); await close(); }
}, 60000);
