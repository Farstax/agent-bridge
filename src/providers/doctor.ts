/**
 * PURPOSE: Runtime readiness diagnostics (Epic 11, issue #53).
 * Checks provider executables, fallback-chain parseability, required env
 * entries, and lets the provider registry report available/missing status.
 * NEIGHBORS: src/providers/registry.ts, scripts in package.json ("doctor").
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { inspectVoiceRuntimeReadiness, type VoiceRuntimeReadiness } from "../voiceRuntimeReadiness.js";
import { resolveProviderRuntime, type ResolvedProviderRuntime } from "./acpRuntime.js";
import { hasCustomAcpConfiguration } from "./externalAcpLaunch.js";
import { getRouteableProviderAdapters } from "./registry.js";
import { interactiveChainKinds, parseCliChain } from "./selection.js";

/** CLI kinds accepted in bridge fallback chains (chain vocabulary, not provider ids). */
const KNOWN_CHAIN_KINDS = new Set(["codex", "claude", "antigravity", "grok", "cursor", "opencode", "custom-acp"]);

/** Chain vocabulary differs from registry ids only for Antigravity (`agy`). */
const CHAIN_KIND_TO_PROVIDER_ID: Readonly<Record<string, string>> = {
  codex: "codex",
  claude: "claude",
  antigravity: "agy",
  grok: "grok",
  cursor: "cursor",
  opencode: "opencode",
  "custom-acp": "custom-acp",
};

const CHAIN_ENV_VARS = [
  "INTERACTIVE_CLI_CHAIN",
] as const;

export interface ProviderCheck {
  id: string;
  executable: string;
  status: "available" | "missing" | "invalid";
  runtime?: "legacy" | "acp";
  runtimeIdentity?: string;
  version?: string | null;
  reason?: string;
}

export interface ChainCheck {
  name: string;
  set: boolean;
  ok: boolean;
  entries: string[];
  unknown: string[];
}

export interface EnvCheck {
  name: string;
  present: boolean;
}

export interface DoctorReport {
  ok: boolean;
  providers: ProviderCheck[];
  chains: ChainCheck[];
  env: EnvCheck[];
  voiceTranscription: VoiceRuntimeReadiness;
  codexSandboxWarning?: string;
}

export function defaultCommandExists(executable: string, path = process.env.PATH): boolean {
  try {
    execFileSync("which", [executable], { stdio: "ignore", env: { ...process.env, PATH: path } });
    return true;
  } catch {
    return false;
  }
}

function isAppArmorUsernsRestricted(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1";
  } catch {
    return false; // Not an observed restriction (absent or unreadable).
  }
}

export function defaultInspectVersion(executable: string, versionArgs: readonly string[] = ["--version"]): string | null {
  try {
    const output = execFileSync(executable, [...versionArgs], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return output.slice(0, 120) || null;
  } catch {
    return null;
  }
}

export function inspectResolvedProviderRuntime(
  runtime: ResolvedProviderRuntime,
  commandExists: (executable: string) => boolean = defaultCommandExists,
  inspectVersion: (executable: string, versionArgs: readonly string[]) => string | null = defaultInspectVersion,
): ProviderCheck {
  const available = commandExists(runtime.executable);
  const releaseLockedAcp = runtime.transport === "acp-stdio" && runtime.selectedVersion !== null;
  const version = releaseLockedAcp && available
    ? inspectVersion(runtime.executable, runtime.versionArgs)
    : null;
  const versionInspectionFailed = releaseLockedAcp && available && !version;
  const releaseVersionMismatch = Boolean(
    runtime.selectedVersion
    && version
    && normalizedVersion(version) !== runtime.selectedVersion,
  );
  return {
    id: runtime.providerId,
    executable: runtime.executable,
    status: !available ? "missing" : versionInspectionFailed || releaseVersionMismatch ? "invalid" : "available",
    ...(runtime.transport === "acp-stdio"
      ? {
        runtime: "acp" as const,
        runtimeIdentity: runtime.runtimeIdentity,
        ...(version ? { version } : {}),
        ...(versionInspectionFailed
          ? { reason: "unable to inspect ACP runtime version" }
          : releaseVersionMismatch
            ? { reason: `release lock expects ${runtime.selectedVersion}, observed ${normalizedVersion(version!)}` }
            : {}),
      }
      : {}),
  };
}

function normalizedVersion(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/(?<![0-9.])\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?![0-9A-Za-z.+-])/);
  return match?.[1] ?? trimmed;
}

