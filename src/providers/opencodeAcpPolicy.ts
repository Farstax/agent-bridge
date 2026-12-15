import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { acpSessionConfigIntents } from "../acp/sessionConfig.js";
import { runAcpApiKeyProbe } from "./acpAuthProbe.js";
import { readProviderCredential } from "./runtimeEnvironment.js";
import type { AcpProviderPolicy } from "./acpRuntime.js";
import { assertOpenCodeAcpVersion, resolveOpenCodeAcpCommand } from "./opencodeAcpConfig.js";
import type { ProviderInvocationRequest } from "./types.js";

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

function isolatedConfigEnv(root: string, policies: readonly { action: string; resource: string; effect: string }[], openRouterModel?: string | null): Record<string, string> {
  const agents = openRouterModel === undefined ? {} : {
    agents: Object.fromEntries(["title", "summary", "compaction"].map(agent => [agent,
      openRouterModel ? { model: openRouterModel } : { disabled: true }])),
  };
  return {
    OPENCODE_CONFIG: "",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies, ...(openRouterModel ? { model: openRouterModel } : {}), ...agents }),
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
  buildChildEnv(request, env): Record<string, string> {
    const openRouter = usesOpenRouter(request, env);
    const safe = request.executionMode === "safe";
    // Explicit native-account selection must suppress both credential sources.
    const nativeAccountEnv = { OPENROUTER_API_KEY: "", CREDENTIALS_DIRECTORY: "" };
    if (!safe && !openRouter) return nativeAccountEnv;
    assertManagedConfigHome();
    const dataHome = join(env.HOME?.trim() || homedir(), ".local", "share", "agent-bridge", "opencode-openrouter");
    return {
      ...isolatedConfigEnv(isolatedConfigHome, [
        ...(safe ? safePolicies : []),
        ...(openRouter ? openRouterPolicies : []),
      ], openRouter ? request.model : undefined),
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
    if (!env.OPENROUTER_API_KEY?.trim()) throw new Error("OpenRouter authentication required");
    const command = resolveOpenCodeAcpCommand(env);
    assertOpenCodeAcpVersion(command);
    await runAcpApiKeyProbe({
      label: "OpenRouter",
      credentialEnvVar: "OPENROUTER_API_KEY",
      command,
      // Cold opencode ACP startup alone takes ~12s on small hosts; allow free-tier fallbacks.
      timeoutMs: 45_000,
      maxModelAttempts: 3,
      args: ["acp"],
      env,
      selectModel: value => value.startsWith("openrouter/") && value.endsWith(":free"),
      prepareEnv: (root, childEnv) => ({
        ...childEnv,
        ...isolatedConfigEnv(join(root, "config"), [...safePolicies, ...openRouterPolicies], null),
        OPENCODE_TEST_HOME: root,
        XDG_DATA_HOME: join(root, "data"),
        OPENCODE_DB: join(root, "data", "opencode", "opencode.db"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_CACHE_HOME: join(root, "cache"),
      }),
    });
  },
};
