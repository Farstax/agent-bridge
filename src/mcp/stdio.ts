#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createWorkstreamMcpServer, type AcpPeer } from "./workstreamMcp.js";

/**
 * Standalone host: serves the four Workstream tools over MCP stdio, backed by one
 * local outward ACP process (`npm run acp:serve`). Closing MCP stdin is a plain
 * disconnect: the ACP process finishes already accepted Runs and exits.
 */
const cwd = realpathSync(process.env.BRIDGE_ACP_WORKSPACE_ROOT || process.cwd());
const child = spawn(process.execPath, [...process.execArgv, "--import", "tsx", new URL("../acpServer/stdio.ts", import.meta.url).pathname], {
  env: { ...process.env, BRIDGE_ACP_WORKSPACE_ROOT: cwd }, stdio: ["pipe", "pipe", "inherit"],
});
let nextId = 0;
let server: ReturnType<typeof createWorkstreamMcpServer> | undefined;
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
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
    if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else waiter.resolve(message.result);
  }
});
child.on("exit", () => {
  void server?.close();
  for (const waiter of pending.values()) waiter.reject(new Error("ACP process exited"));
  pending.clear();
});
const peer: AcpPeer = {
  request: (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  }),
  onUpdate: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
};
await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agent-bridge-mcp" } });
server = createWorkstreamMcpServer(peer, { cwd });
const closed = new Promise<void>((resolve) => { server.server.onclose = resolve; });
await server.connect(new StdioServerTransport());
await closed;
child.stdin.end();
if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
