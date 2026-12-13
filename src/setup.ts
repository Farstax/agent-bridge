import { accessSync, chmodSync, constants, existsSync, statSync, writeFileSync, openSync, closeSync, fsyncSync, linkSync, renameSync, unlinkSync, lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
export { bootstrapSourceInteractiveDb } from "./db.js";
import { getProviderAdapters, resolveProviderExecutable } from "./providers/registry.js";
import {
  type ChainCliKind,
  type ManagedProviderId,
  type ProviderId,
  isManagedProviderId,
} from "./providers/types.js";
import { TelegramClient } from "./telegram.js";

const PROVIDER_TO_CHAIN_KIND: Record<ManagedProviderId, ChainCliKind> = {
  codex: "codex",
  claude: "claude",
  agy: "antigravity",
  grok: "grok",
  cursor: "cursor",
  opencode: "opencode",
};

const PROVIDER_COMMAND_ENV: Record<ManagedProviderId, string> = {
  codex: "CODEX_ACP_COMMAND",
  claude: "CLAUDE_ACP_COMMAND",
  agy: "AGY_ACP_COMMAND",
  grok: "GROK_ACP_COMMAND",
  cursor: "CURSOR_ACP_COMMAND",
  opencode: "OPENCODE_ACP_COMMAND",
};

const DEFAULT_CHAIN_ORDER: readonly ChainCliKind[] = [
  "codex",
  "claude",
  "grok",
  "antigravity",
  "cursor",
];

export interface DetectedInteractiveProvider {
  id: ProviderId;
  displayName: string;
  chainKind: ChainCliKind;
  commandEnv: string;
  commandPath: string;
}

export interface TelegramBotIdentity {
  id?: number;
  username?: string;
  firstName?: string;
}

export type CommandPathResolver = (command: string) => string | null;

// Security floors per supported Node.js line (October 2026 security releases).
export const NODE_SECURITY_FLOORS: Readonly<Record<number, readonly [number, number, number]>> = {
  24: [24, 22, 1],
  26: [26, 12, 1],
};

export function isNodeVersionAdmitted(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  const floor = NODE_SECURITY_FLOORS[major];
  if (!floor) return false;
  return minor > floor[1] || (minor === floor[1] && patch >= floor[2]);
}

export function assertSupportedNodeVersion(version = process.versions.node): void {
  if (!isNodeVersionAdmitted(version)) {
    const floors = Object.values(NODE_SECURITY_FLOORS).map((floor) => floor.join(".")).join(", ");
    throw new Error(`Agent Bridge source setup requires a patched Node.js runtime (minimum per line: ${floors}; current: ${version}).`);
  }
}

export function resolveCommandPath(command: string): string | null {
  if (command.includes("/")) {
    try {
      accessSync(command, constants.X_OK);
      return resolve(command);
    } catch {
      return null;
    }
  }

  try {
    const found = execFileSync("which", [command], { encoding: "utf8" }).trim();
    return found || null;
  } catch {
    return null;
  }
}

export function detectInteractiveProviders(options: {
  env?: Record<string, string | undefined>;
  resolvePath?: CommandPathResolver;
} = {}): DetectedInteractiveProvider[] {
  const env = options.env ?? process.env;
  const resolvePath = options.resolvePath ?? resolveCommandPath;
  const detected = getProviderAdapters()
    .filter((adapter) => adapter.capabilities.interactive)
    .flatMap((adapter) => {
      const configuredCommand = resolveProviderExecutable(adapter.id, env);
      const commandPath = resolvePath(configuredCommand);
      if (!commandPath) return [];
      if (!isManagedProviderId(adapter.id)) return [];
      const managedId = adapter.id;
      return [{
        id: managedId,
        displayName: adapter.displayName,
        chainKind: PROVIDER_TO_CHAIN_KIND[managedId],
        commandEnv: PROVIDER_COMMAND_ENV[managedId],
        commandPath,
      }];
    });

  const order = new Map(DEFAULT_CHAIN_ORDER.map((kind, index) => [kind, index]));
  return detected.sort((a, b) => (order.get(a.chainKind) ?? 99) - (order.get(b.chainKind) ?? 99));
}

export function normalizeTelegramAllowedUserIds(raw: string): string {
  const ids = raw.split(",").map((value) => value.trim()).filter(Boolean);
  if (ids.length === 0) {
    throw new Error("At least one Telegram user ID is required.");
  }
  const invalid = ids.find((value) => !/^\d+$/.test(value));
  if (invalid) {
    throw new Error(`Invalid Telegram user ID: ${invalid}`);
  }
  return [...new Set(ids)].join(",");
}

function envValue(value: string): string {
  return JSON.stringify(value);
}

export function resolveSourceInteractiveDbPath(projectDir: string): string {
  return join(resolve(projectDir), ".data", "bridge.sqlite");
}

export function renderInteractiveSetupEnv(input: {
  telegramBotToken: string;
  telegramAllowedUserIds: string;
  projectDir: string;
  providers: readonly DetectedInteractiveProvider[];
}): string {
  const token = input.telegramBotToken.trim();
  if (!token) throw new Error("Telegram bot token is required.");
  const allowedUserIds = normalizeTelegramAllowedUserIds(input.telegramAllowedUserIds);
  const projectDir = resolve(input.projectDir);
  const dbPath = resolveSourceInteractiveDbPath(projectDir);
  if (input.providers.length === 0) throw new Error("At least one provider CLI is required.");

  const commandLines = input.providers.map((provider) =>
    `${provider.commandEnv}=${envValue(provider.commandPath)}`,
  );
  const chain = input.providers.map((provider) => provider.chainKind).join(",");

  return [
    "# Generated by `npm run setup` for the source interactive runtime.",
    "# Re-run with `npm run setup -- --force` to replace this file.",
    `TELEGRAM_BOT_TOKEN_INTERACTIVE=${envValue(token)}`,
    `TELEGRAM_ALLOWED_USER_IDS=${envValue(allowedUserIds)}`,
    `BRIDGE_PROJECT_DIR=${envValue(projectDir)}`,
    `DB_PATH=${envValue(dbPath)}`,
    "",
    ...commandLines,
    "",
    `INTERACTIVE_DEFAULT_CLI=${input.providers[0].chainKind}`,
    `INTERACTIVE_CLI_CHAIN=${chain}`,
    "BRIDGE_BUSY_MESSAGE_MODE=interrupt",
    "",
  ].join("\n");
}

export function validateProjectDirectory(rawPath: string): string {
  const projectDir = resolve(rawPath.trim());
  if (!rawPath.trim()) throw new Error("Project directory is required.");
  if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) {
    throw new Error(`Project directory does not exist: ${projectDir}`);
  }
  return projectDir;
}

export async function validateTelegramBotToken(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TelegramBotIdentity> {
  const client = new TelegramClient(token.trim(), fetchImpl, 10_000);
  const response = await client.call<{ id?: number; username?: string; first_name?: string }>("getMe");
  return {
    id: response.result?.id,
    username: response.result?.username,
    firstName: response.result?.first_name,
  };
}

/** Atomically create or replace only the selected source config, never truncate an existing file. */
export function writeInteractiveSetupConfig(
  configPath: string,
  content: string,
  options: { force?: boolean } = {},
): void {
  let occupied = false;
  try { lstatSync(configPath); occupied = true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (occupied && !options.force) {
    throw new Error(configPath + " already exists. Re-run with --force to replace it.");
  }
  if (occupied && lstatSync(configPath).isSymbolicLink()) {
    throw new Error("Refusing to replace a symlinked setup config.");
  }
  const temporary = configPath + ".setup-" + randomUUID();
  const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, content, { encoding: "utf8" });
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try {
    chmodSync(temporary, 0o600);
    if (options.force) {
      renameSync(temporary, configPath); // atomic replacement on the same filesystem
    } else {
      linkSync(temporary, configPath); // atomic no-replace creation
      unlinkSync(temporary);
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
