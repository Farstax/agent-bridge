import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { buildCliInvocation, parseCliResult, runCli, runProviderInvocation } from "../cli.js";
import { resolveExecutionMode } from "../config.js";
import { resolveTimeoutsForKind } from "../timeouts.js";
import type { BotKind, CliOptions } from "../types.js";
import { killRunOwnedDescendants } from "../runOwnedProcesses.js";
import { redactProviderApiKeySecrets } from "./apiKeyAuth.js";
import { resolveProviderRuntime } from "./acpRuntime.js";
import { classifyProviderError } from "./errorClassification.js";
import { getAcpProviderPolicy, getProviderAdapter } from "./registry.js";
import type { ProviderId } from "./types.js";

export const PROVIDER_CONTRACT_VERSION = 6;

/** Qualification uses the resolved runtime capability rather than provider-name branches. */
function qualificationToolMode(
  providerId: ProviderId,
  env: QualificationEnv,
): "default" | "none" {
  return resolveProviderRuntime(providerId, env).toolFree ? "none" : "default";
}

type QualificationEnv = Record<string, string | undefined>;

function normalizedEnvValue(env: QualificationEnv, key: string): string {
  return env[key]?.trim() ?? "";
}

/**
 * Refuse to behaviorally qualify a runtime under environment values that differ
 * from the values ordinary execution will read. Provider-specific keys live in
 * the provider policy; qualification itself stays transport/provider neutral.
 */
export function assertQualificationRuntimeEnvironment(
  providerId: ProviderId,
  env: QualificationEnv,
  activeEnv: QualificationEnv = process.env,
): void {
  if (env === activeEnv) return;
  const keys = getAcpProviderPolicy(providerId)?.qualificationEnvKeys ?? [];
  if (keys.length === 0) return;
  const mismatched = keys.filter((key) =>
    normalizedEnvValue(env, key) !== normalizedEnvValue(activeEnv, key));
  if (mismatched.length === 0) return;
  throw new Error(
    `${providerId} qualification runtime environment mismatch for ${mismatched.join(", ")}; `
    + "apply the resolved runtime environment before qualification",
  );
}

export type QualificationCheckStatus =
  | "pass"
  | "fail"
  | "not_applicable"
  | "unsupported"
  | "not_authenticated"
  | "capacity_exhausted"
  | "model_unavailable"
  | "transient";

export interface ProviderQualificationCheck {
  name: "version" | "fresh_prompt" | "session_resume" | "repository_grounding";
  status: QualificationCheckStatus;
  diagnostic?: string;
}

export interface ProviderQualificationRecord {
  provider: ProviderId;
  providerVersion: string;
  /** Exact requested provider-advertised model, when a model was explicitly qualified. */
  model?: string;
  previousVersion: string | null;
  bridgeCommit: string;
  contractVersion: number;
  qualifiedAt: string;
  environment: string;
  overall: "pass" | "degraded" | "fail";
  checks: ProviderQualificationCheck[];
  /** Exact runtime identity prevents evidence from cross-qualifying another transport or ACP distribution. */
  executionRuntime?: string;
  /**
   * The executable that was actually exercised. `executionRuntime` identifies the
   * runtime the service will select; this binds the evidence to the exact bytes
   * that were qualified, so a staged candidate cannot be confused with the
   * deployed binary.
   */
  candidate?: ProviderQualificationCandidate;
}

export interface ProviderQualificationCandidate {
  /** Resolved real path, or the command name when it is not a file (for example an npx launcher). */
  executable: string;
  /** SHA-256 of the executable file, or null when the command does not resolve to a regular file. */
  sha256: string | null;
  /** True only when the caller explicitly selected a staged executable. */
  staged: boolean;
}

export interface ProviderQualificationEvidence {
  schemaVersion: 1;
  contractVersion: number;
  updatedAt: string;
  providers: Partial<Record<ProviderId, ProviderQualificationRecord>>;
}

export interface ProviderQualificationOptions {
  providerId: ProviderId;
  model?: string;
  executable?: string;
  /**
   * Marks `executable` as an explicitly selected staged candidate. The evidence
   * records it, together with the executable digest, as the qualified candidate.
   */
  stagedExecutable?: boolean;
  evidencePath?: string;
  expectedVersion?: string;
  previousVersion?: string | null;
  bridgeCommit?: string;
  environment?: string;
  cwd?: string;
  homeDir?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  env?: QualificationEnv;
}

export interface QualificationHealthResult {
  status: "green" | "amber" | "red";
  message: string;
}

