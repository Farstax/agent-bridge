import { isAbsolute, resolve } from "node:path";
import { readFileSync } from "node:fs";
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

/** Use the adapter's configured authority sources, in their declared order.
 * Managed owners provide readable sources; never infer a deployment topology
 * from filesystem presence or a database path. Unreadable required sources
 * (and optional sources failing for reasons other than absence) deny access. */
export function nativeActorIds(surfaceIdentity: string, env: NodeJS.ProcessEnv = process.env, requireCurrent = false): string[] {
  const adapter = surfaceIdentity === "telegram:interactive" ? "TELEGRAM"
    : surfaceIdentity === "discord:interactive" ? "DISCORD"
    : surfaceIdentity.startsWith("slack:") ? "SLACK" : undefined;
  if (!adapter) return [];
  const primary = adapter + "_ALLOWED_USER_IDS";
  const legacy = adapter === "TELEGRAM" ? "TELEGRAM_ALLOWED_USER_ID" : primary;
  const sources = env["BRIDGE_" + adapter + "_ACTOR_FILES"];
  if (requireCurrent && sources === undefined && (env.BRIDGE_CURRENT_RELEASE_DIR || env.AGENT_BRIDGE_INSTALLATION_ID)) return [];
  let values = env;
  if (sources !== undefined) {
    values = {};
    if (!sources) return [];
    for (const entry of sources.split(":")) {
      const optional = entry.startsWith("-");
      const path = optional ? entry.slice(1) : entry;
      if (!isAbsolute(path)) return [];
      try {
        const parsed = parseEnv(readFileSync(path, "utf8"));
        for (const key of [primary, legacy]) if (key in parsed) values[key] = parsed[key];
      } catch (error) {
        if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT") return [];
      }
    }
  }
  return (values[primary] || values[legacy] || "").split(",").map(value => value.trim()).filter(Boolean);
}

export function currentNativeActorAllowed(surfaceIdentity: string, actorId: string): boolean {
  // A pre-convergence managed installation may use its startup values for
  // ordinary ingress, but cannot grant current collaboration authority.
  return nativeActorIds(surfaceIdentity, process.env, true).includes(actorId);
}
