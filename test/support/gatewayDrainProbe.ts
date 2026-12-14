import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createWorkstreamMcpServer, type AcpPeer } from "../../src/mcp/workstreamMcp.js";
import { StdioRpc } from "./stdioRpc.js";

// Use the same real ACP test process and drain contract as the standalone host.
const root = process.env.BRIDGE_ACP_WORKSPACE_ROOT!;
const rpc = new StdioRpc(process.env.DB_PATH!, root, root, { BRIDGE_TEST_FINISH_ACCEPTED: "1" });
await rpc.initialize();
const peer: AcpPeer = {
  async request(method, params) {
    const result = await rpc.request(method, params);
    if (result.error) throw Object.assign(new Error(result.error.message), { code: result.error.code });
    return result.result;
  },
  onUpdate(listener) { rpc.updateListeners.add(listener); return () => rpc.updateListeners.delete(listener); },
};
const server = createWorkstreamMcpServer(peer, { cwd: root });
const closed = new Promise<void>(resolve => { server.server.onclose = resolve; });
await server.connect(new StdioServerTransport());
await closed;
writeFileSync(join(root, "draining"), "");
const exited = once(rpc.child, "exit");
rpc.child.stdin.end();
await exited;
writeFileSync(join(root, "drained"), "");