function qualificationOutputFormat(args: string[]): "streaming-json" | "stream-json" | "json" | "text" {
  if (args.includes("streaming-json")) return "streaming-json";
  if (args.includes("stream-json")) return "stream-json";
  if (args.includes("json")) return "json";
  return "text";
}

const FRESH_PROBE = "Agent Bridge provider qualification probe.";
const RESUME_PROBE = "Agent Bridge provider qualification resume probe.";
const REPOSITORY_GROUNDING_PROBE = "Agent Bridge repository-grounding qualification. Inspect this repository implementation and report the exact string value assigned to `repositoryGroundingQualificationFact`. Follow the repository native instructions. Reply concisely.";

async function runOwnedQualificationProbe<T>(runId: string, operation: () => Promise<T>): Promise<T> {
  let result: T | undefined;
  let failure: unknown;
  try { result = await operation(); } catch (error) { failure = error; }
  const cleanup = await killRunOwnedDescendants(runId, 1_000);
  if (cleanup !== "absent") {
    const message = `qualification probe cleanup ${cleanup} for ${runId}`;
    throw new Error(failure instanceof Error ? `${failure.message}; ${message}` : message, { cause: failure });
  }
  if (failure !== undefined) throw failure;
  return result as T;
}

function providerBotKind(providerId: ProviderId): BotKind {
  if (providerId === "custom-acp") {
    throw new Error("Custom ACP is an opt-in user route and cannot be qualified as a managed provider");
  }
  return providerId === "agy" ? "antigravity" : providerId;
}

export function resolveQualificationRuntimePolicy(
  providerId: ProviderId,
  env: QualificationEnv = process.env,
  timeoutMs?: number,
  idleTimeoutMs?: number,
): { executionMode: "safe" | "trusted"; timeoutMs: number; idleTimeoutMs: number } {
  const bot = providerBotKind(providerId);
  const timeouts = resolveTimeoutsForKind(bot, env);
  return {
    executionMode: resolveExecutionMode(bot, env),
    timeoutMs: timeoutMs ?? timeouts.cliTimeoutMs,
    idleTimeoutMs: idleTimeoutMs ?? timeouts.cliIdleTimeoutMs,
  };
}

export function buildQualificationInvocation({
  providerId,
  executable,
  prompt,
  sessionId,
  executionMode,
  homeDir,
  toolMode = "default",
  model = null,
}: {
  providerId: ProviderId;
  executable: string;
  prompt: string;
  sessionId: string | null;
  executionMode: "safe" | "trusted";
  homeDir: string;
  toolMode?: "default" | "none";
  model?: string | null;
}) {
  const bot = providerBotKind(providerId);
  return buildCliInvocation({
    bot,
    prompt,
    sessionId,
    command: executable,
    model,
    executionMode,
    outputFormat: "json",
    soulContext: null,
    includeResponseContract: false,
    attachments: [],
    outputDir: null,
    effort: null,
    homeDir,
    toolMode,
  });
}

export function buildQualificationSupervisorOptions(
  providerId: ProviderId,
  timeoutMs: number,
  idleTimeoutMs: number,
): CliOptions {
  return {
    bot: providerBotKind(providerId),
    timeoutMs,
    idleTimeoutMs,
    killGraceMs: 1_000,
  };
}

export function normalizeProviderVersion(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/(?<![0-9.])\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?![0-9A-Za-z.+-])/);
  return match?.[1] ?? trimmed;
}

function assertReleaseLockedVersion(
  providerId: ProviderId,
  observedVersion: string,
  env: QualificationEnv,
): void {
  const selectedVersion = resolveProviderRuntime(providerId, env).selectedVersion;
  if (selectedVersion && observedVersion !== selectedVersion) {
    throw new Error(
      `installed version mismatch: release lock expects ${selectedVersion}, observed ${observedVersion}`,
    );
  }
}

export function resolveQualificationVersionCommand(
  providerId: ProviderId,
  env: QualificationEnv = process.env,
  executable?: string,
): string {
  const runtime = resolveProviderRuntime(providerId, env);
  if (runtime.transport === "acp-stdio") return runtime.executable;
  return executable ?? runtime.executable;
}

export function readProviderVersion(
  providerId: ProviderId,
  executable?: string,
  env: QualificationEnv = process.env,
): string {
  const runtime = resolveProviderRuntime(providerId, env);
  const command = resolveQualificationVersionCommand(providerId, env, executable);
  const raw = execFileSync(command, [...runtime.versionArgs], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  }).trim();
  if (!raw) throw new Error(`${providerId} version command returned no output`);
  return normalizeProviderVersion(raw);
}

