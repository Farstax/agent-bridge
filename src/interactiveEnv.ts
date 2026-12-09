import { isAbsolute, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import dotenv from "dotenv";

export interface InteractiveEnvLoadOptions {
  env?: NodeJS.ProcessEnv;
  processEnv?: NodeJS.ProcessEnv;
  cwd?: string;
}

export function resolveInteractiveEnvFile(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string {
  const configured = env.BRIDGE_ENV_FILE?.trim() || ".env.interactive";
  return isAbsolute(configured) ? configured : resolve(cwd, configured);
}

export function loadInteractiveEnvFile(options: InteractiveEnvLoadOptions = {}): string {
  const env = options.env ?? process.env;
  const processEnv = options.processEnv ?? process.env;
  const path = resolveInteractiveEnvFile(env, options.cwd ?? process.cwd());
  dotenv.config({ path, override: false, processEnv });
  return path;
}

/** Read the native adapter's current allowlist, independently of collaboration
 * grants and retained ingress. Installed services read their existing ordered
 * EnvironmentFiles on each consequential check, including from another surface.
 * Standalone processes use their configured environment. Never persist or
 * forward the service environment or its credentials. */
export function currentNativeActorAllowed(surfaceIdentity: string, actorId: string): boolean {
  const adapter = surfaceIdentity === "telegram:interactive" ? "telegram"
    : surfaceIdentity === "discord:interactive" ? "discord"
    : surfaceIdentity.startsWith("slack:") ? "slack" : undefined;
  if (!adapter) return false;
  const primary = adapter.toUpperCase() + "_ALLOWED_USER_IDS";
  const legacy = adapter === "telegram" ? "TELEGRAM_ALLOWED_USER_ID" : primary;
  const keys = [primary, legacy];
  let values: NodeJS.ProcessEnv = process.env;
  const platform = existsSync("/etc/agent-bridge") || process.env.DB_PATH === "/var/lib/agent-bridge/interactive.sqlite";
  const installed = existsSync("/etc/default/agent-bridge-release");
  if (platform || installed) {
    const service = adapter === "telegram" ? "interactive" : adapter + "-interactive";
    const files: Array<[string, boolean]> = platform
      ? [[adapter === "telegram" ? "/etc/agent-bridge/bridge.env" : "/etc/agent-bridge/" + service + ".env", false],
        ["/etc/agent-bridge/workspace.env", true], ["/etc/agent-bridge/installation.env", true]]
      : [["/etc/default/agent-bridge-shared", true], ["/etc/default/agent-bridge-release", false],
        ["/etc/default/agent-bridge-" + service, false]];
    values = {};
    for (const [path, optional] of files) {
      try {
        const parsed = parseEnv(readFileSync(path, "utf8"));
        for (const key of keys) if (key in parsed) values[key] = parsed[key];
      } catch (error) {
        if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
    }
  }
  return (values[primary] || values[legacy] || "").split(",").some(value => value.trim() === actorId);
}
