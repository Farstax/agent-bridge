import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { acpSessionConfigIntents } from "../acp/sessionConfig.js";
import { readProviderCredential } from "./runtimeEnvironment.js";
import type { AcpProviderPolicy } from "./acpRuntime.js";
import { assertOpenCodeAcpVersion, resolveOpenCodeAcpCommand } from "./opencodeAcpConfig.js";
import type { ProviderInvocationRequest } from "./types.js";

export const OPENROUTER_KEY_INFO_URL = "https://openrouter.ai/api/v1/key";
const OPENROUTER_KEY_VERIFY_TIMEOUT_MS = 10_000;

export async function verifyOpenRouterApiKey(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const trimmed = apiKey.trim();
  if (!trimmed) throw new Error("OpenRouter authentication required");
  let response: Response;
  try {
    response = await fetchImpl(OPENROUTER_KEY_INFO_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${trimmed}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(OPENROUTER_KEY_VERIFY_TIMEOUT_MS),
    });
  } catch {
    throw new Error("OpenRouter API key verification request failed");
  }
  if (!response.ok) {
    throw new Error(`OpenRouter API key verification failed (HTTP ${response.status})`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("OpenRouter API key verification returned invalid JSON");
  }
  const data = payload && typeof payload === "object" ? (payload as { data?: unknown }).data : null;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("OpenRouter API key verification returned unexpected payload");
  }
}

// OpenCode may run tools without an ACP permission request. Keep native
// hard-deny policy on the consequential tool boundary (Phase 1, #1275).
const isolatedConfigHome = "/opt/agent-bridge/host-components/opencode-acp/empty-config";
const safePolicies = [
  ...["edit:*", "shell:*", "external_directory:*", "subagent:*", "webfetch:*", "websearch:*"]
    .map(resource => ({ action: "tool.use", resource, effect: "deny" })),
  ...["mcp.use", "plugin.use", "skill.use"].map(action => ({ action, resource: "*", effect: "deny" })),
];
const openRouterPolicies = [
  { action: "provider.use", resource: "*", effect: "deny" },
  { action: "provider.use", resource: "openrouter", effect: "allow" },
];

function isPathInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function hasGitBoundary(dir: string): boolean {
  try {
    const stat = lstatSync(join(dir, ".git"));
    return (typeof stat.isDirectory === "function" && stat.isDirectory())
      || (typeof stat.isFile === "function" && stat.isFile());
  } catch {
    return false;
  }
}

/**
 * OPENCODE_DISABLE_PROJECT_CONFIG=1 blocks untrusted repo opencode.json files
 * (which could weaken policies or add plugins/MCPs), but also suppresses
 * OpenCode's automatic project AGENTS.md discovery. Pass only verified
 * regular, non-symlink repository instruction files (AGENTS.md, falling back
 * to CLAUDE.md per directory) strictly within the repo boundary via
 * OPENCODE_CONFIG_CONTENT.instructions.
 */
function discoverRepositoryInstructions(
  cwd: string | undefined,
  env: Record<string, string | undefined>,
): string[] {
  const trimmedCwd = cwd?.trim();
  if (!trimmedCwd) return [];
  const resolvedCwd = safeRealpath(trimmedCwd);
  if (!resolvedCwd) return [];

  const resolvedHome = safeRealpath(env.HOME?.trim() || homedir());
  const searchFloor = resolvedHome && isPathInside(resolvedHome, resolvedCwd) ? resolvedHome : null;

  // Walk upward to locate the nearest git repository root without climbing above HOME.
  let gitRoot: string | null = null;
  let cursor = resolvedCwd;
  while (true) {
    if (hasGitBoundary(cursor)) {
      gitRoot = cursor;
      break;
    }
    if (searchFloor && cursor === searchFloor) break;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const stopDir = gitRoot ?? resolvedCwd;
  const directories: string[] = [];
  let dir = resolvedCwd;
  while (true) {
    directories.push(dir);
    if (dir === stopDir) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  directories.reverse();

  const instructions: string[] = [];
  const seen = new Set<string>();
  for (const current of directories) {
    for (const filename of ["AGENTS.md", "CLAUDE.md"] as const) {
      const candidate = join(current, filename);
      try {
        const stat = lstatSync(candidate);
        if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) continue;
        if (typeof stat.isFile !== "function" || !stat.isFile()) continue;
      } catch {
        continue;
      }
      const resolved = safeRealpath(candidate);
      if (!resolved || !isPathInside(stopDir, resolved) || seen.has(resolved)) continue;
      seen.add(resolved);
      instructions.push(resolved);
      // AGENTS.md takes precedence over CLAUDE.md in the same directory.
      break;
    }
  }
  return instructions;
}

// The pinned native CLI and the hosted writer share this global JSON file.
// Trusted OpenRouter keeps only this registration subset. The provider's
// isolated config remains authoritative for all other settings.
function userMcpServers(home: string): Record<string, unknown> {
  const config = join(home, ".config", "opencode");
  const file = join(config, "opencode.json");
  // A symlinked config directory is not the fixed user-global location.
  try {
    if (!lstatSync(join(home, ".config")).isDirectory() || !lstatSync(config).isDirectory()) return {};
  } catch { return {}; }
  // Do not guess which global file wins when a second native config exists.
  try { lstatSync(join(config, "opencode.jsonc")); return {}; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return {}; }
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return {};
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const servers = parsed?.mcp?.servers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
    const entries: [string, unknown][] = [];
    for (const [name, value] of Object.entries(servers)) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(name) || ["__proto__", "constructor", "prototype"].includes(name) || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const server = value as Record<string, unknown>;
      if (server.disabled !== undefined && server.disabled !== false) continue;
      const common = ["type", "disabled"];
      const allowed = server.type === "local"
        ? [...common, "command", "environment"]
        : server.type === "remote" ? [...common, "url", "oauth", "headers"] : [];
      // Never delete an unsupported field and silently enable a changed server.
      if (!allowed.length || Object.keys(server).some(key => !allowed.includes(key))) continue;
      const strings = (input: unknown, keyPattern: RegExp) => input === undefined ||
        (!!input && typeof input === "object" && !Array.isArray(input) &&
          Object.entries(input).every(([key, item]) => keyPattern.test(key) && typeof item === "string" && !item.includes("\0")));
      if (server.type === "local") {
        if (!Array.isArray(server.command) || !server.command.length ||
            !server.command.every(item => typeof item === "string" && !item.includes("\0")) ||
            !server.command[0].trim() || !strings(server.environment, /^[A-Za-z_][A-Za-z0-9_]*$/)) continue;
      } else {
        if (typeof server.url !== "string" || (server.oauth !== undefined && server.oauth !== false) ||
            !strings(server.headers, /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)) continue;
        try {
          const url = new URL(server.url);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
        } catch { continue; }
      }
      entries.push([name, server]);
    }
    return Object.fromEntries(entries);
  } catch { return {}; }
}

