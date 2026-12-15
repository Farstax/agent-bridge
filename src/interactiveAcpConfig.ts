import type { BridgeDb } from "./db.js";
import type { BotKind } from "./types.js";
import { getCliWorkingDir } from "./bridge.js";
import {
  ACP_CONFIG_SNAPSHOT_REFRESH_MS,
  clearAcpSessionConfigSnapshot,
  getAcpSessionConfigOption,
  getAcpSessionConfigSnapshot,
  hasAcpSessionConfigSnapshot,
  isAcpSessionConfigSnapshotStale,
  persistAcpSessionConfigSnapshot,
  readPersistedAcpSessionConfigSnapshot,
  replaceAcpSessionConfigSnapshot,
  type AcpSessionConfigOptionSnapshot,
} from "./acp/sessionConfig.js";
import { isAcpBackedBot } from "./providers/registry.js";
import { lookupProviderSession } from "./providers/sessionRuntime.js";
import {
  discoverAcpProviderConfig,
  type AcpProviderConfigDiscoveryInput,
  type AcpProviderConfigDiscoveryResult,
} from "./providers/acpConfigDiscovery.js";

export type AcpConfigDiscover = (
  input: AcpProviderConfigDiscoveryInput,
) => Promise<AcpProviderConfigDiscoveryResult>;

export const ACP_CONFIG_REFRESH_FAILURE_BACKOFF_MS = 60_000;

const backgroundRefreshes = new Map<string, Promise<void>>();
const backgroundRefreshBackoffUntil = new Map<string, number>();

function controlCategory(commandText: string): "model" | "thought_level" | null {
  const command = commandText.trim().toLowerCase().split(/\s+/, 1)[0]?.replace(/@\S+$/, "");
  if (command === "/models") return "model";
  if (command === "/effort") return "thought_level";
  return null;
}

function advertisesCategory(result: AcpProviderConfigDiscoveryResult, category: string): boolean {
  return result.configOptions.some((option) => option.type === "select" && option.category === category);
}

function safePersistSnapshot(
  db: BridgeDb,
  kind: BotKind | "custom-acp",
  configOptions: readonly AcpSessionConfigOptionSnapshot[],
): void {
  if (configOptions.length === 0) return;
  try {
    persistAcpSessionConfigSnapshot(db, kind, configOptions);
  } catch {
    // Best-effort cache write; a read-only or closing DB must never fail config control.
  }
}

/**
 * Ensure ACP-backed settings commands have a live provider-owned catalogue.
 * Config-only sessions are transient: they must never become conversation sessions.
 * Persists the last-known catalogue in SQLite for instant cold-process hydration
 * with coalesced background refresh once the snapshot exceeds its freshness TTL.
 */
export async function prepareInteractiveAcpConfigControl(input: {
  kind: BotKind | "custom-acp";
  commandText: string;
  surfaceIdentity: string;
  chatKey: string;
  db: BridgeDb;
  executionMode: "safe" | "trusted";
  /** Optional authorised Workstream directory for an outward ACP control session. */
  cwd?: string;
  discover?: AcpConfigDiscover;
}): Promise<boolean> {
  const category = controlCategory(input.commandText);
  if (!category || !isAcpBackedBot(input.kind)) return false;

  const discover = input.discover ?? discoverAcpProviderConfig;
  const runDiscover = async (preserveOnFailure: boolean): Promise<void> => {
    const previous = preserveOnFailure ? getAcpSessionConfigSnapshot(input.kind) : null;
    const restorePrevious = () => {
      if (previous) replaceAcpSessionConfigSnapshot(input.kind, previous.options, previous.stale, previous.savedAt);
    };
    // OpenCode account data is separated by credential/model family. Discovery
    // has no model selection yet, so do not load a session from another account.
    const existingAcpSessionId = input.kind === "opencode" ? null : lookupProviderSession(input.db, { surfaceIdentity: input.surfaceIdentity, chatKey: input.chatKey }, input.kind);
    const discoveryInput = {
      bot: input.kind,
      cwd: input.cwd ?? getCliWorkingDir(input.kind),
      conversationId: input.chatKey,
      executionMode: input.executionMode,
    } as const;
    try {
      let resolved = await discover({
        ...discoveryInput,
        existingAcpSessionId,
      });

      if (existingAcpSessionId && !advertisesCategory(resolved, category)) {
        // ACP resume does not guarantee a catalogue replay after a Bridge restart.
        // Probe a fresh transient session for the provider-owned catalogue without
        // replacing the durable conversation session binding.
        if (!preserveOnFailure) clearAcpSessionConfigSnapshot(input.kind);
        resolved = await discover({
          ...discoveryInput,
          existingAcpSessionId: null,
        });
      }

      if (preserveOnFailure && (resolved.configOptions.length === 0 || !advertisesCategory(resolved, category))) {
        restorePrevious();
        throw new Error(`Background ACP config refresh for ${input.kind} returned no ${category} options`);
      }

      if (resolved.configOptions.length > 0) {
        safePersistSnapshot(input.db, input.kind, resolved.configOptions);
      }
    } catch (error) {
      if (preserveOnFailure) restorePrevious();
      throw error;
    }
  };

  const scheduleBackgroundRefresh = (): void => {
    if (backgroundRefreshes.has(input.kind)) return;
    const backoffUntil = backgroundRefreshBackoffUntil.get(input.kind);
    if (backoffUntil !== undefined && Date.now() < backoffUntil) return;
    const refresh = runDiscover(true)
      .then(() => {
        backgroundRefreshBackoffUntil.delete(input.kind);
      })
      .catch(() => {
        backgroundRefreshBackoffUntil.set(input.kind, Date.now() + ACP_CONFIG_REFRESH_FAILURE_BACKOFF_MS);
      })
      .finally(() => {
        if (backgroundRefreshes.get(input.kind) === refresh) backgroundRefreshes.delete(input.kind);
      });
    backgroundRefreshes.set(input.kind, refresh);
  };

  if (hasAcpSessionConfigSnapshot(input.kind)) {
    if (isAcpSessionConfigSnapshotStale(input.kind)) {
      scheduleBackgroundRefresh();
    }
    return true;
  }

  const persisted = readPersistedAcpSessionConfigSnapshot(input.db, input.kind);
  if (persisted && persisted.options.some((option) => option.type === "select" && option.category === category)) {
    replaceAcpSessionConfigSnapshot(input.kind, persisted.options, [], persisted.savedAt);
    if (getAcpSessionConfigOption(input.kind, category)) {
      const now = Date.now();
      if (persisted.savedAt > now || now - persisted.savedAt >= ACP_CONFIG_SNAPSHOT_REFRESH_MS) {
        scheduleBackgroundRefresh();
      }
      return true;
    }
  }

  await runDiscover(false);
  return true;
}

export function isAcpConfigControlCommand(commandText: string): boolean {
  return controlCategory(commandText) !== null;
}

export function pendingAcpConfigBackgroundRefreshForTests(kind: string): Promise<void> | undefined {
  return backgroundRefreshes.get(kind);
}

export function clearAcpConfigRefreshBackoffForTests(kind?: string): void {
  if (kind) backgroundRefreshBackoffUntil.delete(kind);
  else backgroundRefreshBackoffUntil.clear();
}
