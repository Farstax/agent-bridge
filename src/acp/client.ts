import * as acp from "@agentclientprotocol/sdk/unstable";
import type {
  AgentApp,
  ClientContext,
  ContentBlock,
  InitializeResponse,
  NewSessionResponse,
  PromptResponse,
  QuotaStatusResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  StopReason,
  Stream,
  Usage,
} from "@agentclientprotocol/sdk/unstable";
import { Readable, Writable } from "node:stream";
import type { AcpSetupTiming } from "../types.js";
import { bridgeInitializeRequest } from "./capabilities.js";
import { mapAcpPermissionRequest } from "./permissions.js";
import { AcpReplayGate, liveDeliveryMessages, liveDeliveryText, type AcpObservedUpdate } from "./replay.js";
import { createLogicalPreviewTextStream, reconstructLogicalMessages, renderLogicalMessages } from "./logicalMessages.js";
import { createAcpEventTrace } from "./eventTrace.js";
import {
  planAcpSessionConfig,
  type AcpSessionConfigIntent,
  type AcpSessionConfigOptionSnapshot,
  type AcpStaleSessionConfigValue,
} from "./sessionConfig.js";

export type AcpSessionMode = AcpSetupTiming["sessionMode"];
const ACP_SYSTEM_ERROR_DIAGNOSTIC_MAX_CHARS = 2_000;

/**
 * Some ACP agents report an in-band failure as ordinary assistant text
 * followed by a clean `end_turn` stop, with no structural marker equivalent
 * to Codex's `threadStatus.type`. Left unhandled, that text is delivered to
 * the user as if it were a genuine, successful answer, and the failure never
 * reaches classification/fallback. This is a bounded list of exact known
 * failure-text shapes, not a broad heuristic -- add an entry only for a
 * confirmed, reproduced failure text, never a guessed pattern.
 */
const IN_BAND_FAILURE_TEXT_MARKERS: Readonly<Record<string, readonly RegExp[]>> = {
  // Antigravity (Agy): the resumed session's checkpoint no longer exists.
  agy: [/could not find doneCh for checkpoint/i],
};

// Agy's complete terminal logical message is the banner and nothing else,
// so a quoted excerpt or an answer discussing quotas never matches.
const AGY_QUOTA_BANNER =
  /^\s*Usage Limit Reached\s+You have reached your current quota for this period\.(?:\s+Your limit will reset in ((?:\d+ (?:days?|hours?|minutes?)(?:, | and )?)+)\.?)?\s*$/i;

// Whole-message Agy quota variant; avoid matching quoted discussions.
// Agy 1.5.15 prefixes a warning sign and appends an upgrade hint and a compact
// reset such as "Resets in 115h15m3s."
const AGY_INDIVIDUAL_QUOTA_BANNER =
  /^\s*(?:⚠\uFE0F?\s*)?Individual quota reached\.?(?:\s+Please upgrade your subscription to increase your limits\.)?(?:\s+Resets in ((?:\d+[hms])+)\.?)?\s*$/i;

function relativeResetMs(text: string): number | null {
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+) (day|hour|minute)/gi)) {
    total += Number(n) * ({ day: 86_400_000, hour: 3_600_000, minute: 60_000 }[unit!.toLowerCase() as "day"]);
  }
  for (const [, n, unit] of text.matchAll(/(\d+)([hms])(?![a-z])/gi)) {
    total += Number(n) * ({ h: 3_600_000, m: 60_000, s: 1_000 }[unit!.toLowerCase() as "h"]);
  }
  return total > 0 ? total : null;
}

function inBandFailureDiagnostic(providerId: string | undefined, liveText: string, terminalText: string): AcpSystemError | null {
  if (providerId === "agy") {
    const banner = AGY_QUOTA_BANNER.exec(terminalText) ?? AGY_INDIVIDUAL_QUOTA_BANNER.exec(terminalText);
    if (banner) {
      const ms = banner[1] ? relativeResetMs(banner[1]) : null;
      return new AcpSystemError(terminalText, "usageLimitExceeded", ms === null ? undefined : new Date(Date.now() + ms).toISOString());
    }
  }
  const markers = providerId ? IN_BAND_FAILURE_TEXT_MARKERS[providerId] : undefined;
  return markers?.some((marker) => marker.test(liveText)) ? new AcpSystemError(liveText) : null;
}

export class AcpSystemError extends Error {
  readonly data: { readonly acpSystemError: true; readonly message: string; readonly codexErrorInfo?: string; readonly capacityResetsAt?: string };

