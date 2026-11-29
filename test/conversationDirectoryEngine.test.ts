import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeEngine } from "../src/engine.js";
import { getCliWorkingDir } from "../src/bridge.js";
import { openDb } from "../src/db.js";

const roots: string[] = [];
const originalProjectDir = process.env.BRIDGE_PROJECT_DIR;
afterEach(() => {
  vi.unstubAllEnvs();
  if (originalProjectDir === undefined) delete process.env.BRIDGE_PROJECT_DIR;
  else process.env.BRIDGE_PROJECT_DIR = originalProjectDir;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("messaging conversation execution directory (#1179)", () => {
  it("keeps provider switches and restarts in the same directory, isolated by surface", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-message-cwd-"));
    roots.push(root);
    process.env.BRIDGE_PROJECT_DIR = root;
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      function engine(surfaceIdentity: string) {
        return new BridgeEngine({
          kind: "codex", surfaceIdentity, botConfig: { command: "codex", modelPreference: [] },
          allowedUserIds: new Set(), executionMode: "safe", pollIntervalMs: 1_000,
          isolatedConversationDirectories: true,
        }, db, {} as never);
      }
      const workingDir = (instance: BridgeEngine, provider: "codex" | "claude", chatKey: string): string =>
        (instance as unknown as { _workingDir(provider: string, chatKey: string): string })
          ._workingDir(provider, chatKey);
      const telegram = engine("telegram:interactive");
      const first = workingDir(telegram, "codex", "chat-one");
      expect(existsSync(first)).toBe(true);
      expect(workingDir(telegram, "claude", "chat-one")).toBe(first);
      expect(workingDir(engine("telegram:interactive"), "codex", "chat-one")).toBe(first);
      expect(workingDir(telegram, "codex", "chat-two")).not.toBe(first);
      expect(workingDir(engine("discord:interactive"), "codex", "chat-one")).not.toBe(first);
      expect(workingDir(engine("slack:interactive"), "codex", "chat-one")).not.toBe(first);
      db.addConvTurn("old-chat", "assistant", "prior reply", undefined,
        { surfaceIdentity: "telegram:interactive" });
      expect(workingDir(telegram, "codex", "old-chat")).toBe(getCliWorkingDir("codex"));
    } finally {
      db.close();
    }
  });

  it("allocates new messaging conversations outside the active immutable release and keeps their cwd across upgrades", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-installed-cwd-"));
    roots.push(root);
    const releases = join(root, "releases");
    const firstRelease = join(releases, "first");
    const secondRelease = join(releases, "second");
    const current = join(releases, "current");
    const workspace = join(root, "workspace");
    const codex = join(workspace, "codex");
    const claude = join(workspace, "claude");
    for (const dir of [firstRelease, secondRelease, codex, claude]) mkdirSync(dir, { recursive: true });
    symlinkSync(firstRelease, current);
    vi.stubEnv("BRIDGE_PROJECT_DIR", current);
    vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", current);
    vi.stubEnv("BRIDGE_ROOT_DIR", workspace);
    vi.stubEnv("CODEX_PROJECT_DIR", codex);
    vi.stubEnv("CLAUDE_PROJECT_DIR", claude);
    chmodSync(firstRelease, 0o555);
    chmodSync(secondRelease, 0o555);
    const db = openDb(join(workspace, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const engine = (surfaceIdentity: string) => new BridgeEngine({
        kind: "codex", surfaceIdentity, botConfig: { command: "codex", modelPreference: [] },
        allowedUserIds: new Set(), executionMode: "safe", pollIntervalMs: 1_000,
        isolatedConversationDirectories: true,
      }, db, {} as never);
      const workingDir = (instance: BridgeEngine, provider: "codex" | "claude", chatKey: string) =>
        (instance as unknown as { _workingDir(provider: string, chatKey: string): string })
          ._workingDir(provider, chatKey);
      const promptFor = async (instance: BridgeEngine, provider: "codex" | "claude", chatKey: string) =>
        (await (instance as unknown as {
          _buildPromptForCli(chatKey: string, prompt: string, mode: "fresh", model: null, runId: null, provider: string): Promise<{ prompt: string }>;
        })._buildPromptForCli(chatKey, "Create an application", "fresh", null, null, provider)).prompt;
      const surface = "telegram:interactive";
      const first = workingDir(engine(surface), "codex", "new-chat");
      expect(existsSync(first)).toBe(true);
      expect(first.startsWith(workspace + "/")).toBe(true);
      expect(workingDir(engine(surface), "claude", "new-chat")).toBe(first);
      expect(await promptFor(engine(surface), "codex", "new-chat")).toContain(`The source checkout is ${codex}.`);
      // The guarded installer supports no provider-specific project directory.
      // Its release contains runtime assets, not a user Git checkout.
      vi.stubEnv("CODEX_PROJECT_DIR", undefined);
      const defaultPrompt = await promptFor(engine(surface), "codex", "new-chat");
      expect(defaultPrompt).toContain(first);
      expect(defaultPrompt).not.toContain("The source checkout is");
      expect(defaultPrompt).not.toContain("create and manage a separate Git worktree");
      expect(workingDir(engine(surface), "codex", "new-chat")).toBe(first);
      vi.stubEnv("CODEX_PROJECT_DIR", codex);
      unlinkSync(current);
      symlinkSync(secondRelease, current);
      expect(workingDir(engine(surface), "codex", "new-chat")).toBe(first);
      expect(workingDir(engine(surface), "codex", "another-chat")).not.toBe(first);
      expect(workingDir(engine("discord:interactive"), "codex", "new-chat")).not.toBe(first);
      expect(workingDir(engine("slack:interactive"), "codex", "new-chat")).not.toBe(first);
      db.addConvTurn("legacy-chat", "assistant", "previous reply", undefined, { surfaceIdentity: surface });
      expect(workingDir(engine(surface), "claude", "legacy-chat")).toBe(claude);
      // Canonical aliases and rollback of the active release pointer must not
      // change the persistent directory selected by this runtime.
      vi.stubEnv("BRIDGE_PROJECT_DIR", secondRelease);
      expect(workingDir(engine(surface), "claude", "new-chat")).toBe(first);
      vi.stubEnv("BRIDGE_PROJECT_DIR", current);
      unlinkSync(current);
      symlinkSync(firstRelease, current);
      expect(workingDir(engine(surface), "codex", "new-chat")).toBe(first);
      expect(existsSync(join(firstRelease, ".agent-bridge-conversations"))).toBe(false);
      expect(existsSync(join(secondRelease, ".agent-bridge-conversations"))).toBe(false);
      // Never silently relocate existing work or fall back to the release tree.
      vi.stubEnv("BRIDGE_ROOT_DIR", secondRelease);
      expect(() => workingDir(engine(surface), "codex", "new-chat")).toThrow(/outside the release tree/);
      vi.stubEnv("BRIDGE_ROOT_DIR", undefined);
      expect(() => workingDir(engine(surface), "codex", "new-chat")).toThrow(/BRIDGE_ROOT_DIR is required/);
      expect(workingDir(engine(surface), "claude", "legacy-chat")).toBe(claude);
      vi.stubEnv("BRIDGE_ROOT_DIR", workspace);
      expect(workingDir(engine(surface), "codex", "new-chat")).toBe(first);
    } finally {
      db.close();
      chmodSync(firstRelease, 0o755);
      chmodSync(secondRelease, 0o755);
    }
  });
});
