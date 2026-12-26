/** Provider-neutral ACP launch, lifecycle, presentation and result plumbing. */
import { accessSync, constants as fsConstants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { nodeStdioStream, runAcpTurn } from "../acp/index.js";
import { createLogicalPreviewTextStream } from "../acp/logicalMessages.js";
import type { AcpRetainedEvent, AcpSessionConfigRequest, AcpTurnInput, AcpTurnResult } from "../acp/client.js";
import { replaceAcpSessionConfigSnapshot } from "../acp/sessionConfig.js";
import { isAbortRequested, runSupervisedStdioSession } from "../cliSupervisor.js";
import { cleanOutputDir } from "../fileOutput.js";
import { appendAttachmentAnnotations, appendOutputDirInstruction, stableBridgeInstructions, wrapPromptContext } from "../promptWrapping.js";
import { mimeTypeFromExtension } from "../fileDownload.js";
import type { RunActivity } from "../runActivity.js";
import type { BotKind, CliOptions, CliResult, RouteableBotKind, RunTelemetry } from "../types.js";
import { type as bridgeEventType, type BridgeEvent } from "../events/types.js";
import {
  getProviderApiKeySecretValues,
  isProviderApiKeyVerified,
  redactProviderApiKeySecrets,
} from "./apiKeyAuth.js";
import { createStreamingSecretRedactor } from "./streamingSecretRedactor.js";
import type { ProviderId, ProviderInvocation, ProviderInvocationRequest } from "./types.js";
import type { AcpRegistryAgentEntry } from "./acpRegistry.js";
import { getLockedAcpRegistryEntry } from "./acpRegistry.js";
import { AcpTransientRetryCancelledError, runWithAcpTransientRetry, waitForAcpTransientRetry } from "./acpTransientRetry.js";
import { classifyProviderError, isClaudeOAuthRefreshFailure } from "./errorClassification.js";
import {
  clearProviderRuntimeAuthDegraded,
  hasReadableClaudeCredentials,
  type ClaudeRuntimeAuthDegradedReason,
  markProviderRuntimeAuthDegraded,
} from "./runtimeAvailability.js";
import { buildAcpFailureDiagnosticEvent } from "./acpFailureDiagnostic.js";
import { attachProviderFailureEvidence } from "./failureEvidence.js";
import { hasCustomAcpConfiguration, resolveCustomAcpLaunch } from "./externalAcpLaunch.js";
import {
  getAcpProviderPolicy,
  getProviderAdapter,
  providerIdForBotName,
  resolveProviderExecutable,
} from "./registry.js";

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export interface AcpAnswerPreview {
  observe(event: AcpRetainedEvent): void;
  finish(stopReason: string): void;
}

export interface AcpActivityProjector {
  observe(event: AcpRetainedEvent): RunActivity | null;
}

export interface AcpProviderSessionSettings {
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly modeId?: string;
  readonly config?: readonly AcpSessionConfigRequest[];
  /** Native capacity interpretation for the selected session route. */
  readonly quotaFailure?: AcpTurnInput["quotaFailure"];
}

/**
 * Bridge-owned differences that ACP/its Registry cannot decide. Straightforward
 * providers can omit every hook after identity/presentation and use Registry
 * distribution defaults.
 */
export interface AcpProviderPolicy {
  readonly providerId: string;
  readonly registryAgentId: string | null;
  readonly toolFree?: boolean;
  /** Explicit provider policy for a documented read-only, fresh side-question mode. */
  readonly readOnlyBtw?: boolean;
  /**
   * Bridge-owned qualification gate for ACP mid-turn steering (issue #748):
   * a live agent may advertise `_meta.steering.supported`, but Bridge only
   * exposes a steering handle when this provider has been separately
   * qualified against a safe host-owned idle contract. Runtime advertisement
   * alone is never sufficient.
   */
  readonly steeringSupported?: boolean;
  readonly presentation: {
    readonly provisionalAnswers: boolean;
    readonly createPreview?: (
      onAnswerDelta: (text: string) => void,
      secrets: readonly string[],
      onCommentary?: (text: string, messageKey?: string) => void,
    ) => AcpAnswerPreview;
  };
  /** Provider-owned child environment policy applied by the shared supervisor path. */
  readonly childEnv?: {
    readonly exclusiveKeys?: readonly string[];
    readonly overrides?: Readonly<Record<string, string>>;
  };
  /** Optional installed-command resolver when Bridge does not invoke the Registry launcher directly. */
  readonly resolveExecutable?: (env: Record<string, string | undefined>) => string;
  readonly resolveArgs?: (
    env: Record<string, string | undefined>,
    entry: AcpRegistryAgentEntry,
  ) => string[];
  /** Fail closed before starting a provider process when the selected executable drifts. */
  readonly validateRuntime?: (runtime: ResolvedProviderRuntime, env: Record<string, string | undefined>) => void;
  readonly buildChildEnv?: (
    request: ProviderInvocationRequest,
    env: Record<string, string | undefined>,
    cwd?: string,
  ) => Record<string, string>;
  /** Standard ACP session metadata/mode/config selected from Bridge provider policy. */
  readonly sessionSettings?: (
    request: ProviderInvocationRequest,
    env: Record<string, string | undefined>,
    cwd?: string,
  ) => AcpProviderSessionSettings;
  /** Runtime-affecting env keys that qualification must compare with the active process. */
  readonly qualificationEnvKeys?: readonly string[];
  /** Standard ACP authentication method selected from workspace-local policy. */
  readonly authenticateMethodId?: (
    env: Record<string, string | undefined>,
  ) => string | undefined;
  /** Provider-owned bounded API-key verification through the selected ACP adapter. */
  readonly verifyApiKey?: (
    env: Record<string, string | undefined>,
  ) => Promise<void>;
  /** Provider extension for structured run activity; generic ACP lifecycle remains here. */
  readonly createActivityProjector?: () => AcpActivityProjector;
  /** Optional provider-owned credential-store coordination acquired by the shared supervisor. */
  readonly credentialExecutionLock?: (
    env: Record<string, string | undefined>,
    attempt: 1 | 2,
  ) => { lockFile: string; mode: "shared" | "exclusive" } | null;
  /** Provider-specific in-band failure recognition when ACP itself returns a normal terminal response. */
  readonly detectTurnError?: (result: AcpTurnResult) => Error | null;
  readonly selectAnswer?: (
    result: AcpTurnResult,
  ) => { text: string; missingDescription: string };
}

export interface ResolvedProviderRuntime {
  readonly providerId: string;
  readonly transport: "oneshot" | "acp-stdio";
  readonly executable: string;
  readonly args: readonly string[];
  readonly versionArgs: readonly string[];
  readonly runtimeIdentity: string;
  readonly selectedVersion: string | null;
  readonly registryAgentId: string | null;
  readonly distribution: AcpRegistryAgentEntry["distribution"] | null;
  readonly toolFree: boolean;
  readonly provisionalAnswers: boolean;
}

function distributionArgs(entry: AcpRegistryAgentEntry): string[] {
  if (entry.distribution.npx) return [...(entry.distribution.npx.args ?? [])];
  if (entry.distribution.uvx) return [...(entry.distribution.uvx.args ?? [])];
  return [];
}

function registryLaunch(entry: AcpRegistryAgentEntry): {
  executable: string;
  args: string[];
  versionArgs: string[];
} {
  if (entry.distribution.npx) {
    const packageSpec = entry.distribution.npx.package;
    return {
      executable: "npx",
      args: [packageSpec, ...(entry.distribution.npx.args ?? [])],
      versionArgs: [packageSpec, "--version"],
    };
  }
  if (entry.distribution.uvx) {
    const packageSpec = entry.distribution.uvx.package;
    return {
      executable: "uvx",
      args: [packageSpec, ...(entry.distribution.uvx.args ?? [])],
      versionArgs: [packageSpec, "--version"],
    };
  }
  throw new Error(
    `ACP Registry entry ${entry.id}@${entry.version} requires a managed binary install resolver`,
  );
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * A managed service launches bundled adapters through the stable current-release
 * symlink, while qualification can resolve the same executable through that
 * release's physical directory. Those are one installed runtime, not two
 * qualification targets. Preserve a command name when it cannot be resolved so
 * registry launchers such as `npx` keep their explicit identity.
 */
function canonicalExecutableIdentity(executable: string): string {
  try {
    return realpathSync.native(executable);
  } catch {
    return executable;
  }
}

function acpRuntimeIdentity(
  entry: AcpRegistryAgentEntry,
  executable: string,
  args: readonly string[],
  versionArgs: readonly string[],
): string {
  const fingerprint = createHash("sha256").update(canonicalJson({
    distribution: entry.distribution,
    executable: canonicalExecutableIdentity(executable),
    args,
    versionArgs,
  })).digest("hex");
  return `acp:${entry.id}@${entry.version}:${fingerprint}`;
}

export function resolveAcpProviderRuntime(
  policy: AcpProviderPolicy,
  entry: AcpRegistryAgentEntry,
  overrides: {
    env?: Record<string, string | undefined>;
    executable?: string;
    args?: readonly string[];
  } = {},
): ResolvedProviderRuntime {
  if (!policy.registryAgentId) {
    throw new Error(`ACP provider ${policy.providerId} is externally managed and has no Registry lock`);
  }
  if (entry.id !== policy.registryAgentId) {
    throw new Error(
      `ACP registry lock mismatch for ${policy.providerId}: expected ${policy.registryAgentId}, got ${entry.id}`,
    );
  }
  const env = overrides.env ?? process.env;
  const directExecutable = overrides.executable ?? policy.resolveExecutable?.(env);
  const upstreamLaunch = directExecutable ? null : registryLaunch(entry);
  const executable = directExecutable ?? upstreamLaunch!.executable;
  const args = overrides.args
    ? [...overrides.args]
    : policy.resolveArgs
      ? policy.resolveArgs(env, entry)
      : directExecutable
        ? distributionArgs(entry)
        : upstreamLaunch!.args;
  const versionArgs = upstreamLaunch?.versionArgs ?? ["--version"];
  return {
    providerId: policy.providerId,
    transport: "acp-stdio",
    executable,
    args,
    versionArgs,
    runtimeIdentity: acpRuntimeIdentity(entry, executable, args, versionArgs),
    selectedVersion: entry.version,
    registryAgentId: entry.id,
    distribution: entry.distribution,
    toolFree: policy.toolFree ?? false,
    provisionalAnswers: policy.presentation.provisionalAnswers,
  };
}

export function resolveCustomAcpProviderRuntime(
  env: Record<string, string | undefined> = process.env,
): ResolvedProviderRuntime {
  const launch = resolveCustomAcpLaunch(env);
  if (!launch) throw new Error("CUSTOM_ACP_COMMAND is required before custom-acp is available");
  return {
    providerId: "custom-acp",
    transport: "acp-stdio",
    executable: launch.command,
    args: launch.args,
    versionArgs: [],
    runtimeIdentity: launch.runtimeIdentity,
    selectedVersion: null,
    registryAgentId: null,
    distribution: null,
    toolFree: false,
    provisionalAnswers: false,
  };
}

export function resolveProviderRuntime(
  providerId: ProviderId,
  env: Record<string, string | undefined> = process.env,
): ResolvedProviderRuntime {
  try {
    if (providerId === "custom-acp") return resolveCustomAcpProviderRuntime(env);
    const policy = getAcpProviderPolicy(providerId);
    if (policy) {
      const entry = getLockedAcpRegistryEntry(providerId);
      if (!entry) throw new Error(`ACP provider ${providerId} has no release-locked registry entry`);
      return resolveAcpProviderRuntime(policy, entry, {
        env,
        ...(policy.resolveExecutable ? { executable: resolveProviderExecutable(providerId, env) } : {}),
      });
    }
    const adapter = getProviderAdapter(providerId);
    if (
      !adapter.executable
      || !adapter.versionArgs
      || !adapter.defaultArgs
      || adapter.capabilities.toolFree === undefined
    ) {
      throw new Error(`Native provider ${providerId} is missing launch metadata`);
    }
    return {
      providerId,
      transport: "oneshot",
      executable: resolveProviderExecutable(providerId, env),
      args: adapter.defaultArgs,
      versionArgs: adapter.versionArgs,
      runtimeIdentity: `native:${providerId}`,
      selectedVersion: null,
      registryAgentId: null,
      distribution: null,
      toolFree: adapter.capabilities.toolFree,
      provisionalAnswers: false,
    };
  } catch (error) {
    throw attachProviderFailureEvidence(redactAcpFailure(error, env), { promptSubmitted: false });
  }
}

/** Resolve a messaging/CLI-kind name through the runtime descriptor used by execution. */
export function resolveRuntimeForBotName(
  bot: string,
  env: Record<string, string | undefined> = process.env,
): ResolvedProviderRuntime | null {
  const providerId = providerIdForBotName(bot);
  if (!providerId) return null;
  if (providerId === "custom-acp" && !hasCustomAcpConfiguration(env)) return null;
  return resolveProviderRuntime(providerId, env);
}

export function supportsProvisionalAnswers(
  bot: string,
  env: Record<string, string | undefined> = process.env,
  resolveRuntime: typeof resolveRuntimeForBotName = resolveRuntimeForBotName,
): boolean {
  return resolveRuntime(bot, env)?.provisionalAnswers ?? false;
}

export function acpProviderIdForBotName(
  bot: string,
  env: Record<string, string | undefined> = process.env,
  resolveRuntime: typeof resolveRuntimeForBotName = resolveRuntimeForBotName,
): string | null {
  const runtime = resolveRuntime(bot, env);
  return runtime?.transport === "acp-stdio" ? runtime.providerId : null;
}

export function buildResolvedAcpProviderInvocation(
  runtime: ResolvedProviderRuntime,
  sessionId: string | null,
  prompt?: string,
): ProviderInvocation {
  if (runtime.transport !== "acp-stdio") {
    throw new Error(`Provider ${runtime.providerId} is not configured for ACP stdio`);
  }
  return {
    command: runtime.executable,
    args: [...runtime.args],
    nativeSessionMode: sessionId ? "resume" : "fresh",
    transport: "acp-stdio",
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

export function buildAcpProviderInvocation(
  providerId: ProviderId,
  request: ProviderInvocationRequest,
  env: Record<string, string | undefined> = process.env,
): ProviderInvocation {
  const runtime = resolveProviderRuntime(providerId, env);
  return buildResolvedAcpProviderInvocation(runtime, request.sessionId, request.prompt);
}

function providerBotKind(providerId: string): RouteableBotKind {
  return (providerId === "agy" ? "antigravity" : providerId) as RouteableBotKind;
}

function promptText(request: ProviderInvocationRequest, documents: string[], nativeInstructions = false): string {
  return appendOutputDirInstruction(
    appendAttachmentAnnotations(
      wrapPromptContext(nativeInstructions ? request.nativePrompt! : request.prompt, request.soulContext, request.includeResponseContract, false, nativeInstructions && !request.sessionId),
      documents,
    ),
    request.outputDir, nativeInstructions,
  );
}

function buildPromptVariants(request: ProviderInvocationRequest): { prompt: ContentBlock[]; freshPrompt?: ContentBlock[]; resumedPrompt?: ContentBlock[] } {
  // The delegation/execution contract is seeded upstream in
  // src/cli.ts::seedExecutionContract() so it is present on ordinary
  // tool-enabled turns regardless of fresh/resume; do not add it again here.
  // Only real images become image blocks. Every other file is handed over as a
  // resource link plus an explicit readable path, so a tool-using agent opens
  // the uploaded bytes itself instead of receiving them inline.
  const files = request.attachments.map((path) => {
    try {
      accessSync(path, fsConstants.R_OK);
      if (!statSync(path).isFile()) throw new Error("not a regular file");
    } catch (error) {
      throw new Error(`Attachment ${basename(path)} is not readable by the bridge: ${error instanceof Error ? error.message : String(error)}`);
    }
    const image = IMAGE_MIME[extname(path).toLowerCase()];
    return { path, image };
  });
  const documents = files.filter((file) => !file.image).map((file) => file.path);
  const attachmentBlocks: ContentBlock[] = files.map(({ path, image }) => image
    ? { type: "image", data: readFileSync(path).toString("base64"), mimeType: image, uri: pathToFileURL(path).href }
    : { type: "resource_link", name: basename(path), uri: pathToFileURL(path).href, mimeType: mimeTypeFromExtension(path) });
  return {
    prompt: [{ type: "text", text: promptText(request, documents) }, ...attachmentBlocks],
    ...(request.nativePrompt !== undefined
      ? { [request.sessionId ? "resumedPrompt" : "freshPrompt"]: [{ type: "text", text: promptText(request, documents, true) }, ...attachmentBlocks] }
      : {}),
  };
}

export function promptBlocks(request: ProviderInvocationRequest): ContentBlock[] {
  return buildPromptVariants(request).prompt;
}

function redactAcpEventCredentials(event: AcpRetainedEvent, env: NodeJS.ProcessEnv): unknown {
  const secrets = getProviderApiKeySecretValues(env);
  if (secrets.length === 0) return event;
  const redacted = redactProviderApiKeySecrets(JSON.stringify(event), env);
  try {
    return JSON.parse(redacted);
  } catch {
    return { kind: event.kind, channel: event.channel, redacted: "unparseable after credential redaction" };
  }
}

function redactAcpFailureValue(
  value: unknown,
  env: NodeJS.ProcessEnv,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") return redactProviderApiKeySecrets(value, env);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[REDACTED_CIRCULAR_VALUE]";
  seen.add(value);
  if (value instanceof Error) {
    const source = value as Error & { cause?: unknown; [key: string]: unknown };
    const error = Object.create(Object.getPrototypeOf(value)) as Error & {
      cause?: unknown;
      [key: string]: unknown;
    };
    Object.defineProperty(error, "name", { value: value.name, writable: true, configurable: true });
    Object.defineProperty(error, "message", {
      value: redactProviderApiKeySecrets(value.message, env),
      writable: true,
      configurable: true,
    });
    if (value.stack) {
      Object.defineProperty(error, "stack", {
        value: redactProviderApiKeySecrets(value.stack, env),
        writable: true,
        configurable: true,
      });
    }
    if ("cause" in source) error.cause = redactAcpFailureValue(source.cause, env, seen);
    for (const key of Object.keys(source)) {
      if (key === "cause") continue;
      error[key] = redactAcpFailureValue(source[key], env, seen);
    }
    return error;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAcpFailureValue(item, env, seen));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactAcpFailureValue(item, env, seen)]),
  );
}

/** Recursively remove provider secrets from Error and structured rejection shapes. */
export function redactAcpFailure(error: unknown, env: NodeJS.ProcessEnv): unknown {
  if (getProviderApiKeySecretValues(env).length === 0) return error;
  return redactAcpFailureValue(error, env, new WeakSet<object>());
}

function telemetryFromAcpTurn(providerId: string, result: AcpTurnResult): RunTelemetry | undefined {
  const { usage, contextUsageAtStart: start, contextUsage, contextObservedAtMs } = result;
  const end = contextObservedAtMs === undefined ? undefined : contextUsage;
  const window = end?.size ?? start?.size;
  if (!usage && window === undefined && !result.nativePromptUsed && !result.setupTiming) return undefined;
  const cacheWrites = usage?.cachedWriteTokens;
  return {
    provider: providerBotKind(providerId),
    ...(result.setupTiming ? { acpSetupTiming: result.setupTiming } : {}),
    // Native-only fresh text is not a full seed in retained user history.
    // Reuse the existing cadence witness refusal, since changed native
    // instructions can be delayed after a restart/resume.
    ...(result.nativePromptUsed ? { executionContractReusable: false as const } : {}),
    ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
    ...(usage?.thoughtTokens != null ? { reasoningTokens: usage.thoughtTokens } : {}),
    ...(usage?.cachedReadTokens != null ? { cachedInputTokens: usage.cachedReadTokens } : {}),
    ...(cacheWrites != null && Number.isSafeInteger(cacheWrites) && cacheWrites >= 0
      ? { cacheCreationInputTokens: cacheWrites } : {}),
    ...(start ? { contextStartTokens: start.used } : {}),
    ...(end ? { contextEndTokens: end.used, contextObservedAtMs } : {}),
    ...(window !== undefined ? { contextWindowTokens: window } : {}),
  };
}

/** Non-cancelled ACP turn with no selected answer. An outcome may already exist. */
export class MissingAcpAnswerError extends Error {
  constructor(providerId: string, missingDescription: string, readonly sessionId: string, readonly stopReason: string) {
    super(`${providerId} ACP completed without ${missingDescription} (stopReason=${stopReason})`);
    this.name = "MissingAcpAnswerError";
  }
}

export function acpTurnResultToCliResult(
  providerId: string,
  result: AcpTurnResult,
  policy: AcpProviderPolicy | null = null,
): CliResult {
  const selected = policy?.selectAnswer?.(result) ?? {
    text: result.liveText.trim(),
    missingDescription: "live text",
  };
  const text = selected.text.trim();
  if (!text && result.stopReason !== "cancelled") {
    throw new MissingAcpAnswerError(providerId, selected.missingDescription, result.acpSessionId, result.stopReason);
  }
  const telemetry = telemetryFromAcpTurn(providerId, result);
  return {
    text,
    sessionId: result.acpSessionId,
    stopReason: result.stopReason,
    ...(telemetry ? { telemetry } : {}),
  };
}

function createStandardAnswerPreview(
  onAnswerDelta: (text: string) => void,
  secrets: readonly string[],
): AcpAnswerPreview {
  const redactor = createStreamingSecretRedactor(secrets);
  const nextText = createLogicalPreviewTextStream();
  return {
    observe(event): void {
      if (event.presentationSuppressed) return;
      if (event.kind !== "session_update" || event.channel !== "live" || !event.notification) return;
      if (event.acpSessionId && event.notification.sessionId !== event.acpSessionId) return;
      const text = nextText(event.notification.update);
      if (!text) return;
      const safe = redactor.push(text);
      if (safe) onAnswerDelta(safe);
    },
    finish(stopReason): void {
      if (stopReason === "cancelled") return;
      const safe = redactor.flush();
      if (safe) onAnswerDelta(safe);
    },
  };
}

export async function runResolvedAcpProviderTurn(
  policy: AcpProviderPolicy,
  runtime: ResolvedProviderRuntime,
  request: ProviderInvocationRequest,
  cwd: string,
  options: CliOptions,
  identities: { conversationId: string; runId: string },
  /**
   * Qualification-only hook. Production callers omit it. The callback sees
   * the settled turn and must not persist conversation content.
   */
  observeSettledTurn?: (result: AcpTurnResult) => void,
): Promise<CliResult> {
  const providerId = runtime.providerId;
  // Attachment reads and prompt construction are Bridge-local, not provider failures.
  const { prompt: blocks, freshPrompt, resumedPrompt } = buildPromptVariants(request);
  const systemInstructions = { text: stableBridgeInstructions(), freshPrompt, resumedPrompt };
  if (policy.providerId !== providerId) {
    throw new Error(`ACP runtime/policy mismatch: ${providerId} != ${policy.providerId}`);
  }
  const effectiveEnv = { ...process.env, ...(options.contextEnv ?? {}) };
  const runtimeHome = effectiveEnv.HOME?.trim() || homedir();
  const usesWorkspaceClaudeOAuth = providerId === "claude"
    && !isProviderApiKeyVerified("claude", effectiveEnv)
    && (!effectiveEnv.CLAUDE_CONFIG_DIR || resolve(effectiveEnv.CLAUDE_CONFIG_DIR) === resolve(runtimeHome, ".claude"));
  if (runtime.transport !== "acp-stdio") throw new Error(`Provider ${providerId} is not an ACP runtime`);
  // Provider-owned setup may fail before a native session exists. Keep
  // provenance confined to the provider hooks, not Bridge delivery/storage.
  let providerEnv: ReturnType<NonNullable<typeof policy.buildChildEnv>>;
  let sessionSettings: ReturnType<NonNullable<typeof policy.sessionSettings>> | undefined;
  try {
    policy.validateRuntime?.(runtime, effectiveEnv);
    providerEnv = policy.buildChildEnv?.(request, effectiveEnv, cwd) ?? {};
    sessionSettings = policy.sessionSettings?.(request, effectiveEnv, cwd);
  } catch (error) {
    throw attachProviderFailureEvidence(redactAcpFailure(error, effectiveEnv), { promptSubmitted: false });
  }
  const contextEnv = { ...(options.contextEnv ?? {}), ...providerEnv };
  const redactionEnv = { ...process.env, ...contextEnv };
  const secretValues = getProviderApiKeySecretValues(redactionEnv);
  const liveRedactor = createStreamingSecretRedactor(secretValues);
  const newAnswerPreview = () => options.onAnswerDelta && runtime.provisionalAnswers
    ? (policy.presentation.createPreview?.(options.onAnswerDelta, secretValues, options.onInterimCommentary)
      ?? createStandardAnswerPreview(options.onAnswerDelta, secretValues))
    : null;
  let answerPreview = newAnswerPreview();
  const activityProjector = options.onProgress?.activity && policy.createActivityProjector
    ? policy.createActivityProjector()
    : null;
  const chatId = options.chatId;
  const eventContext = options.eventContext;
  // Preserve failures in Bridge-owned event/delivery callbacks rather than
  // converting them into provider transport errors. Do not throw through
  // the supervisor's spawn/notification callbacks.
  let bridgeFailure: Error | null = null;
  const bridgeCallback = (callback: () => void): void => {
    if (bridgeFailure) return;
    try { callback(); }
    catch (error) { bridgeFailure = error instanceof Error ? error : new Error(String(error)); }
  };
  const onEvent = options.onEvent ? (event: BridgeEvent) => bridgeCallback(() => options.onEvent!(event)) : undefined;
  const abortRequested = () => bridgeFailure !== null || (chatId != null && isAbortRequested(chatId));
  // Monotonic across same-session retry attempts: once any attempt sent
  // session/prompt the provider may have started the task.
  let promptEverSubmitted = false;
  let submittedSessionId: string | undefined;
  const runTurn = async (attempt: 1 | 2): Promise<AcpTurnResult> => {
    // Never reuse a preview classifier or its buffered text across an ACP retry.
    if (attempt === 2) {
      bridgeCallback(() => options.onInterimCommentary?.(null));
      if (bridgeFailure) throw bridgeFailure;
      answerPreview = newAnswerPreview();
    }
    const credentialExecutionLock = policy.credentialExecutionLock?.(effectiveEnv, attempt) ?? null;
    const turn = await runSupervisedStdioSession(
      runtime.executable,
      [...runtime.args],
      cwd,
      {
        ...options,
        onEvent,
        contextEnv,
        bot: options.bot ?? providerBotKind(providerId),
        ...(credentialExecutionLock ? { providerCredentialLock: credentialExecutionLock } : {}),
      },
      async (io) => runAcpTurn({
        providerId,
        stream: nodeStdioStream(
          io.stdin as import("node:stream").Writable,
          io.stdout as import("node:stream").Readable,
        ),
        cwd,
        conversationId: identities.conversationId,
        runId: identities.runId,
        existingAcpSessionId: request.sessionId,
        prompt: blocks,
        systemInstructions,
        executionMode: request.executionMode,
        sessionMeta: sessionSettings?.meta,
        sessionModeId: sessionSettings?.modeId,
        sessionConfig: sessionSettings?.config,
        authenticateMethodId: policy.authenticateMethodId?.(effectiveEnv),
        abortRequested,
        onPromptSubmitted: (sessionId) => { promptEverSubmitted = true; submittedSessionId = sessionId; },
        quotaFailure: sessionSettings?.quotaFailure,
        signal: io.signal,
        onSteerReady: policy.steeringSupported && options.onSteerReady
          ? (steer) => bridgeCallback(() => options.onSteerReady!(steer)) : undefined,
        onLiveText: options.onProgress
          ? (text) => {
            const safe = liveRedactor.push(text);
            if (safe) bridgeCallback(() => options.onProgress?.(safe));
          }
          : undefined,
        onEvent: answerPreview || activityProjector || (eventContext && onEvent)
          ? (event) => bridgeCallback(() => {
            const runActivity = activityProjector?.observe(event);
            if (runActivity) options.onProgress?.activity?.(runActivity);
            answerPreview?.observe(event);
            if (!eventContext || !onEvent || !event.sessionMode) return;
            onEvent(bridgeEventType.acpEvent({
              runId: eventContext.runId,
              bot: eventContext.bot,
              chatId: eventContext.chatId,
              chatKey: eventContext.chatKey,
              threadId: eventContext.threadId,
              sessionId: event.acpSessionId ?? null,
              sessionMode: event.sessionMode,
              event: redactAcpEventCredentials(event, redactionEnv),
            }));
          })
          : undefined,
      }),
    );
    if (bridgeFailure) throw bridgeFailure;
    const providerError = policy.detectTurnError?.(turn);
    if (providerError) throw providerError;
    return turn;
  };

  let result: AcpTurnResult;
  let currentAttempt = 1;
  let priorAttemptRecorded = false;
  try {
    // Core owns admitted Run recovery. Standalone provider consumers retain their existing bounded retry.
    if (options.suppressTransientRetry) {
      if (options.providerRetryDelayMs !== undefined) {
        await waitForAcpTransientRetry(options.providerRetryDelayMs, abortRequested);
        currentAttempt = 2;
      }
      result = await runTurn(currentAttempt as 1 | 2);
    } else result = await runWithAcpTransientRetry(providerId as ProviderId, runTurn, {
        abortRequested,
        promptSubmitted: () => promptEverSubmitted,
        onRetryDecision: async (error, successorStarted) => {
          if (successorStarted) {
            try { await options.onProviderRetry?.(); }
            catch (error) {
              bridgeFailure = error instanceof Error ? error : new Error(String(error));
              throw bridgeFailure;
            }
          }
          priorAttemptRecorded = true;
          if (eventContext && onEvent) {
            const redacted = redactAcpFailure(error, redactionEnv);
            onEvent(buildAcpFailureDiagnosticEvent(
              providerId as ProviderId,
              redacted,
              eventContext,
              redactionEnv,
              { attempt: 1, successorStarted, retryEligible: true, promptSubmitted: promptEverSubmitted },
            ));
          }
          if (bridgeFailure) throw bridgeFailure;
          if (successorStarted) currentAttempt = 2;
        },
      });
  } catch (error) {
    if (bridgeFailure) throw bridgeFailure;
    const redacted = redactAcpFailure(error, redactionEnv);
    if (eventContext && onEvent && !(priorAttemptRecorded && currentAttempt === 1)) {
      onEvent(buildAcpFailureDiagnosticEvent(
        providerId as ProviderId,
        redacted,
        eventContext,
        redactionEnv,
        { attempt: currentAttempt, successorStarted: false, retryEligible: false, promptSubmitted: promptEverSubmitted },
      ));
    }
    const classifiedError = redacted instanceof Error || typeof redacted === "string"
      ? redacted
      : new Error(String(redacted));
    // Cancellation is never a provider failure and must not change availability.
    if (bridgeFailure) throw bridgeFailure;
    if (abortRequested() || redacted instanceof AcpTransientRetryCancelledError) throw redacted;
    let claudeAuthDegradedReason: ClaudeRuntimeAuthDegradedReason | null = null;
    if (usesWorkspaceClaudeOAuth && classifyProviderError("claude", classifiedError).kind === "auth_required") {
      // A sign-in rejection alone does not prove why an existing credential
      // failed. Only the actual missing/unreadable prerequisite or a terminal
      // native OAuth refresh rejection can disable every Workstream.
      claudeAuthDegradedReason = !hasReadableClaudeCredentials(runtimeHome) ? "credentials_unavailable"
        : isClaudeOAuthRefreshFailure(classifiedError) ? "oauth_refresh_failed" : null;
      if (claudeAuthDegradedReason) {
        markProviderRuntimeAuthDegraded("claude", runtimeHome, claudeAuthDegradedReason);
        console.warn(`[claude] runtime-auth-degraded: ${claudeAuthDegradedReason}`);
      }
    }
    throw attachProviderFailureEvidence(redacted, {
      promptSubmitted: promptEverSubmitted, sessionId: submittedSessionId,
      ...(claudeAuthDegradedReason ? { claudeAuthDegradedReason } : {}),
    });
  }
  if (bridgeFailure) throw bridgeFailure;
  const flushed = liveRedactor.flush();
  if (flushed) options.onProgress?.(flushed);
  answerPreview?.finish(result.stopReason);
  // A side question must not replace the active provider model/effort discovery snapshot.
  if (!request.readOnlySideQuestion && !request.taskScoped) replaceAcpSessionConfigSnapshot(providerBotKind(providerId), result.configOptions, result.staleSessionConfig);
  let parsed: CliResult;
  try {
    // Final-output selection is part of provider settlement.  Keep it in the
    // same provenance boundary as protocol and transport failures so an empty
    // settled turn reaches the route owner's recovery decision.
    parsed = acpTurnResultToCliResult(providerId, result, policy);
  } catch (error) {
    const redacted = redactAcpFailure(error, redactionEnv);
    const classifiedError = redacted instanceof Error ? redacted : new Error(String(redacted));
    if (eventContext && onEvent) {
      onEvent(buildAcpFailureDiagnosticEvent(
        providerId as ProviderId,
        classifiedError,
        eventContext,
        redactionEnv,
        { attempt: currentAttempt, successorStarted: false, retryEligible: false, promptSubmitted: promptEverSubmitted },
      ));
    }
    if (bridgeFailure) throw bridgeFailure;
    throw attachProviderFailureEvidence(classifiedError, { promptSubmitted: promptEverSubmitted, sessionId: submittedSessionId });
  }
  if (usesWorkspaceClaudeOAuth && promptEverSubmitted && parsed.stopReason !== "cancelled") {
    clearProviderRuntimeAuthDegraded("claude", runtimeHome);
  }
  if (parsed.stopReason === "cancelled" && request.outputDir) {
    try {
      await cleanOutputDir(request.outputDir);
    } catch (error) {
      console.warn(`[${providerId}] failed to clean output after ACP provider cancellation`, error);
    }
  }
  observeSettledTurn?.(result);
  const effectiveValue = (category: string) => {
    const value = result.configOptions.find(option => option.category === category)?.currentValue;
    return typeof value === "string" && value ? value : undefined;
  };
  return {
    ...parsed,
    effectiveConfig: { model: effectiveValue("model"), effort: effectiveValue("thought_level") },
    text: redactProviderApiKeySecrets(parsed.text, redactionEnv),
  };
}

export async function runAcpProviderTurn(
  providerId: ProviderId,
  request: ProviderInvocationRequest,
  cwd: string,
  options: CliOptions,
  identities: { conversationId: string; runId: string },
  observeSettledTurn?: (result: AcpTurnResult) => void,
): Promise<CliResult> {
  const policy = getAcpProviderPolicy(providerId);
  if (!policy) throw new Error(`Provider ${providerId} has no ACP runtime policy`);
  const effectiveEnv = { ...process.env, ...(options.contextEnv ?? {}) };
  return runResolvedAcpProviderTurn(
    policy,
    resolveProviderRuntime(providerId, effectiveEnv),
    request,
    cwd,
    options,
    identities,
    observeSettledTurn,
  );
}
