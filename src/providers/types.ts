export const PROVIDER_IDS = ["codex", "claude", "agy", "grok", "cursor", "opencode"] as const;
export type ManagedProviderId = (typeof PROVIDER_IDS)[number];
export const ROUTEABLE_PROVIDER_IDS = [...PROVIDER_IDS, "custom-acp"] as const;
export type ProviderId = (typeof ROUTEABLE_PROVIDER_IDS)[number];

export function isManagedProviderId(value: string): value is ManagedProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

export type ProviderErrorClassification =
  | { readonly kind: "capacity_exhausted"; readonly reason: string; readonly accountWide?: true }
  | { readonly kind: "auth_required"; readonly reason: string }
  | { readonly kind: "model_unavailable"; readonly reason: string }
  | { readonly kind: "transient"; readonly reason: string }
  | { readonly kind: "fatal"; readonly reason: string }
  | { readonly kind: "unknown"; readonly reason: string };

export interface ProviderCapabilities {
  readonly interactive: boolean;
  readonly fallbackTarget: boolean;
  /** Supports buildCliInvocation's toolMode: "none" (tool-free mode). */
  /** Native-only capability; migrated ACP providers own this in AcpProviderPolicy. */
  readonly toolFree?: boolean;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly displayName: string;
  /** Native-only process identity used by legacy/native launch owners. */
  readonly executable?: string;
  /** Native-only version argv. ACP versions come from the resolved release-locked runtime. */
  readonly versionArgs?: readonly string[];
  /** Native-only default argv. ACP launch args come from the resolved release-locked runtime. */
  readonly defaultArgs?: readonly string[];
  readonly capabilities: ProviderCapabilities;
  readonly processWatch?: import("../types.js").CliProcessWatch;
}

/** CLI kind vocabulary used in fallback-chain env vars; "antigravity" maps to provider id "agy". */
export type ChainCliKind = "codex" | "claude" | "antigravity" | "grok" | "cursor" | "opencode" | "custom-acp";

// Issue #135 Phase 3B — provider runtime invocation/parsing boundary.
// Shared request/result shapes for provider runtime modules. Deliberately narrower than
// buildCliInvocation()'s full parameter set: no bot/logFile/
// homeDir, since only antigravity uses logFile/homeDir and bot is already
// implied by which runtime module is called.
export interface ProviderInvocationRequest {
  prompt: string;
  /** Same current turn with stable guidance separated on fresh setup, or delivery-only trim on a proven compact resume. */
  nativePrompt?: string;
  sessionId: string | null;
  command: string;
  model: string | null;
  /**
   * ACP-only: this model is a required caller target, not a stale-tolerant
   * interactive user override.
   */
  modelRequired?: boolean;
  /** Explicit caller reasoning selection must be negotiated or rejected. */
  effortRequired?: boolean;
  /** Resolved Workstream default intent, independent of the native messaging mirror. */
  providerDefaults?: { model: boolean; effort: boolean };
  /** Task-scoped sessions must not publish ordinary interactive config state. */
  taskScoped?: boolean;
  /** Outward Desk ACP uses the provider-native default absent an explicit user choice. */
  preferProviderDefaults?: boolean;
  executionMode: "safe" | "trusted";
  outputFormat: "json" | "stream-json" | "streaming-json" | null;
  soulContext: string | null;
  includeResponseContract?: boolean;
  attachments: string[];
  outputDir: string | null;
  effort: import("../effort.js").EffortLevel | null;
  toolMode: "default" | "none";
  /** Fresh side-question operation: request the provider documented read-only mode. */
  readOnlySideQuestion?: boolean;
}

export interface ProviderInvocation {
  command: string;
  args: string[];
  stdin?: string;
  /** Whether this invocation continues or establishes native provider state. */
  nativeSessionMode: "fresh" | "resume";
  /** Process transport. One-shot stdout collection is the default CLI path. */
  transport?: "oneshot" | "acp-stdio";
  /**
   * ACP-stdio only: the fully seeded prompt (execution-contract/slash-guard
   * applied by seedFreshExecutionContract). ACP has no args/stdin to carry it,
   * so callers building the real ACP request must prefer this over their own
   * unseeded prompt text.
   */
  prompt?: string;
  nativePrompt?: string;
}

// Issue #135 Phase 3C — Antigravity is the only provider using logFile/
// homeDir (state-dir bootstrap, settings.json model override, conversation
// log scanning), so those two fields extend the shared request only here
// rather than widening ProviderInvocationRequest for every provider.
export interface AntigravityInvocationRequest extends ProviderInvocationRequest {
  logFile: string | null;
  homeDir: string;
}