  /**
   * `codexErrorInfo` routes this error through the same structured
   * classification path as a real Codex error response (see
   * ACP_CODEX_ERROR_INFO_KIND in errorClassification.ts) instead of
   * free-text pattern matching, for the in-band thread statuses
   * (`usageLimited`/`budgetLimited`) Codex's own protocol already
   * distinguishes from a generic `systemError`.
   */
  constructor(diagnostic: string, codexErrorInfo?: string, capacityResetsAt?: string) {
    const bounded = diagnostic.trim().slice(0, ACP_SYSTEM_ERROR_DIAGNOSTIC_MAX_CHARS)
      || "ACP session reported a system error";
    super(bounded);
    this.name = "AcpSystemError";
    this.data = { acpSystemError: true, message: bounded, ...(codexErrorInfo ? { codexErrorInfo } : {}), ...(capacityResetsAt ? { capacityResetsAt } : {}) };
  }
}

/** Legacy/exact ACP config request retained for callers that already own an opaque config id/value. */
export interface AcpSessionConfigValue {
  readonly configId: string;
  readonly value: string;
}

export type AcpSessionConfigRequest = AcpSessionConfigValue | AcpSessionConfigIntent;

export interface AcpRetainedEvent {
  readonly kind: "session_update" | "permission" | "stop";
  readonly channel: "replay" | "live";
  readonly notification?: SessionNotification;
  readonly stopReason?: StopReason;
  /** Retain protocol evidence while preventing error text from becoming provisional answer UI. */
  readonly presentationSuppressed?: boolean;
  /** What the agent asked for and what Bridge decided, not merely that a permission event happened. */
  readonly permissionRequest?: RequestPermissionRequest;
  readonly permissionResponse?: RequestPermissionResponse;
  /** The parent/root ACP session for this Bridge turn, and how that session was entered. */
  readonly acpSessionId?: string;
  readonly sessionMode?: AcpSessionMode;
}

export interface AcpTurnInput {
  /** Bridge provider id; scopes provider-specific in-band failure detection. */
  readonly providerId?: string;
  readonly cwd: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly existingAcpSessionId: string | null;
  readonly prompt: string | ContentBlock | ContentBlock[];
  /** Stable append instructions, optionally with equivalent fresh or cadence-proven compact turn content. */
  readonly systemInstructions?: { readonly text: string; readonly freshPrompt?: string | ContentBlock | ContentBlock[]; readonly resumedPrompt?: string | ContentBlock | ContentBlock[] };
  readonly executionMode: "safe" | "trusted";
  /** Provider-owned session metadata forwarded on new/load/resume. */
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
  /** Requested standard ACP session mode. Applied only when the agent advertises it. */
  readonly sessionModeId?: string;
  /**
   * Standard ACP session configuration. Semantic intents resolve only against
   * agent-advertised categories/options; exact configId/value requests remain
   * available for already-negotiated callers.
   */
  readonly sessionConfig?: readonly AcpSessionConfigRequest[];
  /** Standard ACP authentication method selected from workspace-local policy. */
  readonly authenticateMethodId?: string;
  readonly abortRequested?: () => boolean;
  /** Called once, immediately before `session/prompt` is sent. */
  readonly onPromptSubmitted?: (sessionId: string) => void;
  /** Provider-owned evaluation of fresh, same-connection quota evidence. */
  readonly quotaFailure?: (status: QuotaStatusResponse, config: readonly AcpSessionConfigOptionSnapshot[]) => string | null;
  readonly signal?: AbortSignal;
  readonly stream?: Stream;
  readonly peer?: AgentApp;
  readonly onLiveText?: (text: string) => void;
  readonly onEvent?: (event: AcpRetainedEvent) => void;
  /** Session/config negotiation only: never dispatch session/prompt. */
  readonly setupOnly?: boolean;
  /**
   * Called once, synchronously before the turn's `session/prompt` request is
   * sent, with a live steering handle — but only when the connected agent
   * advertised `_meta.steering.supported` on `initialize`. Callers (Bridge's
   * augment policy) use the handle to inject a follow-up message into this
   * exact in-flight turn instead of cancelling/restarting it. Never invoked
   * for an agent that does not advertise support.
   */
  readonly onSteerReady?: (steer: AcpSteerFn) => void;
}

export type AcpSessionSetupInput = Omit<AcpTurnInput, "prompt" | "setupOnly" | "onLiveText" | "onSteerReady">;

/**
 * Outcome of the ACP steering extension's `_session/steering` request.
 * `injected` means the message was delivered into the still-running turn.
 * `promptRequired` (returned only when the request opts in via
 * `_meta.steering.idleBehavior: "promptRequired"`) means the turn had already
 * settled — the agent did no work, and the caller keeps ownership of the
 * message and must resubmit it through a normal `session/prompt`.
 * `startedNewTurn` is the legacy non-opt-in idle behavior; Bridge always opts
 * in, so seeing it here indicates the agent started a detached turn Bridge
 * does not own and callers must treat this as a hard failure, not a silent
 * fallback.
 */
export type AcpSteerOutcome =
  | { readonly outcome: "injected" }
  | { readonly outcome: "promptRequired"; readonly reason: "noRunningTurn" }
  | { readonly outcome: "startedNewTurn" };