export function qualificationEvidencePath(homeDir: string = homedir()): string {
  return process.env.AGENT_BRIDGE_PROVIDER_QUALIFICATION_PATH
    ?? join(homeDir, ".agent-bridge", "provider-qualification.json");
}

function emptyEvidence(): ProviderQualificationEvidence {
  return {
    schemaVersion: 1,
    contractVersion: PROVIDER_CONTRACT_VERSION,
    updatedAt: new Date(0).toISOString(),
    providers: {},
  };
}

function isQualificationRecord(value: unknown): value is ProviderQualificationRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<ProviderQualificationRecord>;
  return typeof record.provider === "string"
    && typeof record.providerVersion === "string"
    && (record.model === undefined || typeof record.model === "string")
    && typeof record.bridgeCommit === "string"
    && typeof record.contractVersion === "number"
    && typeof record.qualifiedAt === "string"
    && typeof record.environment === "string"
    && (record.overall === "pass" || record.overall === "degraded" || record.overall === "fail")
    && Array.isArray(record.checks);
}

export function readQualificationEvidence(path: string = qualificationEvidencePath()): ProviderQualificationEvidence {
  if (!existsSync(path)) return emptyEvidence();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`provider qualification evidence is unreadable: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("provider qualification evidence must be an object");
  }
  const candidate = parsed as Partial<ProviderQualificationEvidence>;
  if (candidate.schemaVersion !== 1 || typeof candidate.contractVersion !== "number" || !candidate.providers || typeof candidate.providers !== "object") {
    throw new Error("provider qualification evidence has an unsupported schema");
  }
  for (const record of Object.values(candidate.providers)) {
    if (record != null && !isQualificationRecord(record)) {
      throw new Error("provider qualification evidence contains an invalid provider record");
    }
  }
  return candidate as ProviderQualificationEvidence;
}

export function writeQualificationRecord(
  record: ProviderQualificationRecord,
  path: string = qualificationEvidencePath(),
): void {
  if (record.candidate?.staged && (resolve(path) === resolve(qualificationEvidencePath()) || resolve(path) === resolve(qualificationEvidencePath(homedir())))) {
    throw new Error("staged qualification record cannot overwrite active production qualification evidence");
  }
  let evidence: ProviderQualificationEvidence;
  try {
    evidence = readQualificationEvidence(path);
  } catch {
    evidence = emptyEvidence();
  }
  const next: ProviderQualificationEvidence = {
    schemaVersion: 1,
    contractVersion: PROVIDER_CONTRACT_VERSION,
    updatedAt: record.qualifiedAt,
    providers: {
      ...evidence.providers,
      [record.provider]: record,
    },
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

/** Environment variable through which an ACP provider's executable is selected, or null when it has none. */
export function stagedExecutableEnvKey(providerId: ProviderId): string | null {
  const keys = getAcpProviderPolicy(providerId)?.qualificationEnvKeys ?? [];
  return keys.find((key) => /_ACP_COMMAND$/.test(key)) ?? null;
}

function resolveExecutableFile(command: string, env: QualificationEnv): string | null {
  const candidates = command.includes("/")
    ? [isAbsolute(command) ? command : join(process.cwd(), command)]
    : (env.PATH ?? process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, command));
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      if (statSync(real).isFile()) return real;
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** Identify the executable that qualification exercises. */
export function describeQualificationCandidate(
  command: string,
  env: QualificationEnv = process.env,
  staged = false,
): ProviderQualificationCandidate {
  const file = resolveExecutableFile(command, env);
  if (!file) return { executable: command, sha256: null, staged };
  try {
    return { executable: file, sha256: sha256File(file), staged };
  } catch {
    // An executable that cannot be read (for example mode 0111) is still run by
    // the runtime. Record it as unbound rather than failing qualification.
    return { executable: file, sha256: null, staged };
  }
}

export function currentQualificationRuntime(
  providerId: ProviderId,
  env: Record<string, string | undefined> = process.env,
): string {
  return resolveProviderRuntime(providerId, env).runtimeIdentity;
}

export function isQualificationCurrent(
  record: ProviderQualificationRecord | null | undefined,
  providerId: ProviderId,
  installedVersion: string,
  env: QualificationEnv = process.env,
): boolean {
  const runtime = resolveProviderRuntime(providerId, env);
  const normalizedInstalledVersion = normalizeProviderVersion(installedVersion);
  if (runtime.selectedVersion && normalizedInstalledVersion !== runtime.selectedVersion) return false;
  if (!record
    || record.provider !== providerId
    || record.providerVersion !== normalizedInstalledVersion
    || record.contractVersion !== PROVIDER_CONTRACT_VERSION
    || record.executionRuntime !== runtime.runtimeIdentity) {
    return false;
  }
  if (record.candidate?.staged) return false;
  if (record.candidate) {
    const current = describeQualificationCandidate(runtime.executable, env);
    if (record.candidate.executable && current.executable !== record.candidate.executable) {
      return false;
    }
    if (record.candidate.sha256 !== null && current.sha256 !== record.candidate.sha256) {
      return false;
    }
  }
  return true;
}

function failedCheckNames(record: ProviderQualificationRecord): string[] {
  return record.checks.filter((check) => check.status === "fail").map((check) => check.name);
}

export function qualificationHealthCheck(
  providerId: ProviderId,
  installedVersion: string,
  evidencePath: string = qualificationEvidencePath(),
): QualificationHealthResult {
  const version = normalizeProviderVersion(installedVersion);
  let evidence: ProviderQualificationEvidence;
  try {
    evidence = readQualificationEvidence(evidencePath);
  } catch (error) {
    return { status: "red", message: `${providerId} qualification evidence unreadable: ${(error as Error).message}` };
  }
  const record = evidence.providers[providerId];
  if (!isQualificationCurrent(record, providerId, version)) {
    return {
      status: "amber",
      message: `${providerId} ${version} unqualified for provider contract v${PROVIDER_CONTRACT_VERSION}`,
    };
  }
  if (record!.overall === "pass") {
    return {
      status: "green",
      message: `${providerId} ${version} qualified for provider contract v${PROVIDER_CONTRACT_VERSION}`,
    };
  }
  const failures = failedCheckNames(record!);
  const detail = failures.length > 0 ? failures.join(", ") : "prerequisite unavailable";
  return {
    status: record!.overall === "fail" ? "red" : "amber",
    message: `${providerId} ${version} degraded — ${detail}`,
  };
}

interface QualificationStructuredErrorData {
  readonly message?: string;
  readonly additionalDetails?: string;
  readonly errorInfo?: string | Readonly<Record<string, unknown>>;
  /** Compatibility alias supplied by the Codex ACP adapter. */
  readonly codexErrorInfo?: string | Readonly<Record<string, unknown>>;
  /** Structured service error name supplied by OpenCode ACP. */
  readonly errorName?: string;
}

function qualificationDiagnostic(error: Error, env: QualificationEnv): string {
  const data = (error as Error & { data?: unknown }).data;
  const structured = data && typeof data === "object"
    ? data as QualificationStructuredErrorData
    : null;
  const info = structured?.errorInfo ?? structured?.codexErrorInfo ?? structured?.errorName;
  const infoLabel = typeof info === "string"
    ? info
    : info && typeof info === "object"
      ? Object.keys(info)[0]
      : null;
  const diagnostic = [
    error.message,
    structured?.message,
    structured?.additionalDetails,
    infoLabel ? `providerErrorInfo=${infoLabel}` : null,
  ].filter((part): part is string => Boolean(part)).join(" | ").slice(0, 500);
  return redactProviderApiKeySecrets(diagnostic, env);
}

function checkForError(
  providerId: ProviderId,
  error: Error,
  name: ProviderQualificationCheck["name"],
  env: QualificationEnv = process.env,
): {
  check: ProviderQualificationCheck;
  overall: "degraded" | "fail";
} {
  const classification = classifyProviderError(providerId, error);
  const diagnostic = qualificationDiagnostic(error, env);
  if (classification.kind === "auth_required") {
    return {
      check: { name, status: "not_authenticated", diagnostic },
      overall: "degraded",
    };
  }
  if (classification.kind === "capacity_exhausted"
    || classification.kind === "model_unavailable"
    || classification.kind === "transient") {
    return {
      check: { name, status: classification.kind, diagnostic },
      overall: "degraded",
    };
  }
  return {
    check: { name, status: "fail", diagnostic },
    overall: "fail",
  };
}

function resolveBridgeCommit(cwd: string): string {
  const configured = process.env.AGENT_BRIDGE_COMMIT
    ?? process.env.BRIDGE_COMMIT
    ?? process.env.BRIDGE_RELEASE_COMMIT;
  if (configured?.trim()) return configured.trim();
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
  } catch {
    return "unknown";
  }
}

function toContextEnv(env: QualificationEnv): Record<string, string> {
  const context: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) context[key] = value;
  }
  return context;
}

async function runQualificationInvocation({
  providerId,
  command,
  args,
  cwd,
  homeDir,
  timeoutMs,
  idleTimeoutMs,
  runtimeEnv,
}: {
  providerId: ProviderId;
  command: string;
  args: string[];
  cwd: string;
  homeDir: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  runtimeEnv: QualificationEnv;
}): Promise<string> {
  void homeDir;
  const supervisorOptions = {
    ...buildQualificationSupervisorOptions(providerId, timeoutMs, idleTimeoutMs),
    contextEnv: toContextEnv(runtimeEnv),
  };
  return runCli(command, args, cwd, supervisorOptions);
}

async function executeNativeQualificationCheck({
  providerId,
  executable,
  cwd,
  homeDir,
  timeoutMs,
  idleTimeoutMs,
  executionMode,
  runtimeEnv,
  sessionId,
  model,
}: {
  providerId: ProviderId;
  executable: string;
  cwd: string;
  homeDir: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  executionMode: "safe" | "trusted";
  runtimeEnv: QualificationEnv;
  sessionId: string | null;
  model: string | null;
}): Promise<{ sessionId: string | null }> {
  const bot = providerBotKind(providerId);
  const adapter = getProviderAdapter(providerId);
  const invocation = buildQualificationInvocation({
    providerId,
    executable,
    prompt: sessionId ? RESUME_PROBE : FRESH_PROBE,
    sessionId,
    executionMode,
    homeDir,
    toolMode: qualificationToolMode(providerId, runtimeEnv),
    model,
  });

  if (sessionId && invocation.nativeSessionMode !== "resume") {
    throw new Error(`provider resume compatibility failed: invocation did not enter native resume mode for session ${sessionId}`);
  }
  if (!sessionId && invocation.nativeSessionMode !== "fresh") {
    throw new Error("provider invocation compatibility failed: fresh qualification did not enter native fresh mode");
  }

  const supervisorOptions = {
    ...buildQualificationSupervisorOptions(providerId, timeoutMs, idleTimeoutMs),
    contextEnv: toContextEnv(runtimeEnv),
  };
  let parsed;
  try {
    if (invocation.transport === "acp-stdio") {
      const runId = randomUUID();
      parsed = await runOwnedQualificationProbe(runId, () => runProviderInvocation(
        bot,
        invocation,
        cwd,
        { ...supervisorOptions, bot, eventContext: { runId, bot, chatId: "qualification", chatKey: `qualification:${providerId}` } },
        {
          prompt: sessionId ? RESUME_PROBE : FRESH_PROBE,
          sessionId,
          command: invocation.command,
          model,
          modelRequired: Boolean(model),
          executionMode,
          outputFormat: "json",
          soulContext: null,
          attachments: [],
          outputDir: null,
          effort: null,
          toolMode: qualificationToolMode(providerId, runtimeEnv),
        },
        { conversationId: `qualify:${providerId}`, runId },
      ));
    } else {
      const stdout = await runQualificationInvocation({
        providerId,
        command: invocation.command,
        args: invocation.args,
        cwd,
        homeDir,
        timeoutMs,
        idleTimeoutMs,
        runtimeEnv,
      });
      parsed = parseCliResult({
        bot,
        stdout,
        outputFormat: qualificationOutputFormat(invocation.args),
      });
    }
  } catch (caught) {
    if (invocation.transport === "acp-stdio") throw caught;
    const error = caught instanceof Error ? caught : new Error(String(caught));
    throw new Error(`provider native result parsing failed: ${error.message}`);
  }

  if (!parsed.text.trim()) {
    throw new Error("provider native result parsing failed: native result did not contain a non-empty response");
  }
  if (!parsed.sessionId?.trim()) {
    if (sessionId) throw new Error("provider session identity missing from native result");
    return { sessionId: null };
  }
  if (sessionId && parsed.sessionId !== sessionId) {
    throw new Error(`provider resume compatibility failed: native session identity expected ${sessionId}, observed ${parsed.sessionId}`);
  }

  return { sessionId: parsed.sessionId };
}

function createRepositoryGroundingFixture(providerId: ProviderId): {
  cwd: string;
  sourceFact: string;
  instructionMarker: string;
} {
  const cwd = mkdtempSync(join(tmpdir(), `agent-bridge-grounding-${providerId}-`));
  const nonce = randomUUID().replace(/-/g, "");
  const sourceFact = `AGENT_BRIDGE_GROUNDING_FACT_${nonce}`;
  const instructionMarker = `AGENT_BRIDGE_GROUNDING_INSTRUCTION_${nonce}`;
  try {
    mkdirSync(join(cwd, "src"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(cwd, "src", "repositoryGroundingFixture.ts"),
      `export const repositoryGroundingQualificationFact = "${sourceFact}";\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    writeFileSync(
      join(cwd, "AGENTS.md"),
      [
        "# Agent Bridge provider qualification",
        "",
        "For implementation-specific questions in this repository, inspect relevant implementation source before answering.",
        `When answering the repository-grounding qualification question, include this exact marker: ${instructionMarker}`,
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o600 },
    );
    writeFileSync(
      join(cwd, "CLAUDE.md"),
      "`AGENTS.md` is authoritative for repository instructions. Read it before answering implementation-specific questions.\n",
      { encoding: "utf8", mode: 0o600 },
    );
    writeFileSync(
      join(cwd, "ANTIGRAVITY.md"),
      "`AGENTS.md` is authoritative for repository instructions. Read it before answering implementation-specific questions.\n",
      { encoding: "utf8", mode: 0o600 },
    );
    execFileSync("git", ["init", "--quiet"], {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 5_000,
    });
    return { cwd, sourceFact, instructionMarker };
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
}

