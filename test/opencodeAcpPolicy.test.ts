import { describe, expect, it, vi } from "vitest";
import type { ProviderInvocationRequest } from "../src/providers/types.js";
import { opencodeAcpPolicy } from "../src/providers/opencodeAcpPolicy.js";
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

  it("verifies credentials only through a free OpenRouter model, not paid or other accounts", async () => {
    await opencodeAcpPolicy.verifyApiKey!(env);
    const options = vi.mocked(runAcpApiKeyProbe).mock.calls[0][0];
    expect(options.selectModel!("openrouter/example/model:free")).toBe(true);
    expect(options.selectModel!("openrouter/scaledown/toolcall:free")).toBe(false);
    expect(options.selectModel!("openrouter/example/model")).toBe(false);
    expect(options.selectModel!("openai/example:free")).toBe(false);
    expect(options.selectModel!("openrouter/free")).toBe(false);
    const prepared = options.prepareEnv!("/tmp/probe", { ...env, OPENCODE_DB: "/home/test/native/opencode.db" });
    expect(prepared.XDG_DATA_HOME).toBe("/tmp/probe/data");
    expect(prepared.OPENCODE_DB).toBe("/tmp/probe/data/opencode/opencode.db");
    for (const agent of ["title", "summary", "compaction"]) {
      expect(JSON.parse(prepared.OPENCODE_CONFIG_CONTENT!).agents[agent].disabled).toBe(true);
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
