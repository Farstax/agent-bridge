import { describe, expect, it, vi } from "vitest";
import type { ProviderInvocationRequest } from "../src/providers/types.js";
import { OPENROUTER_KEY_INFO_URL, opencodeAcpPolicy, verifyOpenRouterApiKey } from "../src/providers/opencodeAcpPolicy.js";
import { assertOpenCodeAcpVersion } from "../src/providers/opencodeAcpConfig.js";
import { runAcpApiKeyProbe } from "../src/providers/acpAuthProbe.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearProviderApiKeyVerificationCache, filterProviderCredentialEnv, verifyProviderApiKey } from "../src/providers/apiKeyAuth.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: vi.fn((path: Parameters<typeof actual.lstatSync>[0]) => {
      if (String(path).startsWith("/opt/agent-bridge/host-components/opencode-acp/empty-config")) {
        return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, uid: 0, mode: 0o755 } as ReturnType<typeof actual.lstatSync>;
      }
      return actual.lstatSync(path);
    }),
    readdirSync: vi.fn((path: Parameters<typeof actual.readdirSync>[0]) => {
      if (String(path).startsWith("/opt/agent-bridge/host-components/opencode-acp/empty-config")) {
        return [] as unknown as ReturnType<typeof actual.readdirSync>;
      }
      return actual.readdirSync(path);
    }),
  };
});
vi.mock("../src/providers/opencodeAcpConfig.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/providers/opencodeAcpConfig.js")>(),
  resolveOpenCodeAcpCommand: () => "/managed/opencode",
  assertOpenCodeAcpVersion: vi.fn(),
}));
vi.mock("../src/providers/acpAuthProbe.js", () => ({ runAcpApiKeyProbe: vi.fn(async () => {}) }));

const request: ProviderInvocationRequest = {
  prompt: "Read the repository", sessionId: null, command: "/managed/opencode",
  model: "openrouter/example/model:free", executionMode: "safe",
  outputFormat: null, soulContext: null, attachments: [], outputDir: null,
  effort: null, toolMode: "default",
};
const env = { HOME: "/home/test", OPENROUTER_API_KEY: "test-key" };