function inspectProvider(
  id: string,
  env: Record<string, string | undefined>,
  commandExists: (executable: string) => boolean,
  inspectVersion: (executable: string, versionArgs: readonly string[]) => string | null,
): ProviderCheck {
  if (id !== "custom-acp") {
    return inspectResolvedProviderRuntime(resolveProviderRuntime(id as Parameters<typeof resolveProviderRuntime>[0], env), commandExists, inspectVersion);
  }
  if (!hasCustomAcpConfiguration(env)) {
    return {
      id: "custom-acp",
      executable: "(unconfigured)",
      status: "missing",
      runtime: "acp",
      reason: "custom ACP is not configured (CUSTOM_ACP_COMMAND is not set)",
    };
  }
  try {
    return inspectResolvedProviderRuntime(resolveProviderRuntime("custom-acp", env), commandExists, inspectVersion);
  } catch (error) {
    return {
      id: "custom-acp",
      executable: env.CUSTOM_ACP_COMMAND?.trim() || "(unconfigured)",
      status: "invalid",
      runtime: "acp",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function runDoctor({
  env = process.env,
  requiredEnv = [],
  commandExists = executable => defaultCommandExists(executable, env.PATH),
  inspectVersion = defaultInspectVersion,
  inspectVoiceRuntime = inspectVoiceRuntimeReadiness,
  appArmorUsernsRestricted = isAppArmorUsernsRestricted,
}: {
  env?: Record<string, string | undefined>;
  requiredEnv?: string[];
  commandExists?: (executable: string) => boolean;
  inspectVersion?: (executable: string, versionArgs: readonly string[]) => string | null;
  inspectVoiceRuntime?: (env: Record<string, string | undefined>) => VoiceRuntimeReadiness;
  appArmorUsernsRestricted?: () => boolean;
} = {}): DoctorReport {
  const providers: ProviderCheck[] = getRouteableProviderAdapters().map((adapter) =>
    inspectProvider(adapter.id, env, commandExists, inspectVersion));

  const effectiveEntries: Record<(typeof CHAIN_ENV_VARS)[number], string[]> = {
    INTERACTIVE_CLI_CHAIN: parseCliChain(
      env.INTERACTIVE_CLI_CHAIN,
      { allowed: interactiveChainKinds(), fallback: ["codex", "claude", "antigravity"] },
    ),
  };

  const chains: ChainCheck[] = CHAIN_ENV_VARS.map((name) => {
    const raw = env[name];
    if (raw == null || raw.trim() === "") {
      return { name, set: false, ok: true, entries: effectiveEntries[name], unknown: [] };
    }
    const entries = raw.split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = entries.filter((e) => !KNOWN_CHAIN_KINDS.has(e));
    return { name, set: true, ok: entries.length > 0 && unknown.length === 0, entries, unknown };
  });

  const configuredProviderIds = new Set(
    chains.flatMap((chain) => chain.entries)
      .map((entry) => CHAIN_KIND_TO_PROVIDER_ID[entry])
      .filter((id): id is string => Boolean(id)),
  );

  const envChecks: EnvCheck[] = requiredEnv.map((name) => ({
    name,
    present: Boolean(env[name] && env[name] !== ""),
  }));

  const voiceTranscription = inspectVoiceRuntime(env);
  const voiceOk = voiceTranscription.status === "ready"
    || voiceTranscription.reasonCode === "voice_transcription_disabled";
  const ok =
    providers.every((p) =>
      p.status === "invalid"
        ? false
        : p.status === "available" || !configuredProviderIds.has(p.id),
    ) &&
    chains.every((c) => c.ok) &&
    envChecks.every((e) => e.present) &&
    voiceOk;

  // A missing system bwrap on a restricted Ubuntu runtime path can make Codex's
  // bundled fallback unusable in read-only mode. Warn, but do not mark a trusted
  // provider unavailable or infer confinement from bwrap's presence.
  const codexSandboxWarning = providers.some(p => p.id === "codex" && p.status === "available")
    && appArmorUsernsRestricted() && !commandExists("bwrap")
    ? "Codex read-only sandbox may fail: AppArmor restricts unprivileged user namespaces and bwrap was not found on PATH. See docs/CODEX-SANDBOX-UBUNTU.md to check the runtime PATH and distro profile; do not approve an unsandboxed retry."
    : undefined;
  return { ok, providers, chains, env: envChecks, voiceTranscription, codexSandboxWarning };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  for (const p of report.providers) {
    const runtime = p.runtime ? ` runtime=${p.runtime}` : "";
    const identity = p.runtimeIdentity ? ` identity=${p.runtimeIdentity}` : "";
    const version = p.version ? ` version=${p.version}` : "";
    const reason = p.reason ? ` (${p.reason})` : "";
    lines.push(`provider ${p.id} (${p.executable})${runtime}${identity}: ${p.status}${version}${reason}`);
  }
  if (report.codexSandboxWarning) lines.push(`warning: ${report.codexSandboxWarning}`);
  for (const c of report.chains) {
    if (!c.set) {
      lines.push(`chain ${c.name}: not set (effective: ${c.entries.join(", ")})`);
    } else if (c.ok) {
      lines.push(`chain ${c.name}: ok [${c.entries.join(", ")}]`);
    } else {
      lines.push(`chain ${c.name}: INVALID (unknown: ${c.unknown.join(", ") || "empty"})`);
    }
  }
  for (const e of report.env) {
    lines.push(`env ${e.name}: ${e.present ? "present" : "MISSING"}`);
  }
  lines.push(`voice transcription: ${report.voiceTranscription.status}${report.voiceTranscription.reasonCode ? ` (${report.voiceTranscription.reasonCode})` : ""}`);
  lines.push(report.ok ? "doctor: ok" : "doctor: problems found");
  return lines.join("\n");
}
