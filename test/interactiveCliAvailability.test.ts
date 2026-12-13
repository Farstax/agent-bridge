import { describe, expect, it } from "vitest";
import {
  buildCliKeyboard,
  buildCliStatusText,
  getSelectableCliKinds,
  resolveAvailableCliPreference,
  type CliKind,
} from "../src/interactiveBot.js";
import { getAvailableCliKinds, resolveInteractiveCliAuthPaths } from "../src/interactiveCliAuth.js";
import type { ProviderId } from "../src/providers/types.js";

describe("interactive CLI availability filtering", () => {
  it("filters the switch keyboard to available CLIs", () => {
    const available = new Set<CliKind>(["claude"]);
    const keyboard = buildCliKeyboard("codex", available);
    const buttons = keyboard.inline_keyboard.flat();

    expect(buttons.map((button) => button.callback_data)).toEqual(["cli:claude"]);
    expect(buttons.find((button) => button.text.includes("✓"))?.text).toContain("claude");
  });

  it("filters status text to available CLIs", () => {
    const available = new Set<CliKind>(["claude"]);
    const text = buildCliStatusText("codex", available);

    expect(text).toContain("Active CLI: **claude**");
    expect(text).toContain("Available: claude");
    expect(text).not.toContain("Available: codex");
    expect(text).not.toContain("antigravity");
  });

  it("does not treat Codex as available when ACP is selected and only the legacy executable exists", () => {
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir: "/home/tester",
      exists: () => true,
      commandExists: (command) => command === "codex" || command === "/opt/codex/bin/codex",
      env: {
        CODEX_ACP_COMMAND: "/missing/codex-acp",
      },
      failedProviders: new Set(),
    });
    expect(available.has("codex")).toBe(false);
  });

  it("treats Codex as available when ACP is selected and the adapter exists", () => {
    const adapter = "/opt/agent-bridge/releases/current/node_modules/.bin/codex-acp";
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir: "/home/tester",
      exists: () => true,
      commandExists: (command) => command === adapter,
      env: {
        CODEX_ACP_COMMAND: adapter,
      },
      failedProviders: new Set(),
    });
    expect(available.has("codex")).toBe(true);
  });

  it("does not keep unavailable providers when no runtime check passes", () => {
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir: "/tmp/no-creds",
      exists: () => false,
      commandExists: () => false,
    });

    expect(available).toEqual(new Set<CliKind>());
    expect(getSelectableCliKinds(available)).toEqual([]);
    expect(resolveAvailableCliPreference("codex", available)).toBeNull();
    expect(buildCliKeyboard("codex", available).inline_keyboard).toEqual([]);
    expect(buildCliStatusText("codex", available)).toContain("Available: none");
  });

  it("detects provider credential files when the runtimes exist", () => {
    const homeDir = "/home/tester";
    const paths = resolveInteractiveCliAuthPaths(homeDir);
    const existing = new Set([paths.codex, paths.claude]);
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir,
      exists: (path) => existing.has(path),
      commandExists: () => true,
    });

    expect(available).toEqual(new Set<CliKind>(["codex", "claude", "antigravity"]));
    expect(paths.codex).toBe("/home/tester/.codex/auth.json");
    expect(paths.claude).toBe("/home/tester/.claude/.credentials.json");
    expect(paths.antigravity).toEqual([
      "/home/tester/.gemini/oauth_creds.json",
    ]);
  });

  it("permits the installed official Agy CLI to use its native credential store", () => {
    const homeDir = "/home/tester";
    const paths = resolveInteractiveCliAuthPaths(homeDir);
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir,
      exists: (path) => path === paths.antigravity[0],
      commandExists: () => true,
    });

    expect(available).toEqual(new Set<CliKind>(["antigravity"]));
  });

  it("honors GEMINI_HOME for the Agy ACP credential owner", () => {
    const homeDir = "/home/tester";
    const env = { GEMINI_HOME: "/srv/gemini" };
    const paths = resolveInteractiveCliAuthPaths(homeDir, env);
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir,
      env,
      exists: (path) => path === paths.antigravity[0],
      commandExists: () => true,
      failedProviders: new Set(),
    });

    expect(paths.antigravity).toEqual([
      "/srv/gemini/oauth_creds.json",
    ]);
    expect(available).toEqual(new Set<CliKind>(["antigravity"]));
  });

  it("does not require or inspect retired ACP auth files to start the official CLI", () => {
    const legacyPaths = new Set([
      "/home/tester/.gemini/antigravity-cli/antigravity-oauth-token",
      "/home/tester/.gemini/oauth_creds.json",
    ]);
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir: "/home/tester",
      env: {},
      exists: (path) => legacyPaths.has(path),
      commandExists: () => true,
      failedProviders: new Set(),
      verifyApiKey: () => false,
    });

    expect(available.has("antigravity")).toBe(true);
  });

  it("treats authenticated Grok as available without qualification evidence when the runtime exists", () => {
    const homeDir = "/home/tester";
    const paths = resolveInteractiveCliAuthPaths(homeDir);
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => false,
      homeDir,
      exists: (path) => path === paths.grok[0],
      commandExists: () => true,
      failedProviders: new Set(),
    });

    expect(paths.grok).toEqual([
      "/home/tester/.grok/auth.json",
    ]);
    expect(available).toEqual(new Set<CliKind>(["grok"]));
    expect(getSelectableCliKinds()).not.toContain("grok");
    expect(getSelectableCliKinds(available)).toEqual(["grok"]);
  });

  it("suppresses authenticated Grok after an explicit runtime exclusion", () => {
    const homeDir = "/home/tester";
    const paths = resolveInteractiveCliAuthPaths(homeDir);
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => false,
      homeDir,
      exists: (path) => path === paths.grok[0],
      commandExists: () => true,
      failedProviders: new Set(["grok"]),
    });

    expect(available).toEqual(new Set<CliKind>());
  });

  it.each([
    ["codex", "codex", "CODEX_API_KEY"],
    ["claude", "claude", "ANTHROPIC_API_KEY"],
    ["agy", "antigravity", "GEMINI_API_KEY"],
    ["grok", "grok", "XAI_API_KEY"],
    ["cursor", "cursor", "CURSOR_API_KEY"],
    ["opencode", "opencode", "OPENROUTER_API_KEY"],
  ] as const)("accepts only a verified %s API key when its runtime exists", (provider, cliKind, envVar) => {
    const env = { [envVar]: `candidate-${provider}-key` };
    const verified = getAvailableCliKinds({
      agyRuntimeReady: () => provider === "agy",
      homeDir: "/home/tester",
      exists: () => false,
      commandExists: () => true,
      failedProviders: new Set(),
      env,
      verifyApiKey: (candidate: ProviderId) => candidate === provider,
    });
    const rejected = getAvailableCliKinds({
      agyRuntimeReady: () => provider === "agy",
      homeDir: "/home/tester",
      exists: () => false,
      commandExists: () => true,
      failedProviders: new Set(),
      env,
      verifyApiKey: () => false,
    });

    expect(verified).toEqual(new Set<CliKind>([cliKind]));
    expect(rejected).toEqual(provider === "agy" ? new Set<CliKind>(["antigravity"]) : new Set<CliKind>());
  });

  it.each([
    ["codex", "CODEX_API_KEY"],
    ["claude", "ANTHROPIC_API_KEY"],
    ["agy", "GEMINI_API_KEY"],
    ["grok", "XAI_API_KEY"],
    ["cursor", "CURSOR_API_KEY"],
    ["opencode", "OPENROUTER_API_KEY"],
  ] as const)("does not advertise %s from a verified API key when its executable is missing", (provider, envVar) => {
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir: "/home/tester",
      exists: () => false,
      commandExists: () => false,
      failedProviders: new Set(),
      env: { [envVar]: `candidate-${provider}-key` },
      verifyApiKey: (candidate: ProviderId) => candidate === provider,
    });

    expect(available).toEqual(new Set<CliKind>());
  });

  it("does not advertise other executable providers without valid authentication", () => {
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => false,
      homeDir: "/home/tester",
      exists: () => false,
      commandExists: () => true,
      failedProviders: new Set(),
      env: {},
      verifyApiKey: () => false,
    });

    expect(available).toEqual(new Set<CliKind>());
  });

  it("uses the configured provider command as the executable availability contract", () => {
    const homeDir = "/home/tester";
    const paths = resolveInteractiveCliAuthPaths(homeDir);
    const commands = {
      codex: "/runtime/codex-custom",
      claude: "/runtime/claude-custom",
      agy: "/runtime/agy-custom",
      grok: "/runtime/grok-custom",
      cursor: "/runtime/cursor-custom",
      opencode: "/runtime/opencode-custom",
    } as const;
    const seen: string[] = [];
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir,
      exists: (path) => [paths.codex, paths.claude, paths.antigravity[0], paths.grok[0], paths.cursor[0], paths.opencode].includes(path),
      commandExists: (command) => {
        seen.push(command);
        return true;
      },
      failedProviders: new Set(),
      env: {
        CODEX_ACP_COMMAND: commands.codex,
        CLAUDE_ACP_COMMAND: commands.claude,
        AGY_ACP_COMMAND: commands.agy,
        GROK_ACP_COMMAND: commands.grok,
        CURSOR_ACP_COMMAND: commands.cursor,
        OPENCODE_ACP_COMMAND: commands.opencode,
      },
    });

    expect(available).toEqual(new Set<CliKind>(["codex", "claude", "antigravity", "grok", "cursor", "opencode"]));
    expect(new Set(seen)).toEqual(new Set(Object.values(commands)));
  });

  it.each([
    ["codex", "codex", "/runtime/codex-custom"],
    ["claude", "claude", "/runtime/claude-custom"],
    ["agy", "antigravity", "/runtime/agy-custom"],
    ["grok", "grok", "/runtime/grok-custom"],
    ["cursor", "cursor", "/runtime/cursor-custom"],
  ] as const)("requires the executable for authenticated %s", (provider, cliKind, missingCommand) => {
    const homeDir = "/home/tester";
    const paths = resolveInteractiveCliAuthPaths(homeDir);
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir,
      exists: (path) => [paths.codex, paths.claude, paths.antigravity[0], paths.grok[0], paths.cursor[0]].includes(path),
      commandExists: (command) => command !== missingCommand,
      failedProviders: new Set(),
      env: {
        CODEX_ACP_COMMAND: "/runtime/codex-custom",
        CLAUDE_ACP_COMMAND: "/runtime/claude-custom",
        AGY_ACP_COMMAND: "/runtime/agy-custom",
        GROK_ACP_COMMAND: "/runtime/grok-custom",
        CURSOR_ACP_COMMAND: "/runtime/cursor-custom",
      },
    });

    expect(available.has(cliKind as CliKind)).toBe(false);
    expect(available.size).toBe(4);
    expect(provider).toBeTruthy();
  });

  it.each([
    ["codex", "CODEX_API_KEY"],
    ["claude", "ANTHROPIC_API_KEY"],
    ["agy", "GEMINI_API_KEY"],
    ["grok", "XAI_API_KEY"],
  ] as const)("keeps an authenticated %s account available when its optional key is invalid", (provider, envVar) => {
    const homeDir = "/home/tester";
    const paths = resolveInteractiveCliAuthPaths(homeDir);
    const accountPaths = provider === "codex"
      ? [paths.codex]
      : provider === "claude"
        ? [paths.claude]
        : provider === "agy"
          ? [paths.antigravity[0]]
          : [paths.grok[0]];
    const expected = provider === "agy" ? "antigravity" : provider;
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => true,
      homeDir,
      exists: (path) => accountPaths.includes(path),
      commandExists: () => true,
      failedProviders: new Set(),
      env: { [envVar]: `invalid-${provider}-key` },
      verifyApiKey: () => false,
    });

    expect(available.has(expected as CliKind)).toBe(true);
  });

  it("keeps an existing Cursor account available when its optional key is invalid", () => {
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => false,
      homeDir: "/home/tester",
      exists: (path) => path === "/home/tester/.config/cursor/auth.json",
      commandExists: () => true,
      failedProviders: new Set(),
      env: { CURSOR_API_KEY: "invalid-cursor-key" },
      verifyApiKey: () => false,
    });
    expect(available).toEqual(new Set<CliKind>(["cursor"]));
  });

  it("routes Cursor from local login prerequisites without running native status", () => {
    const available = getAvailableCliKinds({
      agyRuntimeReady: () => false,
      homeDir: "/home/tester",
      exists: (path) => path === "/home/tester/.cursor/auth.json",
      commandExists: () => true,
      failedProviders: new Set(),
    });
    expect(available).toEqual(new Set<CliKind>(["cursor"]));
    const unavailable = getAvailableCliKinds({
      agyRuntimeReady: () => false,
      homeDir: "/home/tester",
      exists: () => false,
      commandExists: () => true,
      failedProviders: new Set(),
    });
    expect(unavailable.has("cursor")).toBe(false);
  });
});