export type AcpSteerFn = (prompt: AcpTurnInput["prompt"]) => Promise<AcpSteerOutcome>;

/** ACP v1 context-window usage: tokens currently in context vs the window size. Not per-turn consumption. */
export interface AcpContextUsage {
  readonly used: number;
  readonly size: number;
}

export interface AcpTurnResult {
  readonly conversationId: string;
  readonly runId: string;
  readonly acpSessionId: string;
  readonly sessionMode: AcpSessionMode;
  readonly stopReason: StopReason;
  readonly liveText: string;
  readonly events: readonly AcpRetainedEvent[];
  readonly updates: readonly AcpObservedUpdate[];
  /** Final complete config state after set_config_option responses and live config updates. */
  readonly configOptions: readonly AcpSessionConfigOptionSnapshot[];
  /** Non-required user selections that disappeared from the live agent catalog. */
  readonly staleSessionConfig: readonly AcpStaleSessionConfigValue[];
  /** Actual turn/prompt token consumption, only when the agent supplies PromptResponse.usage. */
  readonly usage?: Usage;
  /** Last current-session occupancy received before requesting the prompt. */
  readonly contextUsageAtStart?: AcpContextUsage;
  /** Latest valid current-session occupancy observed during setup or the prompt. */
  readonly contextUsage?: AcpContextUsage;
  /** Receipt time of the final *post-submission* context update, when observed. */
  readonly contextObservedAtMs?: number;
  readonly initialize: InitializeResponse;
  readonly setupTiming?: AcpSetupTiming;
  /** Fresh session setup succeeded and stable text was omitted from the submitted turn. */
  readonly nativePromptUsed?: true;
}

type SessionModeState = {
  readonly currentModeId?: string;
  readonly availableModes?: readonly { readonly id: string }[];
};

type SessionSetupState = {
  readonly modes?: SessionModeState | null;
  readonly configOptions?: readonly AcpSessionConfigOptionSnapshot[] | null;
};

function promptBlocks(prompt: AcpTurnInput["prompt"]): ContentBlock[] {
  if (typeof prompt === "string") return [{ type: "text", text: prompt }];
  return Array.isArray(prompt) ? prompt : [prompt];
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("ACP turn aborted before prompt submission");
}

function agentSupportsResume(init: InitializeResponse): boolean {
  return Boolean(init.agentCapabilities?.sessionCapabilities?.resume);
}

function agentSupportsLoad(init: InitializeResponse): boolean {
  return Boolean(init.agentCapabilities?.loadSession);
}

/**
 * Resolves live-turn steering support from the agent's own InitializeResponse
 * `_meta.steering.supported` flag (the ACP steering extension contract), never
 * from a provider-name check. Fails closed on any missing/malformed shape.
 */
export function agentSupportsSteering(init: InitializeResponse): boolean {
  const meta = init._meta;
  if (!meta || typeof meta !== "object") return false;
  const steering = (meta as Record<string, unknown>).steering;
  if (!steering || typeof steering !== "object") return false;
  return (steering as Record<string, unknown>).supported === true;
}

/** Custom (extension) request method name per the ACP steering wire protocol. */
const STEER_METHOD = "_session/steering";

/**
 * Sends `_session/steering`, always opting into the host-owned idle fallback
 * (`idleBehavior: "promptRequired"`) so an idle session returns `promptRequired`
 * instead of silently starting a detached turn Bridge would not own.
 */
function steerAcpSession(agent: ClientContext, sessionId: string, prompt: AcpTurnInput["prompt"]): Promise<AcpSteerOutcome> {
  return agent.request<AcpSteerOutcome>(STEER_METHOD, {
    sessionId,
    prompt: promptBlocks(prompt),
    _meta: { steering: { idleBehavior: "promptRequired" } },
  });
}

function sessionSetupState(value: unknown): SessionSetupState {
  return value && typeof value === "object" ? value as SessionSetupState : {};
}

function isSemanticConfigRequest(value: AcpSessionConfigRequest): value is AcpSessionConfigIntent {
  return "category" in value;
}

function threadStatusType(notification: SessionNotification): string | undefined {
  const update = notification.update as unknown as {
    sessionUpdate?: string;
    threadStatus?: { type?: string };
    _meta?: {
      codex?: { threadStatus?: { type?: string } };
      threadStatus?: { type?: string };
    };
  };
  if (update.sessionUpdate !== "session_info_update") return undefined;
  return update.threadStatus?.type
    ?? update._meta?.codex?.threadStatus?.type
    ?? update._meta?.threadStatus?.type;
}

function systemErrorUpdate(notification: SessionNotification): boolean {
  return threadStatusType(notification) === "systemError";
}

/**
 * Codex's own protocol distinguishes a genuine quota condition
 * (`usageLimited`/`budgetLimited`) from a generic backend hiccup
 * (`systemError`, handled separately by systemErrorDiagnostic). Detecting it
 * structurally here -- rather than leaving it to fall through to
 * systemErrorDiagnostic's free-text classification -- avoids the reverse of
 * the #876 bug: a real quota condition getting misclassified as transient
 * just because its accompanying message text doesn't match a capacity regex.
 */
