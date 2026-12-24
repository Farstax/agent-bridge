import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderId } from "./types.js";

const CLAUDE_RUNTIME_AUTH_DEGRADED = "runtime-auth-degraded";
const CLAUDE_RUNTIME_AUTH_CLEARED = "runtime-auth-cleared";
export type ClaudeRuntimeAuthDegradedReason = "credentials_unavailable" | "oauth_refresh_failed";
const localRuntimeAuthDegradedProviders = new Set<ProviderId>();

interface ClaudeRuntimeAuthDegradedRecord {
  schemaVersion: 1;
  state: typeof CLAUDE_RUNTIME_AUTH_DEGRADED | typeof CLAUDE_RUNTIME_AUTH_CLEARED;
  provider: "claude";
  markedAt: string;
  reason?: ClaudeRuntimeAuthDegradedReason;
  clearedAt?: string;
}

export function claudeCredentialLockFile(homeDir: string = homedir()): string {
  return join(homeDir, ".agent-bridge", "locks", "claude-credentials.lock");
}

export function claudeCredentialsFile(homeDir: string = homedir()): string {
  return join(homeDir, ".claude", ".credentials.json");
}

function readClaudeRuntimeAuthDegraded(
  homeDir: string = homedir(),
): ClaudeRuntimeAuthDegradedRecord | null {
  try {
    const raw = readFileSync(claudeCredentialLockFile(homeDir), "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ClaudeRuntimeAuthDegradedRecord>;
    if (
      parsed.schemaVersion !== 1
      || (parsed.state !== CLAUDE_RUNTIME_AUTH_DEGRADED && parsed.state !== CLAUDE_RUNTIME_AUTH_CLEARED)
      || parsed.provider !== "claude"
      || typeof parsed.markedAt !== "string"
    ) return null;
    return parsed as ClaudeRuntimeAuthDegradedRecord;
  } catch {
    return null;
  }
}

/** Test the actual canonical credential prerequisite without reading secrets. */
function readableClaudeCredentialMtime(homeDir: string): number | null {
  try {
    const path = claudeCredentialsFile(homeDir);
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0) return null;
    accessSync(path, constants.R_OK);
    return Math.floor(stat.mtimeMs);
  } catch {
    return null;
  }
}

export function hasReadableClaudeCredentials(homeDir: string): boolean {
  return readableClaudeCredentialMtime(homeDir) !== null;
}

function hasFreshClaudeCredentials(homeDir: string, markedAt: string): boolean {
  const mtime = readableClaudeCredentialMtime(homeDir);
  return mtime !== null && mtime > Date.parse(markedAt);
}

export function describeClaudeAuthDegradedReason(reason: ClaudeRuntimeAuthDegradedReason): string {
  return reason === "credentials_unavailable"
    ? "Claude credentials are missing or unreadable"
    : "Claude OAuth token refresh failed";
}

/**
 * Persist Claude runtime-auth degradation beside the existing Bridge credential
 * coordination owner so every process using the same HOME sees the same state.
 * Claude still owns credentials and its own refresh lock.
 */
export function markProviderRuntimeAuthDegraded(
  providerId: ProviderId,
  homeDir: string = homedir(),
  reason?: ClaudeRuntimeAuthDegradedReason,
): void {
  if (providerId !== "claude") {
    localRuntimeAuthDegradedProviders.add(providerId);
    return;
  }
  if (!reason) return;
  const lockFile = claudeCredentialLockFile(homeDir);
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  const record: ClaudeRuntimeAuthDegradedRecord = {
    schemaVersion: 1,
    state: CLAUDE_RUNTIME_AUTH_DEGRADED,
    provider: "claude",
    markedAt: new Date().toISOString(),
    reason,
  };
  writeFileSync(lockFile, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function clearProviderRuntimeAuthDegraded(
  providerId: ProviderId,
  homeDir: string = homedir(),
): void {
  if (providerId !== "claude") {
    localRuntimeAuthDegradedProviders.delete(providerId);
    return;
  }
  const record = readClaudeRuntimeAuthDegraded(homeDir);
  if (!record || record.state !== CLAUDE_RUNTIME_AUTH_DEGRADED) return;
  // Keep the latest failure evidence on the same lock inode; older readers
  // ignore the cleared state, just as they ignored the previous empty file.
  writeFileSync(claudeCredentialLockFile(homeDir), `${JSON.stringify({ ...record, state: CLAUDE_RUNTIME_AUTH_CLEARED, clearedAt: new Date().toISOString() })}\n`, { encoding: "utf8", mode: 0o600 });
}

export function isProviderRuntimeAuthDegraded(
  providerId: ProviderId,
  homeDir: string = homedir(),
): boolean {
  if (providerId === "claude") {
    const record = readClaudeRuntimeAuthDegraded(homeDir);
    // Pre-evidence markers may have been written for ordinary permission errors.
    if (!record || record.state !== CLAUDE_RUNTIME_AUTH_DEGRADED
        || (record.reason !== "credentials_unavailable" && record.reason !== "oauth_refresh_failed")) return false;
    return !hasFreshClaudeCredentials(homeDir, record.markedAt);
  }
  return localRuntimeAuthDegradedProviders.has(providerId);
}

export function getProviderRuntimeAuthDegradedProviders(
  homeDir: string = homedir(),
): ReadonlySet<ProviderId> {
  const degraded = new Set(localRuntimeAuthDegradedProviders);
  if (isProviderRuntimeAuthDegraded("claude", homeDir)) degraded.add("claude");
  return degraded;
}