describe("OpenCode ACP policy", () => {
  it("isolates native config and account state, enforcing safe-mode denial", () => {
    const child = opencodeAcpPolicy.buildChildEnv!(request, env);
    expect(child.OPENCODE_CONFIG).toBe("");
    expect(child.OPENCODE_TEST_HOME).toBe("/home/test");
    expect(child.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(child.XDG_CONFIG_HOME).toContain("empty-config");
    expect(child.XDG_DATA_HOME).toBe("/home/test/.local/share/agent-bridge/opencode-openrouter");
    const { policies } = JSON.parse(child.OPENCODE_CONFIG_CONTENT);
    for (const resource of ["edit:*", "shell:*", "external_directory:*", "subagent:*"]) {
      expect(policies).toContainEqual({ action: "tool.use", effect: "deny", resource });
    }
    for (const action of ["mcp.use", "plugin.use", "skill.use"]) {
      expect(policies).toContainEqual({ action, effect: "deny", resource: "*" });
    }
    expect(policies.slice(-2)).toEqual([
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "openrouter", effect: "allow" },
    ]);
  });

  it("preserves trusted tool authority and native ChatGPT credentials separately", () => {
    const trusted = opencodeAcpPolicy.buildChildEnv!({ ...request, executionMode: "trusted" }, env);
    expect(JSON.parse(trusted.OPENCODE_CONFIG_CONTENT).policies).toHaveLength(2);
    expect(opencodeAcpPolicy.buildChildEnv!({ ...request, model: "openai/gpt", executionMode: "trusted" }, env))
      .toEqual({ OPENROUTER_API_KEY: "", CREDENTIALS_DIRECTORY: "" });
  });

  it("projects only supported user-global MCP registrations into trusted OpenRouter prompts", () => {
    const home = mkdtempSync(join(tmpdir(), "opencode-mcp-"));
    try {
      const global = join(home, ".config", "opencode");
      const project = join(home, "project");
      const alternate = join(home, "alternate", "opencode");
      for (const path of [global, project, alternate]) mkdirSync(path, { recursive: true });
      const local = { type: "local", command: ["node", "/usr/local/bin/agent-bridge-mcp-adapter.cjs", "--socket", "/run/agent-bridge/managed-mcp/conn_test.sock"] };
      const owned = { type: "local", command: ["node", "server.js"], environment: { LOG_LEVEL: "info" } };
      const remote = { type: "remote", url: "https://example.test/mcp", oauth: false, headers: { "X-Test": "fixture" } };
      const configPath = join(global, "opencode.json");
      writeFileSync(configPath, JSON.stringify({
        providers: { openai: {} }, plugins: ["unwanted"], policies: [{ action: "provider.use", resource: "*", effect: "allow" }],
        mcp: { servers: { local, owned, remote,
          off: { ...local, disabled: true },
          malformed: { type: "local", command: ["", 1] },
          badUrl: { type: "remote", url: "file:///tmp/mcp" },
          credentialUrl: { type: "remote", url: "https://user:password@example.test/mcp" },
          invalidEnv: { ...owned, environment: { LOG_LEVEL: 1 } },
          invalidHeader: { ...remote, headers: { Bad: false } },
          override: { ...remote, policies: [] },
        }, timeout: { catalog: 1 } },
      }));
      writeFileSync(join(project, "opencode.json"), JSON.stringify({ mcp: { servers: { project: remote } } }));
      writeFileSync(join(alternate, "opencode.json"), JSON.stringify({ mcp: { servers: { alternate: remote } } }));
      const localEnv = { ...env, HOME: home, XDG_CONFIG_HOME: join(home, "alternate") };
      const trustedRequest = { ...request, executionMode: "trusted" as const };
      const child = opencodeAcpPolicy.buildChildEnv!(trustedRequest, localEnv, project);
      const config = JSON.parse(child.OPENCODE_CONFIG_CONTENT);
      expect(config.mcp).toEqual({ servers: { local, owned, remote } });
      expect(config.policies).toEqual([
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "openrouter", effect: "allow" },
      ]);
      expect(config.providers).toBeUndefined();
      expect(config.plugins).toBeUndefined();
      expect(child.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(child.XDG_CONFIG_HOME).toContain("empty-config");
      const safe = JSON.parse(opencodeAcpPolicy.buildChildEnv!(request, localEnv, project).OPENCODE_CONFIG_CONTENT);
      expect(safe.mcp).toBeUndefined();
      expect(safe.policies).toContainEqual({ action: "mcp.use", resource: "*", effect: "deny" });
      for (const blocked of [{ toolMode: "none" as const }, { readOnlySideQuestion: true }]) {
        expect(JSON.parse(opencodeAcpPolicy.buildChildEnv!({ ...trustedRequest, ...blocked }, localEnv, project).OPENCODE_CONFIG_CONTENT).mcp).toBeUndefined();
      }
      const discovery = JSON.parse(opencodeAcpPolicy.buildChildEnv!({ ...trustedRequest, prompt: "" }, localEnv, project).OPENCODE_CONFIG_CONTENT);
      expect(discovery.mcp).toBeUndefined();
      expect(opencodeAcpPolicy.buildChildEnv!({ ...trustedRequest, model: "openai/gpt" }, localEnv, project))
        .toEqual({ OPENROUTER_API_KEY: "", CREDENTIALS_DIRECTORY: "" });
      // Do not guess the effective global registration if two config formats exist.
      writeFileSync(join(global, "opencode.jsonc"), '{"mcp":{"servers":{"local":{"disabled":true}}}}');
      expect(JSON.parse(opencodeAcpPolicy.buildChildEnv!(trustedRequest, localEnv, project).OPENCODE_CONFIG_CONTENT).mcp).toBeUndefined();
      rmSync(join(global, "opencode.jsonc"));
      // Fresh turns must observe removal, not retain a cached registration.
      writeFileSync(configPath, "{}");
      expect(JSON.parse(opencodeAcpPolicy.buildChildEnv!(trustedRequest, localEnv, project).OPENCODE_CONFIG_CONTENT).mcp).toBeUndefined();
      writeFileSync(configPath, "{malformed");
      expect(JSON.parse(opencodeAcpPolicy.buildChildEnv!(trustedRequest, localEnv, project).OPENCODE_CONFIG_CONTENT).mcp).toBeUndefined();
      rmSync(global, { recursive: true });
      symlinkSync(project, global, "dir");
      expect(JSON.parse(opencodeAcpPolicy.buildChildEnv!(trustedRequest, localEnv, project).OPENCODE_CONFIG_CONTENT).mcp).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("isolates the OpenRouter database even when the native account uses OPENCODE_DB", () => {
    const nativeDb = "/home/test/native/opencode.db";
    const child = opencodeAcpPolicy.buildChildEnv!(request, { ...env, OPENCODE_DB: nativeDb });
    expect(child.OPENCODE_DB).toBe("/home/test/.local/share/agent-bridge/opencode-openrouter/opencode/opencode.db");
    expect(child.OPENCODE_DB).not.toBe(nativeDb);
  });

  it("pins native auxiliary requests to the same explicitly authorized OpenRouter model", () => {
    for (const model of [request.model!, "openrouter/example/paid-model"]) {
      const child = opencodeAcpPolicy.buildChildEnv!({ ...request, model, executionMode: "trusted" }, env);
      const config = JSON.parse(child.OPENCODE_CONFIG_CONTENT);
      expect(config.model).toBe(model);
      for (const agent of ["title", "summary", "compaction"]) {
        expect(config.agents[agent].model).toBe(model);
      }
    }
  });

  it("requires explicit advertised model selection for OpenRouter prompts", () => {
    expect(() => opencodeAcpPolicy.sessionSettings!(request, {})).toThrow(/authentication required/);
    expect(() => opencodeAcpPolicy.sessionSettings!({ ...request, model: null }, env)).toThrow(/Select an advertised/);
    expect(opencodeAcpPolicy.sessionSettings!(request, env).config).toContainEqual(expect.objectContaining({
      category: "model", explicitValue: request.model, required: true,
    }));
    expect(() => opencodeAcpPolicy.sessionSettings!({ ...request, prompt: "", model: null }, env)).not.toThrow();
  });

  it("uses a systemd credential for model discovery and explicit OpenRouter runs without leaking it into a native account", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-credential-"));
    try {
      writeFileSync(join(root, "OPENROUTER_API_KEY"), "file-candidate");
      const fileEnv = { HOME: "/home/test", CREDENTIALS_DIRECTORY: root, OPENROUTER_API_KEY: "" };
      const discovery = { ...request, prompt: "", model: null };
      const discoveryEnv = opencodeAcpPolicy.buildChildEnv!(discovery, fileEnv);
      expect(discoveryEnv.OPENCODE_DB).toContain("opencode-openrouter");
      expect(JSON.parse(discoveryEnv.OPENCODE_CONFIG_CONTENT).agents.title.disabled).toBe(true);
      expect(() => opencodeAcpPolicy.sessionSettings!({ ...request, model: null }, fileEnv)).toThrow(/Select an advertised/);
      expect(opencodeAcpPolicy.sessionSettings!(request, fileEnv).config).toContainEqual(expect.objectContaining({
        category: "model", explicitValue: request.model, required: true,
      }));
      expect(await verifyProviderApiKey("opencode", { env: fileEnv, acpProbe: async () => {} })).toBe(true);
      const openRouterEnv = opencodeAcpPolicy.buildChildEnv!(request, fileEnv);
      expect(filterProviderCredentialEnv("opencode", { ...fileEnv, ...openRouterEnv }).OPENROUTER_API_KEY).toBe("file-candidate");
      const nativeEnv = opencodeAcpPolicy.buildChildEnv!({ ...request, executionMode: "trusted", model: "openai/gpt" }, fileEnv);
      const child = filterProviderCredentialEnv("opencode", { ...fileEnv, ...nativeEnv });
      expect(child.OPENROUTER_API_KEY).toBeUndefined();
      expect(child.CREDENTIALS_DIRECTORY).toBeUndefined();
    } finally {
      clearProviderApiKeyVerificationCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies OpenRouter keys via GET /api/v1/key after checking the managed OpenCode version without invoking a model", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: { label: "sk-or-...", is_free_tier: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      await opencodeAcpPolicy.verifyApiKey!(env);
      expect(assertOpenCodeAcpVersion).toHaveBeenCalledWith("/managed/opencode");
      expect(runAcpApiKeyProbe).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe(OPENROUTER_KEY_INFO_URL);
      expect(init).toMatchObject({
        method: "GET",
        redirect: "error",
        headers: { Authorization: "Bearer test-key", Accept: "application/json" },
      });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("fails closed before network calls when OpenCode version check fails or key is blank", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      await expect(opencodeAcpPolicy.verifyApiKey!({ HOME: "/home/test", OPENROUTER_API_KEY: "   " }))
        .rejects.toThrow(/authentication required/);
      vi.mocked(assertOpenCodeAcpVersion).mockImplementationOnce(() => { throw new Error("opencode too old"); });
      await expect(opencodeAcpPolicy.verifyApiKey!(env)).rejects.toThrow(/opencode too old/);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("rejects non-OK responses, network failures, and malformed payloads without leaking the key", async () => {
    const secret = "sk-or-v1-SENTINEL_SECRET_KEY";
    const cases: Array<typeof fetch> = [
      async () => new Response(`{"error":"invalid ${secret}"}`, { status: 401 }),
      async () => new Response("forbidden", { status: 403 }),
      async () => new Response("error", { status: 500 }),
      async () => { throw new Error(`socket failure ${secret}`); },
      async () => new Response("not json", { status: 200 }),
      async () => new Response(JSON.stringify({ data: null }), { status: 200 }),
      async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    ];
    for (const fetchImpl of cases) {
      const error = await verifyOpenRouterApiKey(secret, fetchImpl).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("loads verified regular-file repository instructions up to git root while keeping project config disabled and rejecting symlinks", () => {
    const outer = mkdtempSync(join(tmpdir(), "opencode-repo-instr-"));
    try {
      const secretOutside = join(outer, "outside-secret.md");
      writeFileSync(secretOutside, "TOP_SECRET");
      const repoRoot = join(outer, "repo");
      const nested = join(repoRoot, "packages", "app");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(repoRoot, "AGENTS.md"), "# root agents\n");
      writeFileSync(join(repoRoot, "CLAUDE.md"), "# root claude\n");
      writeFileSync(join(repoRoot, "packages", "CLAUDE.md"), "# packages claude\n");
      symlinkSync(secretOutside, join(nested, "AGENTS.md"));
      writeFileSync(join(nested, "CLAUDE.md"), "# nested claude\n");

      const child = opencodeAcpPolicy.buildChildEnv!(request, env, nested);
      expect(child.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      const config = JSON.parse(child.OPENCODE_CONFIG_CONTENT);
      // Root AGENTS.md wins over root CLAUDE.md; symlinked nested AGENTS.md is skipped in favor of regular nested CLAUDE.md.
      expect(config.instructions).toEqual([
        realpathSync(join(repoRoot, "AGENTS.md")),
        realpathSync(join(repoRoot, "packages", "CLAUDE.md")),
        realpathSync(join(nested, "CLAUDE.md")),
      ]);

      // Discovery calls (empty prompt) do not inject repository instructions.
      const discovery = opencodeAcpPolicy.buildChildEnv!({ ...request, prompt: "", model: null }, env, nested);
      expect(JSON.parse(discovery.OPENCODE_CONFIG_CONTENT).instructions).toBeUndefined();
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});