function usageLimitedThreadStatus(notification: SessionNotification): boolean {
  const status = threadStatusType(notification);
  return status === "usageLimited" || status === "budgetLimited";
}

function diagnosticTextAfterMarker(
  updates: readonly AcpObservedUpdate[],
  sessionId: string,
  isMarker: (notification: SessionNotification) => boolean,
): string | null {
  let seen = false;
  const after: SessionNotification["update"][] = [];
  for (const observed of updates) {
    if (observed.channel !== "live" || observed.notification.sessionId !== sessionId) continue;
    if (isMarker(observed.notification)) {
      seen = true;
      continue;
    }
    if (seen) after.push(observed.notification.update);
  }
  if (!seen) return null;
  return renderLogicalMessages(reconstructLogicalMessages(after)).slice(0, ACP_SYSTEM_ERROR_DIAGNOSTIC_MAX_CHARS);
}

function systemErrorDiagnostic(
  updates: readonly AcpObservedUpdate[],
  sessionId: string,
): string | null {
  return diagnosticTextAfterMarker(updates, sessionId, systemErrorUpdate);
}

function usageLimitedDiagnostic(
  updates: readonly AcpObservedUpdate[],
  sessionId: string,
): string | null {
  return diagnosticTextAfterMarker(updates, sessionId, usageLimitedThreadStatus);
}

/**
 * claude-agent-acp pushes live rate-limit telemetry via a `usage_update`
 * notification carrying `_meta["_claude/rateLimit"]` (the Claude Agent SDK's
 * SDKRateLimitInfo: `status: "allowed" | "allowed_warning" | "rejected"`),
 * independent of whether the current turn ultimately succeeds or fails --
 * unlike Codex's in-band systemError/usageLimited, this is proactive
 * telemetry, not itself a failure signal. `status: "rejected"` is Claude's
 * structured "you are currently rate-limited" signal; when a turn also then
 * fails, that's stronger, unambiguous evidence than free-text matching on
 * whatever error message the SDK/Anthropic API happens to surface.
 */
function claudeRateLimitRejected(notification: SessionNotification): string | null {
  const update = notification.update as unknown as {
    sessionUpdate?: string;
    _meta?: { "_claude/rateLimit"?: { status?: string; resetsAt?: string } };
  };
  if (update.sessionUpdate !== "usage_update" || update._meta?.["_claude/rateLimit"]?.status !== "rejected") return null;
  const reset = update._meta["_claude/rateLimit"]?.resetsAt;
  return typeof reset === "string" ? reset : "rejected";
}

/**
 * Reuses the same structured-error-kind channel classifyProviderError already
 * trusts ahead of free-text matching (see ACP_CODEX_ERROR_INFO_KIND in
 * errorClassification.ts) rather than inventing a second, provider-specific
 * field -- that check is already provider-agnostic in practice (it fires
 * before providerId is consulted), so this is a deliberate reuse, not a
 * naming mistake.
 */
function withStructuredCapacityErrorInfo(error: unknown, capacityResetsAt: string | null): Error {
  const normalized = error instanceof Error ? error : new Error(String(error));
  const existingData = (normalized as { data?: unknown }).data;
  Object.assign(normalized, {
    data: {
      ...(existingData && typeof existingData === "object" ? existingData : {}),
      codexErrorInfo: "usageLimitExceeded",
      ...(capacityResetsAt && capacityResetsAt !== "rejected" ? { capacityResetsAt } : {}),
    },
  });
  return normalized;
}

