/**
 * PURPOSE: Types and configurations definitions for Telegram and CLI integrations.
 * INPUTS: None.
 * OUTPUTS: Type and interface exports.
 * NEIGHBORS: src/cli.ts, src/db.ts, src/index.ts, src/bridge.ts
 * LOGIC: Declares central data types representing telegram payload structures, configuration schemas, and CLI returns.
 */

import type { ProgressReporter } from "./runActivity.js";
import type { AcpSteerFn } from "./acp/client.js";

export type BotKind = "codex" | "antigravity" | "claude" | "grok" | "cursor" | "opencode";
export type RouteableBotKind = BotKind | "custom-acp";

/**
 * Configuration for the Agent Bridge.
 * Timeout values are resolved per-CLI at runtime via resolveTimeoutsForKind().
 */
export interface BridgeConfig {
  allowedUserIds: ReadonlySet<string>;
  serviceEnvFile: string | null;
  serviceKind: BotKind | null;
  pollIntervalMs: number;
  executionMode: "safe" | "trusted";
  /** Busy-lane admission policy (Issue #217): augment (default), interrupt, or queue. */
  busyMessageMode?: "augment" | "interrupt" | "queue";
  dbPath: string;
  bots: {
    codex: BotConfig;
    antigravity: BotConfig;
    claude: BotConfig;
    grok: BotConfig;
    cursor: BotConfig;
    opencode: BotConfig;
  };
}

/**
 * Configuration for an individual bot.
 */
export interface BotConfig {
  token: string | undefined;
  command: string;
  modelPreference: string[];  // [0] = default, rest = fallbacks in priority order
}

/**
 * Telegram Update object.
 */
export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/**
 * Telegram Message object.
 */
export interface TelegramMessage {
  message_id: number;
  chat: {
    id: number;
    type: string;
    title?: string;
  };
  from?: {
    id: number;
    first_name: string;
    last_name?: string;
    username?: string;
  };
  sender_chat?: {
    id: number;
    type: string;
    title?: string;
    username?: string;
  };
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  media_group_id?: string;
  message_thread_id?: number;
  reply_to_message?: {
    message_id: number;
    chat?: { id: number; type?: string };
    from?: { id: number; is_bot?: boolean; username?: string };
    message_thread_id?: number;
  };
  reply_markup?: any;
}

/**
 * Telegram Callback Query object.
 */
export interface TelegramCallbackQuery {
  id: string;
  from: {
    id: number;
    first_name: string;
    last_name?: string;
    username?: string;
  };
  message?: TelegramMessage;
  data?: string;
}

/**
 * CLI Execution Options.
 */
export interface CliOptions {
  timeoutMs?: number;
  idleTimeoutMs?: number | null;
  killGraceMs?: number;
  /** Text progress plus an optional provider-neutral structured activity side channel. */
  onProgress?: ProgressReporter;
  /** Safe provisional assistant-answer text for transient presentation only. */
  onAnswerDelta?: (text: string) => void;
  /** Explicitly classified, provider-authored interim commentary for transient presentation only. */
  onInterimCommentary?: (text: string | null, messageKey?: string) => void;
  /** Provider-owned observation hook for structured presentation decoders. */
  onProviderOutputChunk?: (text: string) => void;
  chatId?: number | string;
  stdin?: string;
  /** Extra non-secret env vars to expose to the child CLI process. */
  contextEnv?: Record<string, string>;
  bot?: RouteableBotKind;
  /** Context for BridgeEvent emission. When provided, runCliAsync emits lifecycle events. */
  eventContext?: { runId: string; bot: RouteableBotKind; chatId: string; chatKey: string; threadId?: string; serviceId?: string; acquisitionId?: string };
  /** Called with each emitted BridgeEvent. Requires eventContext to be set. */
  onEvent?: (event: import("./events/types.js").BridgeEvent) => void;
  /** Optional provider-supplied failure watch; supervisor only owns lifecycle/settlement. */
  processWatch?: CliProcessWatch;
  /**
   * Narrowly scoped opt-out of the exclusive worktree flock (Issue #177
   * /btw) for fresh side questions using provider-enforced read-only modes;
   * never set this for a normal writable execution.
   */
  bypassWorkspaceLock?: boolean;
  /** Optional provider-owned shared credential-store lock, acquired by the supervisor. */
  providerCredentialLock?: { lockFile: string; mode: "shared" | "exclusive" };
  /**
   * Live ACP steering handle registration, forwarded from the shared ACP
   * boundary only when the connected agent advertises steering support AND
   * the provider's policy opts in (issue #748). Never invoked otherwise.
   */
  onSteerReady?: (steer: AcpSteerFn) => void;
  /** Called before ACP begins its one same-session transient successor attempt. */
  onProviderRetry?: () => void | Promise<void>;
  /** Admitted Core Runs invoke the native adapter once; only standalone calls use native retry. */
  suppressTransientRetry?: boolean;
  /** Core-selected pre-submission retry; the runtime performs only the wait and native credential lock. */
  providerRetryDelayMs?: number;
}

