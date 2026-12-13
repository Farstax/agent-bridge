import { describe, it, expect } from "vitest";
import {
  acpProviderIdForBotName,
  resolveProviderRuntime,
  supportsProvisionalAnswers,
} from "../src/providers/acpRuntime.js";
import {
  getProviderAdapter,
  getProviderAdapters,
  getRouteableProviderAdapters,
  isProviderId,
  assertProviderId,
  PROVIDER_IDS,
  supportsToolFreeMode,
  supportsReadOnlyBtw,
  resolveProviderExecutable,
} from "../src/providers/registry.js";
import type { ProviderId } from "../src/providers/types.js";
import { getLockedAcpRegistryEntry } from "../src/providers/acpRegistry.js";

describe("provider registry", () => {
  it("exports the canonical provider ids", () => {
    expect(PROVIDER_IDS).toEqual(["codex", "claude", "agy", "grok", "cursor", "opencode"]);
  });

  it("returns all adapters in stable order", () => {
    const adapters = getProviderAdapters();
    expect(adapters.map((a) => a.id)).toEqual(["codex", "claude", "agy", "grok", "cursor", "opencode"]);
  });

  it("returns all routeable adapters in stable order", () => {
    const adapters = getRouteableProviderAdapters();
    expect(adapters.map((a) => a.id)).toEqual(["codex", "claude", "agy", "grok", "cursor", "opencode", "custom-acp"]);
  });

  it("returns the codex adapter", () => {
    const adapter = getProviderAdapter("codex");
    expect(adapter.id).toBe("codex");
    expect(adapter.displayName).toBe("Codex");
    expect(adapter.executable).toBeUndefined();
    expect(adapter.defaultArgs).toBeUndefined();
    expect(adapter.versionArgs).toBeUndefined();
    expect(adapter.capabilities.interactive).toBe(true);
    expect(adapter.capabilities.toolFree).toBeUndefined();
  });

  it("returns the claude adapter", () => {
    const adapter = getProviderAdapter("claude");
    expect(adapter.id).toBe("claude");
    expect(adapter.displayName).toBe("Claude Code");
    expect(adapter.executable).toBeUndefined();
    expect(adapter.defaultArgs).toBeUndefined();
    expect(adapter.versionArgs).toBeUndefined();
    expect(adapter.capabilities.toolFree).toBeUndefined();
  });

  it("returns the agy adapter", () => {
    const adapter = getProviderAdapter("agy");
    expect(adapter.id).toBe("agy");
    expect(adapter.displayName).toBe("Antigravity");
    expect(adapter.executable).toBeUndefined();
    expect(adapter.defaultArgs).toBeUndefined();
    expect(adapter.versionArgs).toBeUndefined();
    expect(adapter.capabilities.toolFree).toBeUndefined();
  });

  it("resolves ACP launch metadata for every migrated provider generically, not from provider-name branches", () => {
    expect(getProviderAdapter("grok")).toMatchObject({
      id: "grok",
      displayName: "Grok Build",
    });
    expect(getProviderAdapter("grok").executable).toBeUndefined();
    expect(getProviderAdapter("cursor")).toMatchObject({
      id: "cursor",
      displayName: "Cursor",
    });
    expect(getProviderAdapter("cursor").executable).toBeUndefined();
    expect(resolveProviderRuntime("agy", { AGY_ACP_COMMAND: "/opt/agy/agy" })).toMatchObject({
      transport: "acp-stdio",
      executable: "/opt/agy/agy",
      args: ["acp"],
    });
    expect(resolveProviderRuntime("grok", {
      GROK_ACP_COMMAND: "/opt/xai/bin/grok",
      GROK_ACP_ARGS: "agent stdio",
    })).toMatchObject({
      transport: "acp-stdio",
      executable: "/opt/xai/bin/grok",
      args: ["agent", "stdio"],
    });
    expect(resolveProviderRuntime("cursor", {
      CURSOR_ACP_COMMAND: "/opt/cursor/bin/cursor-agent",
      CURSOR_ACP_ARGS: "acp",
    })).toMatchObject({
      transport: "acp-stdio",
      executable: "/opt/cursor/bin/cursor-agent",
      args: ["acp"],
    });
  });

  it("routes OpenCode through the release-locked ACP provider without introducing an OpenRouter runtime", () => {
    const provider = assertProviderId("opencode");
    expect(isProviderId("openrouter")).toBe(false);
    expect(getProviderAdapter(provider)).toMatchObject({
      id: "opencode",
      displayName: "OpenCode",
      capabilities: { interactive: true },
    });
    expect(acpProviderIdForBotName("opencode")).toBe("opencode");
    expect(getLockedAcpRegistryEntry(provider)).toMatchObject({
      id: "opencode-v2",
      version: "2.3.2",
      distribution: {
        binary: {
          "linux-x86_64": {
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            args: ["acp"],
          },
        },
      },
    });
    expect(resolveProviderRuntime("opencode", {}).executable).toBe("/usr/local/bin/opencode");
    expect(resolveProviderRuntime("opencode", { OPENCODE_ACP_COMMAND: "opencode" }).executable).toBe("/usr/local/bin/opencode");
    expect(resolveProviderRuntime("opencode", { OPENCODE_ACP_COMMAND: "/opt/staged/opencode" }).executable).toBe("/opt/staged/opencode");
    expect(getLockedAcpRegistryEntry(provider)?.distribution.binary?.["linux-aarch64"]).toMatchObject({
      archive: "https://opencode.ai/files/bin/2.3.2/opencode-linux-arm64.tar.gz",
      sha256: "9d10185acdb72336e086e699ca363a6065f410fd3c1caed0dc8046e95ac06ccb",
      cmd: "./opencode", args: ["acp"],
    });
    expect(supportsReadOnlyBtw("opencode")).toBe(false);
    expect(supportsToolFreeMode("opencode")).toBe(false);
  });

  it("validates known provider ids", () => {
    expect(isProviderId("codex")).toBe(true);
    expect(isProviderId("claude")).toBe(true);
    expect(isProviderId("agy")).toBe(true);
    expect(isProviderId("grok")).toBe(true);
    expect(isProviderId("cursor")).toBe(true);
    expect(isProviderId("custom-acp")).toBe(true);
    expect(isProviderId("not-a-provider")).toBe(false);
    expect(isProviderId("")).toBe(false);
  });

  it("asserts known provider ids", () => {
    expect(assertProviderId("codex")).toBe("codex");
    expect(assertProviderId("agy")).toBe("agy");
    expect(assertProviderId("custom-acp")).toBe("custom-acp");
  });

  it("throws for unknown provider ids", () => {
    expect(() => assertProviderId("not-a-provider")).toThrow("Unknown provider id");
    expect(() => assertProviderId("")).toThrow("Unknown provider id");
  });

  it("rejects unknown provider ids when looked up directly", () => {
    expect(() => getProviderAdapter("not-a-provider" as ProviderId)).toThrow();
  });

  it("reports Codex ACP as not supporting strict tool-free execution", () => {
    expect(supportsToolFreeMode("codex")).toBe(false);
    expect(supportsToolFreeMode("claude")).toBe(true);
    expect(supportsToolFreeMode("custom-acp")).toBe(false);
  });

  it("qualifies only explicitly opted-in documented read-only side modes, not tool-free mode", () => {
    for (const provider of ["codex", "cursor", "claude"]) expect(supportsReadOnlyBtw(provider)).toBe(true);
    for (const provider of ["grok", "antigravity", "agy", "custom-acp", "missing"]) expect(supportsReadOnlyBtw(provider)).toBe(false);
    expect(supportsToolFreeMode("codex")).toBe(false);
    expect(supportsToolFreeMode("claude")).toBe(true);
  });

  it("derives provisional-answer eligibility from the resolved ACP presentation policy, not a provider-name branch", () => {
    expect(supportsProvisionalAnswers("codex")).toBe(true);
    expect(supportsProvisionalAnswers("claude")).toBe(true);
    expect(supportsProvisionalAnswers("antigravity")).toBe(true);
    expect(supportsProvisionalAnswers("cursor")).toBe(true);
    expect(supportsProvisionalAnswers("custom-acp", { CUSTOM_ACP_COMMAND: "/bin/custom" })).toBe(false);
    expect(supportsProvisionalAnswers("not-a-bot-kind")).toBe(false);
  });

  it("resolves the ACP-backed provider id behind a bot kind generically for session-binding routing", () => {
    expect(acpProviderIdForBotName("codex")).toBe("codex");
    expect(acpProviderIdForBotName("claude")).toBe("claude");
    expect(acpProviderIdForBotName("antigravity")).toBe("agy");
    expect(acpProviderIdForBotName("cursor")).toBe("cursor");
    expect(acpProviderIdForBotName("custom-acp", { CUSTOM_ACP_COMMAND: "/bin/custom" })).toBe("custom-acp");
    expect(acpProviderIdForBotName("not-a-bot-kind")).toBeNull();
  });

  it("resolves the bundled or explicitly configured Codex ACP command", () => {
    expect(resolveProviderExecutable("codex", { BRIDGE_CURRENT_RELEASE_DIR: "/opt/agent-bridge" }))
      .toBe("/opt/agent-bridge/node_modules/.bin/codex-acp");
    expect(resolveProviderExecutable("codex", { CODEX_ACP_COMMAND: "/trusted/codex-acp" }))
      .toBe("/trusted/codex-acp");
  });

  it("resolves the bundled or explicitly configured Claude ACP command", () => {
    expect(resolveProviderExecutable("claude", { BRIDGE_CURRENT_RELEASE_DIR: "/opt/agent-bridge" }))
      .toBe("/opt/agent-bridge/node_modules/.bin/claude-agent-acp");
    expect(resolveProviderExecutable("claude", { CLAUDE_ACP_COMMAND: "/trusted/claude-agent-acp" }))
      .toBe("/trusted/claude-agent-acp");
  });

  it("exposes fallback metadata", () => {
    const codex = getProviderAdapter("codex");
    expect(typeof codex.capabilities.fallbackTarget).toBe("boolean");
    expect(getProviderAdapter("grok").capabilities.fallbackTarget).toBe(true);
    expect(getProviderAdapter("custom-acp").capabilities.fallbackTarget).toBe(true);
  });
});
