import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseCliChain,
  configuredOutwardProviderChain,
  interactiveChainKinds,
} from "../../src/providers/selection.js";

describe("shared provider selection", () => {
  it("parses a raw chain string, trimming and dropping empties", () => {
    expect(parseCliChain(" codex , claude ,,antigravity ", {
      allowed: interactiveChainKinds(),
      fallback: ["codex"],
    })).toEqual(["codex", "claude", "antigravity"]);
  });

  it("filters entries not in the allowed set", () => {
    expect(parseCliChain("codex,not-a-cli,claude", {
      allowed: interactiveChainKinds(),
      fallback: ["codex"],
    })).toEqual(["codex", "claude"]);
  });

  it("falls back when the raw chain is unset or yields nothing", () => {
    expect(parseCliChain(undefined, { allowed: interactiveChainKinds(), fallback: ["codex", "claude"] }))
      .toEqual(["codex", "claude"]);
    expect(parseCliChain("bogus", { allowed: interactiveChainKinds(), fallback: ["claude"] }))
      .toEqual(["claude"]);
  });

  it("derives interactive kinds from the registry", () => {
    expect(interactiveChainKinds()).toEqual(["codex", "claude", "antigravity", "grok", "cursor", "opencode", "custom-acp"]);
  });

  it("offers OpenCode explicitly when a workspace key is configured, without modifying the default chain", () => {
    expect(configuredOutwardProviderChain({ INTERACTIVE_CLI_CHAIN: "codex,claude" })).toEqual(["codex", "claude"]);
    expect(configuredOutwardProviderChain({ INTERACTIVE_CLI_CHAIN: "codex,claude", OPENROUTER_API_KEY: "test" })).toEqual(["codex", "claude", "opencode"]);
    expect(configuredOutwardProviderChain({ BRIDGE_PROVIDER_LOCK: "codex", OPENROUTER_API_KEY: "test" })).toEqual(["codex"]);

    const credDir = mkdtempSync(join(tmpdir(), "selection-cred-"));
    try {
      expect(configuredOutwardProviderChain({ INTERACTIVE_CLI_CHAIN: "codex,claude", CREDENTIALS_DIRECTORY: credDir })).toEqual(["codex", "claude"]);
      writeFileSync(join(credDir, "OPENROUTER_API_KEY"), "  \n", "utf8");
      expect(configuredOutwardProviderChain({ INTERACTIVE_CLI_CHAIN: "codex,claude", CREDENTIALS_DIRECTORY: credDir })).toEqual(["codex", "claude"]);
      writeFileSync(join(credDir, "OPENROUTER_API_KEY"), "sk-or-v1-cred\n", "utf8");
      expect(configuredOutwardProviderChain({ INTERACTIVE_CLI_CHAIN: "codex,claude", CREDENTIALS_DIRECTORY: credDir })).toEqual(["codex", "claude", "opencode"]);
      expect(configuredOutwardProviderChain({ BRIDGE_PROVIDER_LOCK: "codex", CREDENTIALS_DIRECTORY: credDir })).toEqual(["codex"]);
    } finally {
      rmSync(credDir, { recursive: true, force: true });
    }
  });
});