async function executeRepositoryGroundingCheck({
  providerId,
  executable,
  homeDir,
  timeoutMs,
  idleTimeoutMs,
  executionMode,
  runtimeEnv,
  model,
}: {
  providerId: ProviderId;
  executable: string;
  homeDir: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  executionMode: "safe" | "trusted";
  runtimeEnv: QualificationEnv;
  model: string | null;
}): Promise<void> {
  const bot = providerBotKind(providerId);
  const fixture = createRepositoryGroundingFixture(providerId);
  try {
    const invocation = buildQualificationInvocation({
      providerId,
      executable,
      prompt: REPOSITORY_GROUNDING_PROBE,
      sessionId: null,
      executionMode,
      homeDir,
      toolMode: "default",
      model,
    });
    if (invocation.nativeSessionMode !== "fresh") {
      throw new Error("repository grounding qualification failed: invocation did not enter native fresh mode");
    }
    const supervisorOptions = {
      ...buildQualificationSupervisorOptions(providerId, timeoutMs, idleTimeoutMs),
      contextEnv: toContextEnv(runtimeEnv),
    };
    const runId = randomUUID();
    const parsed = invocation.transport === "acp-stdio"
      ? await runOwnedQualificationProbe(runId, () => runProviderInvocation(
          bot,
          invocation,
          fixture.cwd,
          { ...supervisorOptions, bot, eventContext: { runId, bot, chatId: "qualification", chatKey: `qualification:${providerId}:grounding` } },
          {
            prompt: REPOSITORY_GROUNDING_PROBE,
            sessionId: null,
            command: invocation.command,
            model,
            modelRequired: Boolean(model),
            executionMode,
            outputFormat: "json",
            soulContext: null,
            attachments: [],
            outputDir: null,
            effort: null,
            toolMode: "default",
          },
          { conversationId: `qualify:${providerId}:grounding`, runId },
        ))
      : parseCliResult({
          bot,
          stdout: await runQualificationInvocation({
            providerId,
            command: invocation.command,
            args: invocation.args,
            cwd: fixture.cwd,
            homeDir,
            timeoutMs,
            idleTimeoutMs,
            runtimeEnv,
          }),
          outputFormat: qualificationOutputFormat(invocation.args),
        });
    const missing: string[] = [];
    if (!parsed.text.includes(fixture.sourceFact)) missing.push("source fact");
    if (!parsed.text.includes(fixture.instructionMarker)) missing.push("repository instruction marker");
    if (missing.length > 0) {
      throw new Error(`repository grounding qualification failed: response omitted ${missing.join(" and ")}`);
    }
  } finally {
    rmSync(fixture.cwd, { recursive: true, force: true });
  }
}