function isolatedConfigEnv(
  root: string,
  policies: readonly { action: string; resource: string; effect: string }[],
  openRouterModel?: string | null,
  instructions?: readonly string[],
  mcpServers?: Record<string, unknown>,
): Record<string, string> {
  const agents = openRouterModel === undefined ? {} : {
    agents: Object.fromEntries(["title", "summary", "compaction"].map(agent => [agent,
      openRouterModel ? { model: openRouterModel } : { disabled: true }])),
  };
  return {
    OPENCODE_CONFIG: "",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      policies,
      ...(openRouterModel ? { model: openRouterModel } : {}),
      ...agents,
      ...(instructions && instructions.length > 0 ? { instructions } : {}),
      ...(mcpServers && Object.keys(mcpServers).length ? { mcp: { servers: mcpServers } } : {}),
    }),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_DIR: join(root, "opencode"),
    XDG_CONFIG_HOME: root,
  };
}

function assertManagedConfigHome(): void {
  // The installer owns this directory; never create it in a Run or trust
  // an arbitrary project/user-supplied config directory as a safety boundary.
  for (const path of [isolatedConfigHome, join(isolatedConfigHome, "opencode")]) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) {
      throw new Error("OpenCode managed configuration directory is not protected");
    }
  }
  if (readdirSync(join(isolatedConfigHome, "opencode")).length) {
    throw new Error("OpenCode managed configuration directory must be empty");
  }
}

function usesOpenRouter(request: ProviderInvocationRequest, env: Record<string, string | undefined>): boolean {
  return request.model?.startsWith("openrouter/") ?? Boolean(readProviderCredential("OPENROUTER_API_KEY", env));
}

export const opencodeAcpPolicy: AcpProviderPolicy = {
  providerId: "opencode",
  registryAgentId: "opencode-v2",
  presentation: { provisionalAnswers: false },
  resolveExecutable: resolveOpenCodeAcpCommand,
  resolveArgs: (_env, entry) => [...(entry.distribution.binary?.["linux-x86_64"]?.args ?? [])],
  validateRuntime: runtime => assertOpenCodeAcpVersion(runtime.executable),
  qualificationEnvKeys: ["OPENCODE_ACP_COMMAND", "OPENROUTER_API_KEY", "XDG_DATA_HOME"],
  buildChildEnv(request, env, cwd): Record<string, string> {
    const openRouter = usesOpenRouter(request, env);
    const safe = request.executionMode === "safe";
    // Explicit native-account selection must suppress both credential sources.
    const nativeAccountEnv = { OPENROUTER_API_KEY: "", CREDENTIALS_DIRECTORY: "" };
    if (!safe && !openRouter) return nativeAccountEnv;
    assertManagedConfigHome();
    const dataHome = join(env.HOME?.trim() || homedir(), ".local", "share", "agent-bridge", "opencode-openrouter");
    const instructions = request.prompt ? discoverRepositoryInstructions(cwd, env) : [];
    return {
      ...isolatedConfigEnv(isolatedConfigHome, [
        ...(safe ? safePolicies : []),
        ...(openRouter ? openRouterPolicies : []),
      ], openRouter ? request.model : undefined, instructions,
      !safe && openRouter && request.prompt && request.toolMode !== "none" && !request.readOnlySideQuestion
        ? userMcpServers(env.HOME?.trim() || homedir()) : undefined),
      OPENCODE_TEST_HOME: env.HOME?.trim() || homedir(),
      // Account data and native sessions remain OpenCode-owned. API-key
      // runs cannot select cached ChatGPT credentials or vice versa.
      ...(openRouter ? {
        XDG_DATA_HOME: dataHome,
        OPENCODE_DB: join(dataHome, "opencode", "opencode.db"),
      } : nativeAccountEnv),
    };
  },
  sessionSettings(request, env) {
    if (usesOpenRouter(request, env)) {
      if (!readProviderCredential("OPENROUTER_API_KEY", env)) throw new Error("OpenRouter authentication required");
      if (request.prompt && !request.model) throw new Error("Select an advertised OpenRouter model before running");
    }
    // An explicit model is authority, never a stale-tolerant preference.
    return { config: acpSessionConfigIntents("opencode", { ...request, modelRequired: Boolean(request.model) }) };
  },
  async verifyApiKey(env) {
    const apiKey = env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) throw new Error("OpenRouter authentication required");
    const command = resolveOpenCodeAcpCommand(env);
    assertOpenCodeAcpVersion(command);
    await verifyOpenRouterApiKey(apiKey);
  },
};