async function applySessionSettings(
  agent: ClientContext,
  sessionId: string,
  state: SessionSetupState,
  input: Pick<AcpTurnInput, "sessionModeId" | "sessionConfig">,
): Promise<{
  configOptions: readonly AcpSessionConfigOptionSnapshot[];
  stale: readonly AcpStaleSessionConfigValue[];
}> {
  if (input.sessionModeId) {
    const modes = state.modes;
    if (!modes?.availableModes?.some((mode) => mode.id === input.sessionModeId)) {
      throw new Error(`ACP agent did not advertise session mode "${input.sessionModeId}"`);
    }
    if (modes.currentModeId !== input.sessionModeId) {
      await agent.request(acp.methods.agent.session.setMode, {
        sessionId,
        modeId: input.sessionModeId,
      });
    }
  }

  let configOptions = state.configOptions ?? [];
  const stale: AcpStaleSessionConfigValue[] = [];
  for (const requested of input.sessionConfig ?? []) {
    if (isSemanticConfigRequest(requested)) {
      const plan = planAcpSessionConfig(configOptions, [requested]);
      stale.push(...plan.stale);
      for (const selection of plan.selections) {
        const option = configOptions.find((candidate) => candidate.id === selection.configId);
        if (option?.currentValue === selection.value) continue;
        const updated = await agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: selection.configId,
          value: selection.value,
        });
        const next = sessionSetupState(updated).configOptions;
        // ACP returns the complete configuration set after every change. Replace,
        // never merge, so dependent selectors cannot leave stale local state.
        if (next) configOptions = next;
        if (requested.required && (!next || !next.some(candidate => candidate.id === selection.configId && candidate.currentValue === selection.value))) {
          throw new Error(`ACP agent did not confirm required ${selection.category} session configuration`);
        }
      }
      continue;
    }

    const option = configOptions.find((candidate) => candidate.id === requested.configId);
    if (!option) {
      throw new Error(`ACP agent did not advertise session config option "${requested.configId}"`);
    }
    if (option.options && !option.options.some((candidate) => candidate.value === requested.value)) {
      throw new Error(
        `ACP session config option "${requested.configId}" does not support value "${requested.value}"`,
      );
    }
    if (option.currentValue === requested.value) continue;
    const updated = await agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: requested.configId,
      value: requested.value,
    });
    const next = sessionSetupState(updated).configOptions;
    if (next) configOptions = next;
  }
  // Later selector changes can invalidate an earlier required model.
  for (const requested of input.sessionConfig ?? []) {
    if (isSemanticConfigRequest(requested) && requested.required && requested.explicitValue
        && !configOptions.some(option => option.category === requested.category && option.currentValue === requested.explicitValue)) {
      throw new Error(`ACP agent did not confirm required ${requested.category} session configuration`);
    }
  }
  return { configOptions, stale };
}

/**
 * Text and resource links are baseline-supported by ACP v1. Media and embedded
 * resources are gated by negotiated promptCapabilities — fail closed with a
 * precise error before dispatch rather than silently dropping unsupported input.
 */
function assertPromptCapabilities(blocks: readonly ContentBlock[], init: InitializeResponse): void {
  const caps = init.agentCapabilities?.promptCapabilities;
  for (const block of blocks) {
    if (block.type === "text" || block.type === "resource_link") continue;
    if (block.type === "image" && caps?.image) continue;
    if (block.type === "audio" && caps?.audio) continue;
    if (block.type === "resource" && caps?.embeddedContext) continue;
    throw new Error(
      `ACP agent does not support prompt content block type "${block.type}" `
      + `(negotiated promptCapabilities: ${JSON.stringify(caps ?? {})})`,
    );
  }
}

/** Actual turn consumption comes only from PromptResponse.usage; usage_update never fabricates it. */
function usageFrom(response: PromptResponse): Usage | undefined {
  return response.usage ?? undefined;
}

type TimestampedAcpUpdate = AcpObservedUpdate & { readonly contextObservedAtMs?: number };

/** ACP v1 usage_update.used/size describe context-window occupancy, not per-turn consumption. */
function contextUsageFrom(
  updates: readonly TimestampedAcpUpdate[],
  sessionId: string,
  startIndex = 0,
): { usage: AcpContextUsage; observedAtMs: number } | undefined {
  for (let i = updates.length - 1; i >= startIndex; i -= 1) {
    const observed = updates[i];
    if (observed.notification.sessionId !== sessionId || observed.contextObservedAtMs === undefined) continue;
    const update = observed.notification.update;
    if (update.sessionUpdate === "usage_update" && Number.isSafeInteger(update.used) && update.used >= 0
      && Number.isSafeInteger(update.size) && update.size > 0) {
      return { usage: { used: update.used, size: update.size }, observedAtMs: observed.contextObservedAtMs };
    }
  }
  return undefined;
}

export function nodeStdioStream(stdin: Writable, stdout: Readable): Stream {
  return acp.ndJsonStream(
    Writable.toWeb(stdin),
    Readable.toWeb(stdout) as ReadableStream<Uint8Array>,
  );
}