export interface CliProcessWatchContext {
  args: string[];
  readStdout: () => string;
  onFailure: (error: Error, category?: "cli" | "timeout" | "transport" | "render" | "unknown") => void;
}

export type CliProcessWatch = (context: CliProcessWatchContext) => NodeJS.Timeout | null;

export interface RunTelemetryFallback {
  fromProvider: RouteableBotKind;
  toProvider: RouteableBotKind;
  fromModel: string | null;
  toModel: string | null;
  attempt: number;
}

/** ACP round trips observed by Bridge, not provider-internal phase timings. */
export interface AcpSetupTiming {
  sessionMode: "fresh" | "load" | "resume";
  /** Elapsed from client turn entry through initialize response. */
  initializeMs: number;
  /** Elapsed for the session/new, load or resume RPC and local setup processing. */
  sessionOpenMs: number;
  /** Total client turn entry to submission boundary, including settings/quota checks. */
  prePromptMs: number;
}

export interface RunTelemetry {
  provider: RouteableBotKind;
  model?: string | null;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number | null;
  /** Native ACP provider observations; null when the boundary wasn't observed. */
  contextStartTokens?: number | null;
  contextEndTokens?: number | null;
  contextWindowTokens?: number | null;
  contextObservedAtMs?: number | null;
  /** Contract sent on the primary turn of a settled ordinary Run. */
  executionContract?: "full" | "reminder";
  /** Explicitly disqualify evidence from changed, missing or uncertain session bindings. */
  executionContractReusable?: false;
  /** Observed before reconciliation; absent when no outcome command was advertised. */
  outcomeMissingAtPrimaryEnd?: boolean;
  outputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  durationMs?: number;
  providerDurationMs?: number;
  /** Timings for the most recent observed ACP prompt with a terminal response. */
  acpSetupTiming?: AcpSetupTiming;
  providerApiDurationMs?: number;
  turns?: number;
  stopReason?: string;
  terminalReason?: string;
  serviceTier?: string;
  toolUseCounts?: Record<string, number>;
  retryCount?: number;
  fallback?: RunTelemetryFallback;
}

/**
 * CLI Invocation result.
 */
export interface CliResult {
  /** Selection requested for the terminal invocation; not proof of negotiation. */
  requestedConfig?: { model?: string; effort?: string };
  /** Configuration confirmed by the provider, when exposed. */
  effectiveConfig?: { model?: string; effort?: string };
  text: string;
  sessionId: string | null;
  telemetry?: RunTelemetry;
  /**
   * Raw ACP StopReason ("end_turn" | "max_tokens" | "max_turn_requests" |
   * "refusal" | "cancelled") when the provider result came from an ACP turn.
   * Legacy (non-ACP) providers never set this, so callers that only check
   * `=== "cancelled"` see unchanged behavior for every existing provider.
   */
  stopReason?: string;
}