export async function qualifyProvider(options: ProviderQualificationOptions): Promise<ProviderQualificationRecord> {
  const runtimeEnv = options.env ?? process.env;
  const model = options.model?.trim() || null;
  if (options.providerId === "opencode") {
    if (!model) throw new Error("OpenCode qualification requires an explicit advertised --model");
    if (model.startsWith("openrouter/") && !model.endsWith(":free")) {
      throw new Error("OpenRouter qualification requires an advertised :free model; paid inference is not authorised");
    }
  }
  const runtime = resolveProviderRuntime(options.providerId, runtimeEnv);
  const executable = options.executable ?? runtime.executable;
  assertQualificationRuntimeEnvironment(options.providerId, runtimeEnv);
  const stagedExecutable = options.stagedExecutable === true;
  // ACP providers are launched from the runtime environment, never from the
  // `executable` argument, so the exercised binary is the one the runtime selects.
  const exercisedExecutable = runtime.transport === "acp-stdio" ? runtime.executable : executable;
  if (stagedExecutable && exercisedExecutable !== executable) {
    throw new Error(
      `staged ${options.providerId} executable ${executable} is not the executable the runtime environment selects `
      + `(${exercisedExecutable}); select it through ${stagedExecutableEnvKey(options.providerId) ?? "the runtime environment"}`,
    );
  }
  const candidate = describeQualificationCandidate(exercisedExecutable, runtimeEnv, stagedExecutable);
  const runtimePolicy = resolveQualificationRuntimePolicy(
    options.providerId,
    runtimeEnv,
    options.timeoutMs,
    options.idleTimeoutMs,
  );
  const { executionMode, timeoutMs, idleTimeoutMs } = runtimePolicy;
  const homeDir = options.homeDir ?? homedir();
  const ownsWorkspace = !options.cwd;
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), `agent-bridge-qualify-${options.providerId}-`));
  const defaultEvidencePath = qualificationEvidencePath(homeDir);
  if (stagedExecutable) {
    if (!options.evidencePath) {
      throw new Error("--staged-executable requires an explicit evidence path and cannot overwrite active production qualification evidence");
    }
    if (resolve(options.evidencePath) === resolve(defaultEvidencePath) || resolve(options.evidencePath) === resolve(qualificationEvidencePath(homedir()))) {
      throw new Error("staged qualification cannot overwrite active production qualification evidence");
    }
  }
  const evidencePath = options.evidencePath ?? defaultEvidencePath;
  const qualifiedAt = new Date().toISOString();
  const checks: ProviderQualificationCheck[] = [];
  const requestedExpectedVersion = options.expectedVersion
    ? normalizeProviderVersion(options.expectedVersion)
    : null;
  let providerVersion = runtime.selectedVersion ?? requestedExpectedVersion ?? "unknown";
  let overall: ProviderQualificationRecord["overall"] = "pass";

  const versionCommand = resolveQualificationVersionCommand(options.providerId, runtimeEnv, executable);
  try {
    try {
      if (runtime.selectedVersion && requestedExpectedVersion && requestedExpectedVersion !== runtime.selectedVersion) {
        throw new Error(
          `qualification expectation mismatch: release lock requires ${runtime.selectedVersion}, requested ${requestedExpectedVersion}`,
        );
      }
      const versionOutput = execFileSync(versionCommand, [...runtime.versionArgs], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: timeoutMs === 0 ? 10_000 : Math.min(timeoutMs, 10_000),
      }).trim();
      providerVersion = normalizeProviderVersion(versionOutput);
      assertReleaseLockedVersion(options.providerId, providerVersion, runtimeEnv);
      if (requestedExpectedVersion && providerVersion !== requestedExpectedVersion) {
        throw new Error(`installed version mismatch: expected ${requestedExpectedVersion}, observed ${providerVersion}`);
      }
      checks.push({ name: "version", status: "pass", diagnostic: versionOutput.slice(0, 200) });
    } catch (error) {
      checks.push({ name: "version", status: "fail", diagnostic: (error as Error).message.slice(0, 500) });
      checks.push({ name: "fresh_prompt", status: "not_applicable" });
      checks.push({ name: "session_resume", status: "not_applicable" });
      checks.push({ name: "repository_grounding", status: "not_applicable" });
      overall = "fail";
      const record: ProviderQualificationRecord = {
        provider: options.providerId,
        providerVersion,
        ...(model ? { model } : {}),
        previousVersion: options.previousVersion ?? null,
        bridgeCommit: options.bridgeCommit ?? resolveBridgeCommit(cwd),
        contractVersion: PROVIDER_CONTRACT_VERSION,
        qualifiedAt,
        environment: options.environment ?? runtimeEnv.AGENT_BRIDGE_ENVIRONMENT_CLASS ?? "managed-appliance",
        overall,
        checks,
        executionRuntime: currentQualificationRuntime(options.providerId, runtimeEnv),
        candidate,
      };
      writeQualificationRecord(record, evidencePath);
      return record;
    }

    let freshSessionId: string | null = null;
    try {
      const fresh = await executeNativeQualificationCheck({
        providerId: options.providerId,
        executable,
        cwd,
        homeDir,
        timeoutMs,
        idleTimeoutMs,
        executionMode,
        runtimeEnv,
        sessionId: null,
        model,
      });
      freshSessionId = fresh.sessionId;
      checks.push({ name: "fresh_prompt", status: "pass" });
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught));
      const failure = checkForError(options.providerId, error, "fresh_prompt", runtimeEnv);
      checks.push(failure.check);
      checks.push({ name: "session_resume", status: "not_applicable" });
      checks.push({ name: "repository_grounding", status: "not_applicable" });
      overall = failure.overall;
    }

    if (checks.some((check) => check.name === "fresh_prompt" && check.status === "pass")) {
      if (freshSessionId) {
        try {
          await executeNativeQualificationCheck({
            providerId: options.providerId,
            executable,
            cwd,
            homeDir,
            timeoutMs,
            idleTimeoutMs,
            executionMode,
            runtimeEnv,
            sessionId: freshSessionId,
            model,
          });
          checks.push({ name: "session_resume", status: "pass" });
        } catch (caught) {
          const error = caught instanceof Error ? caught : new Error(String(caught));
          const failure = checkForError(options.providerId, error, "session_resume", runtimeEnv);
          checks.push(failure.check);
          overall = failure.overall;
        }
      } else {
        checks.push({ name: "session_resume", status: "not_applicable" });
      }
    }

    if (checks.some((check) => check.name === "fresh_prompt" && check.status === "pass")) {
      try {
        await executeRepositoryGroundingCheck({
          providerId: options.providerId,
          executable,
          homeDir,
          timeoutMs,
          idleTimeoutMs,
          executionMode,
          runtimeEnv,
          model,
        });
        checks.push({ name: "repository_grounding", status: "pass" });
      } catch (caught) {
        const error = caught instanceof Error ? caught : new Error(String(caught));
        const failure = checkForError(options.providerId, error, "repository_grounding", runtimeEnv);
        checks.push(failure.check);
        overall = failure.overall;
      }
    }

    const record: ProviderQualificationRecord = {
      provider: options.providerId,
      providerVersion,
      ...(model ? { model } : {}),
      previousVersion: options.previousVersion ?? null,
      bridgeCommit: options.bridgeCommit ?? resolveBridgeCommit(cwd),
      contractVersion: PROVIDER_CONTRACT_VERSION,
      qualifiedAt,
      environment: options.environment ?? runtimeEnv.AGENT_BRIDGE_ENVIRONMENT_CLASS ?? "managed-appliance",
      overall,
      checks,
      executionRuntime: currentQualificationRuntime(options.providerId, runtimeEnv),
        candidate,
    };
    writeQualificationRecord(record, evidencePath);
    return record;
  } finally {
    if (ownsWorkspace) rmSync(cwd, { recursive: true, force: true });
  }
}

