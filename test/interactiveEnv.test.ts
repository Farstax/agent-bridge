import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentNativeActorAllowed, loadInteractiveEnvFile, resolveInteractiveEnvFile } from "../src/interactiveEnv.js";

describe("interactive env loading", () => {
  it("defaults to .env.interactive in the current working directory", () => {
    expect(resolveInteractiveEnvFile({}, "/srv/agent-bridge")).toBe("/srv/agent-bridge/.env.interactive");
  });

  it("honours BRIDGE_ENV_FILE and populates the requested environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-bridge-env-"));
    const envPath = join(dir, "custom.env");
    writeFileSync(envPath, "TELEGRAM_ALLOWED_USER_IDS=12345\nBRIDGE_PROJECT_DIR=/srv/example\n", "utf8");
    const target: NodeJS.ProcessEnv = {};
    try {
      const loadedPath = loadInteractiveEnvFile({
        env: { BRIDGE_ENV_FILE: "custom.env" },
        processEnv: target,
        cwd: dir,
      });
      expect(loadedPath).toBe(envPath);
      expect(target.TELEGRAM_ALLOWED_USER_IDS).toBe("12345");
      expect(target.BRIDGE_PROJECT_DIR).toBe("/srv/example");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not overwrite already-authoritative ambient values", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-bridge-env-precedence-"));
    const envPath = join(dir, ".env.interactive");
    writeFileSync(envPath, "BRIDGE_PROJECT_DIR=/from-file\n", "utf8");
    const target: NodeJS.ProcessEnv = { BRIDGE_PROJECT_DIR: "/from-process" };
    try {
      loadInteractiveEnvFile({ env: {}, processEnv: target, cwd: dir });
      expect(target.BRIDGE_PROJECT_DIR).toBe("/from-process");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const installedFiles = vi.hoisted(() => new Map<string, string | Error>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const managed = (path: unknown) => typeof path === "string" &&
    (path === "/etc/agent-bridge" || path.startsWith("/etc/agent-bridge/") || path.startsWith("/etc/default/agent-bridge-"));
  return {
    ...fs,
    existsSync: (path: Parameters<typeof fs.existsSync>[0]) => managed(path) ? installedFiles.has(String(path)) : fs.existsSync(path),
    readFileSync: (path: unknown, ...args: unknown[]) => {
      if (!managed(path)) return Reflect.apply(fs.readFileSync, fs, [path, ...args]);
      const entry = installedFiles.get(String(path));
      if (entry instanceof Error) throw entry;
      if (entry === undefined) throw Object.assign(new Error("not found"), { code: "ENOENT" });
      return entry;
    },
  };
});

describe("current installed native actor authority", () => {
  afterEach(() => {
    installedFiles.clear();
    vi.unstubAllEnvs();
  });

  it.each([
    ["telegram:interactive", "bridge.env", "TELEGRAM_ALLOWED_USER_IDS"],
    ["discord:interactive", "discord-interactive.env", "DISCORD_ALLOWED_USER_IDS"],
    ["slack:workspace:channel", "slack-interactive.env", "SLACK_ALLOWED_USER_IDS"],
  ])("rereads the Platform service allowlist for %s without trusting stale ambient permission", (surface, file, key) => {
    vi.stubEnv(key, "old");
    const path = "/etc/agent-bridge/" + file;
    vi.stubEnv("BRIDGE_" + key.split("_")[0] + "_ACTOR_FILES", path + ":-/etc/agent-bridge/workspace.env:-/etc/agent-bridge/installation.env");
    installedFiles.set(path, key + "=old");
    expect(currentNativeActorAllowed(surface, "old")).toBe(true);
    installedFiles.set("/etc/agent-bridge/installation.env", key + "=new");
    expect(currentNativeActorAllowed(surface, "old")).toBe(false);
    expect(currentNativeActorAllowed(surface, "new")).toBe(true);
    installedFiles.set(path, Object.assign(new Error("denied"), { code: "EACCES" }));
    expect(currentNativeActorAllowed(surface, "new")).toBe(false);
    installedFiles.delete(path);
    expect(currentNativeActorAllowed(surface, "old")).toBe(false);
  });

  it("uses the explicit host authority source instead of inferring guest topology", () => {
    vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", "/opt/agent-bridge/releases/current");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "old");
    vi.stubEnv("BRIDGE_TELEGRAM_ACTOR_FILES", "/etc/default/agent-bridge-native-actors");
    installedFiles.set("/etc/agent-bridge", "");
    installedFiles.set("/etc/default/agent-bridge-native-actors", "TELEGRAM_ALLOWED_USER_IDS=new");
    expect(currentNativeActorAllowed("telegram:interactive", "old")).toBe(false);
    expect(currentNativeActorAllowed("telegram:interactive", "new")).toBe(true);
    installedFiles.delete("/etc/default/agent-bridge-native-actors");
    expect(currentNativeActorAllowed("telegram:interactive", "old")).toBe(false);
  });

  it("uses standalone configured environment, but denies unconfigured managed authority", () => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "old");
    vi.stubEnv("BRIDGE_TELEGRAM_ACTOR_FILES", undefined);
    vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", undefined);
    vi.stubEnv("AGENT_BRIDGE_INSTALLATION_ID", undefined);
    expect(currentNativeActorAllowed("telegram:interactive", "old")).toBe(true);
    vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", "/opt/agent-bridge/current");
    expect(currentNativeActorAllowed("telegram:interactive", "old")).toBe(false);
  });
});
