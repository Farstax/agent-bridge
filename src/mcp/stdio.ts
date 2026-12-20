#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Server } from "node:http";
import { createInterface } from "node:readline";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readInstalledReleaseIdentity } from "../releaseIdentity.js";
import { createWorkstreamMcpServer, createWorkstreamObservation, type AcpPeer } from "./workstreamMcp.js";
import { createRemoteMcpHttpServer, readRemoteMcpPolicy } from "./http.js";

/**
 * Standalone host: serves Workstream tools over MCP stdio or explicitly enabled HTTP, backed by one
 * local outward ACP process (`npm run acp:serve`). Closing MCP stdin is a plain
 * disconnect: the ACP process finishes already accepted Runs and exits.
 */
const httpMode = process.argv.slice(2).includes("--http");
const policyPath = process.env.BRIDGE_MCP_HTTP_CONFIG ?? "";
if (httpMode) {
  try {
    if (!readRemoteMcpPolicy(policyPath).enabled) throw new Error();
    for (const [path, directory, canonical] of [[process.env.BRIDGE_ACP_WORKSPACE_ROOT, true, true], [process.env.BRIDGE_PROJECT_DIR, true, false], [process.env.DB_PATH, false, true]] as const) {
      if (!path || !isAbsolute(path) || (canonical && realpathSync(path) !== path) || (directory ? !statSync(path).isDirectory() : !statSync(path).isFile())) throw new Error();
    }
  } catch {
    console.error("Remote MCP requires enabled, safe policy and explicit existing canonical workspace, project and database paths");
    process.exit(78);
  }
}
const cwd = realpathSync(process.env.BRIDGE_ACP_WORKSPACE_ROOT || process.cwd());
const child = spawn(process.execPath, [...process.execArgv, "--import", "tsx", new URL("../acpServer/stdio.ts", import.meta.url).pathname], {
  env: { ...process.env, BRIDGE_ACP_WORKSPACE_ROOT: cwd }, stdio: ["pipe", "pipe", "inherit"],
});
let nextId = 0;
let server: ReturnType<typeof createWorkstreamMcpServer> | undefined;
let httpServer: Server | undefined;
const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timeout?: NodeJS.Timeout }>();
const listeners = new Set<(n: { sessionId: string; update: any }) => void>();
const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
createInterface({ input: child.stdout }).on("line", (line) => {
  let message: any;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === "session/update") listeners.forEach((listener) => listener(message.params));
  else if (message.method && message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported" } });
  else if (pending.has(message.id)) {
    const waiter = pending.get(message.id)!;
    pending.delete(message.id);
    clearTimeout(waiter.timeout);
    if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else waiter.resolve(message.result);
  }
});
const peerLost = () => {
  void server?.close();
  if (httpServer?.listening) { process.exitCode = 1; httpServer.close(); httpServer.closeAllConnections(); }
  for (const waiter of pending.values()) { clearTimeout(waiter.timeout); waiter.reject(new Error("ACP process exited")); }
  pending.clear();
};
child.on("exit", peerLost);
child.on("error", peerLost);
child.stdin.on("error", peerLost);
const peer: AcpPeer = {
  request: (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    // Observation does not own the execution lifetime. An unresponsive peer
    // must not strand the one shared sampling loop or cancel accepted work.
    const timeout = params.observeSessionIds === undefined ? undefined : setTimeout(() => {
      pending.delete(id);
      reject(new Error("Outward ACP observation timed out"));
    }, 5000);
    pending.set(id, { resolve, reject, timeout });
    send({ jsonrpc: "2.0", id, method, params });
  }),
  onUpdate: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
};
try {
  const initialized = await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agent-bridge-mcp" } });
  const workstreamEvents = initialized.agentCapabilities?._meta?.["agent-bridge"]?.workstreamEvents === 1;
  if (httpMode) {
    const host = createRemoteMcpHttpServer(peer, cwd, policyPath, undefined, workstreamEvents);
    httpServer = host.server;
    const closed = new Promise<void>(resolve => host.server.once("close", resolve));
    const stop = () => { host.closeSessions(); host.server.close(); host.server.closeIdleConnections(); };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    try {
      await new Promise<void>((resolve, reject) => {
        host.server.once("error", reject);
        host.server.listen(host.port, "127.0.0.1", resolve);
      });
      await closed;
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
  } else {
    server = createWorkstreamMcpServer(peer, {
      cwd, releaseIdentity: readInstalledReleaseIdentity(), workstreamEvents, observation: createWorkstreamObservation(peer, cwd),
      assertCurrent: () => { if (process.stdout.writableNeedDrain) throw new Error("Slow MCP event receiver"); },
    });
    const onclose = server.server.onclose;
    const closed = new Promise<void>((resolve) => { server!.server.onclose = () => { onclose?.(); resolve(); }; });
    const stop = () => { void server?.close(); };
    process.stdin.once("end", stop);
    try {
      await server.connect(new StdioServerTransport());
      if (process.stdin.readableEnded) stop();
      await closed;
    } finally { process.stdin.off("end", stop); }
  }
} finally {
  child.stdin.end();
  await exited;
}