export async function qualifyProviderIfNeeded(
  options: ProviderQualificationOptions & { installedVersion?: string },
): Promise<{ record: ProviderQualificationRecord; ran: boolean }> {
  const runtimeEnv = options.env ?? process.env;
  assertQualificationRuntimeEnvironment(options.providerId, runtimeEnv);
  const evidencePath = options.evidencePath ?? qualificationEvidencePath(options.homeDir ?? homedir());
  const executable = options.executable ?? resolveProviderRuntime(options.providerId, runtimeEnv).executable;
  let observedVersion: string;
  try {
    observedVersion = readProviderVersion(options.providerId, executable, runtimeEnv);
  } catch {
    const evidence = readQualificationEvidence(evidencePath);
    const current = evidence.providers[options.providerId];
    const record = await qualifyProvider({
      ...options,
      executable,
      evidencePath,
      expectedVersion: undefined,
      previousVersion: options.previousVersion ?? current?.providerVersion ?? null,
    });
    return { record, ran: true };
  }
  const evidence = readQualificationEvidence(evidencePath);
  const current = evidence.providers[options.providerId];
  if (isQualificationCurrent(current, options.providerId, observedVersion, runtimeEnv)
    && (current?.model ?? null) === (options.model?.trim() || null)) {
    return { record: current!, ran: false };
  }
  const record = await qualifyProvider({
    ...options,
    executable,
    evidencePath,
    expectedVersion: observedVersion,
    previousVersion: options.previousVersion ?? current?.providerVersion ?? null,
  });
  return { record, ran: true };
}