export async function runAcpTurn(input: AcpTurnInput): Promise<AcpTurnResult> {
  if (!input.stream && !input.peer) {
    throw new Error("ACP turn requires a stdio stream or in-process agent");
  }
  if (input.existingAcpSessionId && input.existingAcpSessionId === input.conversationId) {
    throw new Error("ACP session id must not equal the Bridge conversation id");
  }

  const setupStartedAt = performance.now();
  const gate = new AcpReplayGate();
  const trace = createAcpEventTrace(input.runId);
  const updates: TimestampedAcpUpdate[] = [];
  const events: AcpRetainedEvent[] = [];
  const liveMessages = createLogicalPreviewTextStream();
  let latestConfigOptions: readonly AcpSessionConfigOptionSnapshot[] = [];
  // Set by execute() before any notification/permission request can arrive
  // for the corresponding parent session, so remember() can tag child events
  // with their owning root turn while notification.sessionId remains the
  // actual root/child protocol session id.
  let currentAcpSessionId: string | undefined;
  let currentSessionMode: AcpSessionMode | undefined;
  // This local boundary is separate from the externally recorded callback:
  // an abort before it is true must settle the ACP connection, while a later
  // abort remains a provider-native session/cancel request and can return its
  // normal `stopReason: cancelled` result.
  let promptSubmitted = false;
  let rootSystemErrorSeen = false;
  let rootClaudeRateLimitRejectedSeen = false;
  let rootClaudeCapacityResetsAt: string | null = null;

  const remember = (event: AcpRetainedEvent) => {
    const tagged: AcpRetainedEvent = {
      ...event,
      ...(currentAcpSessionId ? { acpSessionId: currentAcpSessionId } : {}),
      ...(currentSessionMode ? { sessionMode: currentSessionMode } : {}),
    };
    events.push(tagged);
    input.onEvent?.(tagged);
  };

  const clientApp = acp.client({ name: "agent-bridge" })
    .onNotification(
      acp.methods.client.session.update,
      { parse: (params) => params as SessionNotification },
      (ctx) => {
        const observed = gate.observe(ctx.params);
        // Parsed ACP update boundary: trace before replay/presentation policy or reconstruction.
        trace?.observe(observed.notification.sessionId, observed.notification.update);
        // Session notices are diagnostics, never assistant text. Retain only
        // bounded, non-content metadata so generic event/history consumers
        // cannot accidentally display or persist the provider's warning body.
        if (observed.notification.update.sessionUpdate === "notice") {
          const severity = (observed.notification.update as { severity?: unknown }).severity;
          const safeSeverity = severity === "warning" || severity === "error" ? severity : "info";
          const sanitized = {
            channel: observed.channel,
            notification: {
              sessionId: observed.notification.sessionId,
              update: {
                sessionUpdate: "notice",
                severity: safeSeverity,
                title: "Provider notice",
              } as SessionNotification["update"],
            },
          };
          updates.push(sanitized);
          remember({
            kind: "session_update",
            channel: sanitized.channel,
            notification: sanitized.notification,
          });
          return;
        }
        // session/load replays history; a receipt of old usage is not current occupancy.
        updates.push(observed.channel === "live" && observed.notification.update.sessionUpdate === "usage_update"
          ? { ...observed, contextObservedAtMs: Date.now() }
          : observed);
        const isRootLive = observed.channel === "live"
          && Boolean(currentAcpSessionId)
          && observed.notification.sessionId === currentAcpSessionId;
        if (isRootLive && systemErrorUpdate(observed.notification)) rootSystemErrorSeen = true;
        const claudeRateLimit = isRootLive ? claudeRateLimitRejected(observed.notification) : null;
        if (claudeRateLimit) {
          rootClaudeRateLimitRejectedSeen = true;
          if (claudeRateLimit !== "rejected") rootClaudeCapacityResetsAt = claudeRateLimit;
        }
        const payload = observed.notification.update;
        const suppressPresentation = isRootLive
          && rootSystemErrorSeen
          && payload.sessionUpdate === "agent_message_chunk";
        remember({
          kind: "session_update",
          channel: observed.channel,
          notification: observed.notification,
          ...(suppressPresentation ? { presentationSuppressed: true } : {}),
        });
        const update = observed.notification.update as unknown as {
          sessionUpdate?: string;
          configOptions?: readonly AcpSessionConfigOptionSnapshot[];
        };
        if (
          currentAcpSessionId
          && observed.notification.sessionId === currentAcpSessionId
          && update.sessionUpdate === "config_option_update"
          && update.configOptions
        ) {
          // Agent-originated changes carry the complete list too. Treat them as
          // authoritative even if they arrive while loading/replaying a session.
          latestConfigOptions = update.configOptions;
        }
        if (!isRootLive || suppressPresentation) return;
        // Native subagent output is retained for structured lifecycle/activity,
        // but only the parent/root ACP session may feed human-facing live text.
        const liveFragment = liveMessages(payload);
        if (liveFragment) input.onLiveText?.(liveFragment);
      },
    )
    .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
      const response = mapAcpPermissionRequest(ctx.params, {
        executionMode: input.executionMode,
        abortRequested: Boolean(input.abortRequested?.() || input.signal?.aborted),
      });
      remember({
        kind: "permission",
        channel: "live",
        permissionRequest: ctx.params,
        permissionResponse: response,
      });
      return response;
    });

  const execute = async (agent: ClientContext): Promise<AcpTurnResult> => {
    const initialize = await agent.request(acp.methods.agent.initialize, bridgeInitializeRequest(input.providerId));
    const initializeMs = Math.round(performance.now() - setupStartedAt);
    if (input.authenticateMethodId) {
      const method = initialize.authMethods?.find((candidate) => candidate.id === input.authenticateMethodId);
      if (!method) {
        throw new Error(`ACP agent did not advertise authentication method "${input.authenticateMethodId}"`);
      }
      if ("type" in method && method.type === "terminal") {
        throw new Error(`ACP authentication method "${input.authenticateMethodId}" requires an interactive terminal`);
      }
      await agent.request(acp.methods.agent.authenticate, { methodId: input.authenticateMethodId });
    }

    // ACP's session capability covers new/load/resume, not only creation.
    // Resend the same append value; omitted/null may reset it to defaults.
    // If setup rejects the advertised mode, do not retry without it.
    const advertised = initialize.agentCapabilities?.sessionCapabilities?.systemPrompt;
    const native = input.systemInstructions && advertised != null && typeof advertised === "object" && !Array.isArray(advertised)
      ? input.systemInstructions : undefined;
    const sessionParams = {
      cwd: input.cwd,
      mcpServers: [] as [],
      ...(input.sessionMeta ? { _meta: input.sessionMeta } : {}),
      ...(native ? { systemPrompt: { mode: "append" as const, content: [{ type: "text" as const, text: native.text }] } } : {}),
    };
    let acpSessionId = input.existingAcpSessionId;
    let sessionMode: AcpSessionMode = "fresh";
    let setupState: SessionSetupState = {};

    const sessionOpenStartedAt = performance.now();
    if (acpSessionId && agentSupportsResume(initialize)) {
      sessionMode = "resume";
      currentAcpSessionId = acpSessionId;
      currentSessionMode = sessionMode;
      // ACP v1: session/resume resumes a live connection and does not
      // replay previous messages, so any update observed here (there
      // should be none) stays on the live channel, unlike session/load.
      setupState = sessionSetupState(await agent.request(acp.methods.agent.session.resume, {
        sessionId: acpSessionId,
        ...sessionParams,
      }));
    } else if (acpSessionId && agentSupportsLoad(initialize)) {
      sessionMode = "load";
      currentAcpSessionId = acpSessionId;
      currentSessionMode = sessionMode;
      gate.beginLoad();
      setupState = sessionSetupState(await agent.request(acp.methods.agent.session.load, {
        sessionId: acpSessionId,
        ...sessionParams,
      }));
      gate.endLoad();
    } else if (acpSessionId) {
      throw new Error("ACP agent does not support resume or load for an existing session");
    } else {
      const created = await agent.request(acp.methods.agent.session.new, sessionParams) as NewSessionResponse;
      acpSessionId = created.sessionId;
      setupState = sessionSetupState(created);
      sessionMode = "fresh";
      if (acpSessionId === input.conversationId) {
        throw new Error("ACP session id must not equal the Bridge conversation id");
      }
      currentAcpSessionId = acpSessionId;
      currentSessionMode = sessionMode;
    }

    const sessionOpenMs = Math.round(performance.now() - sessionOpenStartedAt);

    if (!acpSessionId) throw new Error("ACP session id missing after session setup");
    // A load/resume may replay authoritative config_option_update notifications
    // while returning no configOptions of its own. Preserve that projected
    // catalogue unless the setup response explicitly supplied a replacement.
    if (setupState.configOptions != null) latestConfigOptions = setupState.configOptions;
    const effectiveSetupState = setupState.configOptions != null
      ? setupState
      : { ...setupState, configOptions: latestConfigOptions };
    const applied = await applySessionSettings(agent, acpSessionId, effectiveSetupState, input);
    latestConfigOptions = applied.configOptions;

    if (input.setupOnly) {
      return {
        conversationId: input.conversationId,
        runId: input.runId,
        acpSessionId,
        sessionMode,
        stopReason: "end_turn",
        liveText: "",
        events,
        updates,
        configOptions: latestConfigOptions,
        staleSessionConfig: applied.stale,
        contextUsage: contextUsageFrom(updates, acpSessionId)?.usage,
        initialize,
      };
    }

    // A changed prompt on load/resume can take effect only after native
    // compaction. A successful setup is not proof that it is effective yet.
    // The resumed variant requires the caller's existing durable full seed;
    // unlike a fresh native-only turn it does not invalidate that witness.
    const alternate = sessionMode === "fresh" ? native?.freshPrompt : native?.resumedPrompt;
    const nativePromptUsed = sessionMode === "fresh" && alternate !== undefined;
    const blocks = promptBlocks(alternate ?? input.prompt);
    assertPromptCapabilities(blocks, initialize);

    let quotaFailure: string | null = null;
    if (input.quotaFailure && initialize.agentCapabilities?.quota
        && !input.signal?.aborted && !input.abortRequested?.()) {
      // Read only, after authoritative session configuration. Unavailable quota
      // information must not prevent an otherwise authorised provider attempt.
      const timeout = AbortSignal.timeout(2_000);
      const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
      const status = await agent.request(acp.methods.agent.quota.status, {}, {
        cancellationSignal: signal, stopWaitingOnCancel: true,
      }).catch(() => null);
      if (status) quotaFailure = input.quotaFailure(status, latestConfigOptions);
    }

    // Stop/lost authority takes precedence even when it arrives during the read.
    // Setup alone is not a submitted native-only turn: leave nativePromptUsed
    // absent. Cancelled Runs cannot seed the completed-history cadence witness.
    if (input.signal?.aborted || input.abortRequested?.()) {
      remember({ kind: "stop", channel: "live", stopReason: "cancelled" });
      return {
        conversationId: input.conversationId,
        runId: input.runId,
        acpSessionId,
        sessionMode,
        stopReason: "cancelled",
        liveText: liveDeliveryText(updates, acpSessionId),
        events,
        updates,
        configOptions: latestConfigOptions,
        staleSessionConfig: applied.stale,
        contextUsage: contextUsageFrom(updates, acpSessionId)?.usage,
        initialize,
      };
    }

    if (quotaFailure) throw new AcpSystemError(quotaFailure, "usageLimitExceeded");

    const cancel = () => {
      void agent.notify(acp.methods.agent.session.cancel, { sessionId: acpSessionId });
    };
    input.signal?.addEventListener("abort", cancel, { once: true });

    if (input.onSteerReady && agentSupportsSteering(initialize)) {
      const sessionIdForSteering = acpSessionId;
      input.onSteerReady((prompt) => steerAcpSession(agent, sessionIdForSteering, prompt));
    }

    const contextUsageAtStart = contextUsageFrom(updates, acpSessionId)?.usage;
    const promptStartIndex = updates.length;
    // Evidence for recovery owners: from here the provider may have started the task.
    const setupTiming = { sessionMode, initializeMs, sessionOpenMs, prePromptMs: Math.round(performance.now() - setupStartedAt) };
    promptSubmitted = true;
    input.onPromptSubmitted?.(acpSessionId);
    const requestPrompt = () => agent.request(acp.methods.agent.session.prompt, {
      sessionId: acpSessionId,
      prompt: blocks,
    }, input.signal ? { cancellationSignal: input.signal } : undefined);
    let promptResponse: Awaited<ReturnType<typeof requestPrompt>>;
    try {
      promptResponse = await requestPrompt();
    } catch (error) {
      throw rootClaudeRateLimitRejectedSeen ? withStructuredCapacityErrorInfo(error, rootClaudeCapacityResetsAt) : error;
    }

    remember({ kind: "stop", channel: "live", stopReason: promptResponse.stopReason });
    trace?.terminal(acpSessionId, promptResponse.stopReason);

    // Cancellation/fencing wins over provider status. Otherwise an ACP agent
    // that reports a systemError in-band must fail before answer selection so
    // diagnostic text cannot be promoted to an authoritative final answer.
    if (promptResponse.stopReason !== "cancelled" && promptResponse.stopReason !== "refusal") {
      const usageLimited = usageLimitedDiagnostic(updates, acpSessionId);
      if (usageLimited !== null) throw new AcpSystemError(usageLimited, "usageLimitExceeded");
      const diagnostic = systemErrorDiagnostic(updates, acpSessionId);
      if (diagnostic !== null) throw new AcpSystemError(diagnostic);
    }

    const messages = liveDeliveryMessages(updates, acpSessionId);
    const liveText = renderLogicalMessages(messages);
    if (promptResponse.stopReason !== "cancelled" && promptResponse.stopReason !== "refusal") {
      const inBandFailure = inBandFailureDiagnostic(input.providerId, liveText, messages.at(-1)?.text ?? "");
      if (inBandFailure !== null) throw inBandFailure;
    }
    const contextAtEnd = contextUsageFrom(updates, acpSessionId, promptStartIndex);
    return {
      conversationId: input.conversationId,
      runId: input.runId,
      acpSessionId,
      sessionMode,
      stopReason: promptResponse.stopReason,
      liveText,
      events,
      updates,
      configOptions: latestConfigOptions,
      staleSessionConfig: applied.stale,
      usage: usageFrom(promptResponse),
      contextUsageAtStart,
      contextUsage: contextAtEnd?.usage ?? contextUsageAtStart,
      contextObservedAtMs: contextAtEnd?.observedAtMs,
      setupTiming,
      ...(nativePromptUsed ? { nativePromptUsed: true as const } : {}),
      initialize,
    };
  };

  const connection = input.peer
    ? clientApp.connectWith(input.peer, execute)
    : clientApp.connectWith(input.stream as Stream, execute);
  const signal = input.signal;
  if (!signal || promptSubmitted) return connection;
  return new Promise<AcpTurnResult>((resolve, reject) => {
    const onAbort = () => {
      // Once session/prompt is sent, preserve the provider-native cancellation
      // path above. Before it, the provider cannot have started the task, and
      // the supervisor's original reason must reach recovery immediately.
      if (!promptSubmitted) reject(abortReason(signal));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void connection.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function runAcpSessionSetup(input: AcpSessionSetupInput): Promise<AcpTurnResult> {
  return runAcpTurn({
    ...input,
    prompt: "",
    setupOnly: true,
  });
}
