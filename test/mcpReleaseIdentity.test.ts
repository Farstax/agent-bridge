import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWorkstreamMcpServer } from "../src/mcp/workstreamMcp.js";
import { readInstalledReleaseIdentity } from "../src/releaseIdentity.js";

const tag = "release-2026.12.20-2";
const version = "2026.12.20-2";
const commit = "a".repeat(40);
const releaseMeta = "agent-bridge/release-identity";
let root: string;
let install: string;
let workspace: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-release-identity-"));
  install = join(root, "install");
  workspace = join(root, "workspace");
  mkdirSync(install);
  mkdirSync(workspace);
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

function stamp(directory: string, packageVersion = version) {
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version: packageVersion }));
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    schema_version: 1, commit, release: { tag, compatibility_version: version },
  }));
}

async function initialize() {
  const peer = { request: async () => { throw new Error("initialize must not call ACP"); }, onUpdate: () => () => {} };
  const options = { cwd: workspace, releaseIdentity: readInstalledReleaseIdentity(install) };
  const server = createWorkstreamMcpServer(peer, options);
  const client = new Client({ name: "release-identity-test", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return { serverInfo: client.getServerVersion(), release: client.getServerCapabilities()?.experimental?.[releaseMeta] };
  } finally { await client.close(); await server.close(); }
}

it("advertises the installed tag and exact commit during standard MCP initialize", async () => {
  stamp(install);
  expect(await initialize()).toEqual({
    serverInfo: { name: "agent-bridge", version },
    release: { status: "available", tag, commit },
  });
});

it.each(["absent", "untagged", "disagrees", "tag disagrees"] as const)("rejects %s installed identity without reading the workspace", async mode => {
  stamp(workspace);
  if (mode === "untagged") writeFileSync(join(install, "manifest.json"), JSON.stringify({ schema_version: 1, commit }));
  if (mode === "disagrees") stamp(install, "0.1.0");
  if (mode === "tag disagrees") {
    stamp(install, "2026.12.20-3");
    writeFileSync(join(install, "manifest.json"), JSON.stringify({
      schema_version: 1, commit, release: { tag, compatibility_version: "2026.12.20-3" },
    }));
  }
  expect(await initialize()).toEqual({
    serverInfo: { name: "agent-bridge", version: "unknown" },
    release: { status: "unavailable" },
  });
});
