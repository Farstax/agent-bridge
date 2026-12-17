import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDb } from "../src/db.js";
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
    command: join(process.cwd(), "node_modules/.bin/tsx"), args: ["src/mcp/stdio.ts"], cwd: process.cwd(), stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NODE_ENV: "test", BRIDGE_PROJECT_DIR: root, DB_PATH: join(root, "bridge.sqlite"), BRIDGE_ACP_WORKSPACE_ROOT: root },
  }));
  try {
    expect((await client.listTools()).tools.map((tool) => tool.name).sort())
      .toEqual(["create_workstream", "get_workstream", "list_artifacts", "list_workstreams", "read_artifact", "send_message", "stop_workstream"]);
    expect((await client.callTool({ name: "list_workstreams", arguments: {} })).structuredContent).toEqual({ workstreams: [], truncated: false });
    const missing = await client.callTool({ name: "get_workstream", arguments: { workstreamId: "unknown" } });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({ outcome: "rejected" });
  } finally { await client.close(); }
}, 60000);
