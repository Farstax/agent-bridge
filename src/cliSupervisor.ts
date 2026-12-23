/**
 * PURPOSE: Single authoritative child-process lifecycle for CLI execution —
 * spawning, environment scrubbing, the process registry, timers, event
 * emission, cancellation/termination, and close/error settlement.
 * INPUTS: Command/args/cwd plus CliOptions.
 * OUTPUTS: A settled { stdout } outcome; runCli/runCliAsync in src/cli.ts are
 * thin adapters that call runSupervisedProcess() and reshape its return value.
 * NEIGHBORS: src/cli.ts, src/workspaceLock.ts, src/db.ts
 * LOGIC: Issue #135 Phase 2 — replaces what were previously two independently
 * duplicated implementations (runCli, runCliAsync) with one internal runner.
 * Preserves the exact public contracts of runCli()/runCliAsync() and every
 * cancellation/timeout/registry guarantee they previously provided.
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliOptions } from "./types.js";
import { type as evtType } from "./events/types.js";
import type { BridgeEvent } from "./events/types.js";
import type { ExecutionLaneHandle } from "./db.js";
import {
  WORKSPACE_LOCK_CONFLICT_EXIT_CODE,
  buildFileLockedInvocation,
  buildWorkspaceLockedInvocation,
  resolveWorkspaceLockWaitSeconds,
} from "./workspaceLock.js";
import { validateSuccessfulCliExit } from "./cliSuccessfulExitValidation.js";
import {
  filterProviderCredentialEnv,
  getProviderApiKeySecretValues,
  isProviderApiKeyConfigured,
  isProviderApiKeyVerified,
  redactProviderApiKeySecrets,
  verifyProviderApiKey,
} from "./providers/apiKeyAuth.js";
import { createStreamingSecretRedactor } from "./providers/streamingSecretRedactor.js";
import type { ProviderId } from "./providers/types.js";

interface ActiveExecution {
  child: ChildProcess | null;
  /** Admitted Run of the latest provider process. It outlives the tracked child. */
  runId: string | null;
  abortRequested: false | "cancel" | "shutdown";
  lifecycleToken: string | null;
  lifecycleHandle: ExecutionLaneHandle | null;
  lifecycleDone: Promise<void> | null;
  finishLifecycle: (() => void) | null;
  stdioAbort: AbortController | null;
  cancellationCleanup: ReturnType<typeof killRunOwnedDescendants> | null;
}

const activeExecutions = new Map<number | string, ActiveExecution>();
const abortedChildren = new WeakSet<ChildProcess>();
let serviceShutdownRequested = false;

const STRIPPED_ENV_KEYS = /^TELEGRAM_BOT_TOKEN|^TELEGRAM_ALLOWED_USER_IDS/;

export function buildSafeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !STRIPPED_ENV_KEYS.test(k)),
  );
}

function buildChildEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  return { ...buildSafeChildEnv(), ...(extraEnv ?? {}) };
}

const SIGNAL_RETRY_INTERVAL_MS = 25;
const SERVICE_MARKER_ENV = "AGENT_BRIDGE_SERVICE_ID";

export type ExecutionProcessState = "live" | "absent" | "ambiguous";

export { readProcessStartTicks } from "./runOwnedProcesses.js";
import { ACQUISITION_MARKER_ENV, RUN_MARKER_ENV, defaultKillGraceMs, getRunOwnedProcessState, killRunOwnedDescendants, readProcessStartTicks } from "./runOwnedProcesses.js";

// A standalone invocation can use a temporary Run marker only when doing so
// will not replace ownership inherited from its caller.
function canAssignTemporaryOwner(env: NodeJS.ProcessEnv): boolean {
  if (env[RUN_MARKER_ENV] || env[ACQUISITION_MARKER_ENV]) return false;
  return true;
}

function spawnedProcess(pid: number | undefined): { pid: number; startTicks: string } | null {
  const startTicks = readProcessStartTicks(pid);
  return pid && startTicks ? { pid, startTicks } : null;
}

export function resolveSupervisorTimeouts(options: Pick<CliOptions, "timeoutMs" | "idleTimeoutMs"> = {}): {
  timeoutMs: number;
  idleTimeoutMs: number | null;
} {
  return {
    timeoutMs: options.timeoutMs ?? 0,
    idleTimeoutMs: options.idleTimeoutMs ?? null,
  };
}

const CHILD_START_TICKS = Symbol("supervised-child-start-ticks");
const CHILD_TERMINATION = Symbol("supervised-child-termination");
type ChildTermination = { promise: Promise<void>; escalateAt: number };
type IdentifiedChild = ChildProcess & { [CHILD_START_TICKS]?: string | null; [CHILD_TERMINATION]?: ChildTermination };

interface OomCounter {
  group: string;
  dev: bigint;
  ino: bigint;
  count: bigint;
}

/** A shared cgroup count is evidence of an OOM kill, not of its victim.
 * Read the same kernel file incarnation before spawn and on unexpected SIGKILL.
 * Missing cgroup v2 support, permissions or malformed evidence stay unknown. */
function observeOomCounter(): OomCounter | null {
  if (process.platform !== "linux") return null;
  try {
    const group = readFileSync("/proc/self/cgroup", "utf8").split("\n").find(line => line.startsWith("0::"))?.slice(3);
    if (!group?.startsWith("/") || group.split("/").includes("..")) return null;
    const fd = openSync(join("/sys/fs/cgroup", group, "memory.events"), "r");
    try {
      const { dev, ino } = fstatSync(fd, { bigint: true });
      const count = readFileSync(fd, "utf8").match(/^oom_kill ([0-9]+)$/m)?.[1];
      return count === undefined ? null : { group, dev, ino, count: BigInt(count) };
    } finally { closeSync(fd); }
  } catch { return null; }
}

function annotatePossibleOom(error: Error, baseline: OomCounter | null, signal: NodeJS.Signals | null): Error {
  if (!baseline || signal !== "SIGKILL") return error;
  const current = observeOomCounter();
  if (current?.group !== baseline.group || current.dev !== baseline.dev || current.ino !== baseline.ino) return error;
  const delta = current.count - baseline.count;
  // Preserve the original provider error and recovery classification.
  if (delta > 0n && delta <= BigInt(Number.MAX_SAFE_INTEGER)) {
    try { Object.assign(error, { oomKillDelta: Number(delta) }); } catch { /* diagnostic must not replace the original error */ }
  }
  return error;
}

export function possibleOomKill(error: unknown): { delta: number; message: string } | null {
  const delta = (error as { oomKillDelta?: unknown } | null)?.oomKillDelta;
  return typeof delta === "number" && Number.isSafeInteger(delta) && delta > 0
    ? { delta, message: `Possible out-of-memory kill (SIGKILL; shared cgroup oom_kill increased by ${delta}; victim unconfirmed)` } : null;
}

/** One owner-marker and child-identity boundary for both CLI transports. */
function spawnOwnedChild(
  invocation: { command: string; args: string[] },
  cwd: string,
  options: Pick<CliOptions, "bot" | "eventContext">,
  redactionEnv: NodeJS.ProcessEnv,
): { child: ChildProcessWithoutNullStreams; processRunId: string | null; oomBaseline: OomCounter | null } {
  const childEnv = filterProviderCredentialEnv(options.bot, redactionEnv);
  if (options.bot === "opencode" && isProviderApiKeyConfigured("opencode", redactionEnv) && !childEnv.OPENROUTER_API_KEY) {
    throw new Error("OpenRouter authentication required");
  }
  const processRunId = options.eventContext?.runId ?? (canAssignTemporaryOwner(childEnv) ? randomUUID() : null);
  if (processRunId) childEnv[RUN_MARKER_ENV] = processRunId;
  if (options.eventContext?.serviceId) childEnv[SERVICE_MARKER_ENV] = options.eventContext.serviceId;
  if (options.eventContext?.acquisitionId) childEnv[ACQUISITION_MARKER_ENV] = options.eventContext.acquisitionId;
  const oomBaseline = observeOomCounter();
  const child = spawn(invocation.command, invocation.args, { cwd, shell: false, detached: true, env: childEnv });
  (child as IdentifiedChild)[CHILD_START_TICKS] = readProcessStartTicks(child.pid);
  return { child, processRunId, oomBaseline };
}

export function killChildTree(child: ChildProcess, graceMs: number = defaultKillGraceMs(), runId?: string | null): Promise<void> {
  const pid = child.pid;
  const running = child.exitCode === null && child.signalCode === null;
  const streamsClosed = !running && child.stdio.every((stream) => !stream || stream.closed);
  const identity = child as IdentifiedChild;
  if (running && identity[CHILD_TERMINATION]) {
    identity[CHILD_TERMINATION]!.escalateAt = Math.min(identity[CHILD_TERMINATION]!.escalateAt, Date.now() + graceMs);
    return identity[CHILD_TERMINATION]!.promise;
  }
  const closed = streamsClosed ? Promise.resolve() : new Promise<void>((resolve) => child.once("close", () => resolve()));
  const afterExit = () => closed;
  if (!running) {
    // The provider leader has settled. Close our inherited pipe ends so a tool
    // it detached cannot hold the logical Run open after normal settlement.
    for (const stream of child.stdio) stream?.destroy();
    return Promise.resolve();
  }
  let startTicks = identity[CHILD_START_TICKS] ?? readProcessStartTicks(pid);
  const signal = (sig: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    // Check the leader instance before signalling; the OS can still race this check.
    const observedTicks = readProcessStartTicks(pid);
    if (pid && !observedTicks) return false;
    if (startTicks && observedTicks && observedTicks !== startTicks) return false;
    startTicks ??= observedTicks;
    if (pid) {
      try { process.kill(-pid, sig); return true; } catch { /* try the known child */ }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try { return child.kill(sig); } catch { /* retry while the child remains alive */ }
    }
    return false;
  };
  let termSent = signal("SIGTERM");
  if (!pid) return Promise.resolve();

  const termination: ChildTermination = { promise: Promise.resolve(), escalateAt: Date.now() + graceMs };
  termination.promise = new Promise((resolve, reject) => {
    let finished = false;
    const finish = (waitForClose = true, error?: Error) => {
      if (!waitForClose) {
        for (const stream of child.stdio) stream?.destroy();
        if (error) reject(error);
        else resolve();
        return;
      }
      void afterExit().then(resolve);
    };
    const poll = () => {
      if (finished) return;
      const now = Date.now();
      const observedTicks = readProcessStartTicks(pid);
      if (!startTicks && observedTicks) startTicks = observedTicks;
      const leaderSettled = child.exitCode !== null || child.signalCode !== null;
      const ownershipLost = Boolean(startTicks && observedTicks && observedTicks !== startTicks);
      const ownershipUnobservable = !observedTicks;
      if (leaderSettled) {
        finished = true;
        finish(false);
        return;
      }
      if (ownershipLost || ownershipUnobservable) {
        finished = true;
        finish(false, new Error(`Refusing to signal supervised child ${pid}: process identity is ${ownershipLost ? "reused" : "unobservable"}`));
        return;
      }
      const live = child.exitCode === null && child.signalCode === null;
      if (live) {
        if (now >= termination.escalateAt) signal("SIGKILL");
        else if (!termSent) termSent = signal("SIGTERM");
      } else {
        finished = true;
        finish(false);
        return;
      }
      setTimeout(poll, SIGNAL_RETRY_INTERVAL_MS);
    };
    poll();
  });
  identity[CHILD_TERMINATION] = termination;
  // Some callers are deliberately fire-and-forget. Keep unsafe-ownership
  // failures observable to awaiters without creating an unhandled rejection.
  void termination.promise.catch(() => undefined);
  return termination.promise;
}

export class CliTimeoutError extends Error {
  public readonly category = "timeout";
  constructor(message: string, public readonly timeoutKind: "hard" | "idle") {
    super(message);
    this.name = "CliTimeoutError";
  }
}

/** Another Run holds this Git worktree; the bounded lock wait expired before the provider started. */
export class WorkspaceLockBusyError extends Error {
  public readonly category = "workspace_busy";
  constructor(message = "Another Run is using this workspace's Git worktree. Try again when it finishes.") {
    super(message);
    this.name = "WorkspaceLockBusyError";
  }
}

/** ACP stdio inactivity is recoverable by the owning logical run. */
export class ProviderStallError extends Error {
  public readonly category = "provider_stall";
  constructor(message: string) {
    super(message);
    this.name = "ProviderStallError";
  }
}

function killChild(child: ChildProcess, graceMs: number = defaultKillGraceMs(), runId?: string | null): Promise<void> {
  abortedChildren.add(child);
  return killChildTree(child, graceMs, runId);
}

function deregisterProcess(chatId: number | string, child: ChildProcess): void {
  const active = activeExecutions.get(chatId);
  if (active?.child === child) {
    active.child = null;
    if (!active.lifecycleToken && !active.abortRequested) activeExecutions.delete(chatId);
  }
}

function registerProcess(chatId: number | string, child: ChildProcess, runId: string | null): void {
  const active = activeExecutions.get(chatId);
  if (active) {
    active.child = child;
    active.runId = runId;
    if (active.abortRequested) {
      void killChild(child, undefined, active.runId);
    }
  } else {
    activeExecutions.set(chatId, { child, runId, abortRequested: false, lifecycleToken: null, lifecycleHandle: null, lifecycleDone: null, finishLifecycle: null, stdioAbort: null, cancellationCleanup: null });
  }
}

export function beginExecutionLifecycle(chatId: number | string, handle: ExecutionLaneHandle | null): string {
  const token = randomUUID();
  let finishLifecycle!: () => void;
  const lifecycleDone = new Promise<void>((resolve) => { finishLifecycle = resolve; });
  const active = activeExecutions.get(chatId);
  activeExecutions.set(chatId, {
    child: active?.child ?? null,
    runId: active?.child ? active.runId : null,
    abortRequested: active?.abortRequested ?? false,
    lifecycleToken: token,
    lifecycleHandle: handle,
    lifecycleDone,
    finishLifecycle,
    stdioAbort: active?.stdioAbort ?? null,
    cancellationCleanup: active?.cancellationCleanup ?? null,
  });
  return token;
}

export function completeExecutionLifecycle(chatId: number | string, token: string): void {
  const active = activeExecutions.get(chatId);
  if (!active || active.lifecycleToken !== token) return;
  active.finishLifecycle?.();
  active.lifecycleToken = null;
  active.lifecycleHandle = null;
  active.lifecycleDone = null;
  active.finishLifecycle = null;
  if (!active.child) activeExecutions.delete(chatId);
}

export function getExecutionProcessState(runId: string): ExecutionProcessState {
  for (const active of activeExecutions.values()) {
    if (active.lifecycleHandle?.runId === runId) return "live";
  }

  return getRunOwnedProcessState(runId);
}

export function isExecutionActive(runId: string): boolean {
  return getExecutionProcessState(runId) === "live";
}

export function abortCliProcess(chatId: number | string): boolean {
  const active = activeExecutions.get(chatId);
  if (!active) return false;
  active.abortRequested ||= "cancel";
  active.stdioAbort?.abort();
  if (active.child) killChild(active.child, undefined, active.runId);
  return true;
}

/** Resolves when the supervised provider process has exited. */
export async function abortCliProcessAndWait(chatId: number | string, graceMs?: number): Promise<boolean> {
  const active = activeExecutions.get(chatId);
  if (!active) return false;
  active.abortRequested ||= "cancel";
  active.stdioAbort?.abort();
  const closedPromises: Promise<void>[] = [];

  if (active?.child) {
    const child = active.child;
    const closed = new Promise<void>((resolve) => {
      const done = () => resolve();
      child.once("close", done);
      child.once("error", () => { if (!child.pid) done(); });
    });
    closedPromises.push(closed);
    closedPromises.push(killChild(child, graceMs, active.runId));
  }

  if (closedPromises.length > 0) {
    await Promise.all(closedPromises);
  }
  // Normal provider settlement never scans or kills detached tools. Explicit
  // cancellation gets one bounded cleanup attempt against exact Run markers.
  if (active.runId && active.abortRequested === "cancel") {
    active.cancellationCleanup ??= killRunOwnedDescendants(active.runId, graceMs ?? defaultKillGraceMs());
    const state = await active.cancellationCleanup;
    if (state !== "absent") throw new Error(`Run cancellation cleanup is ${state}; detached work may remain`);
  }
  return true;
}

/** A newly owned lane has not started a provider for its first Run yet. */
function firstLifecycleAttempt(options: CliOptions): boolean {
  if (options.chatId == null || !options.eventContext?.runId) return false;
  const active = activeExecutions.get(options.chatId);
  if (!active?.lifecycleToken || active.child || active.runId !== null) return false;
  active.runId = options.eventContext.runId;
  return true;
}

export function isAbortRequested(chatId: string | number): boolean {
  const active = activeExecutions.get(chatId);
  return Boolean(active?.abortRequested);
}

/** Close Run admission for this service before its active execution snapshot. */
export function requestServiceShutdown(): void {
  serviceShutdownRequested = true;
}

export function isShutdownRequested(): boolean {
  return serviceShutdownRequested;
}

export function isChildRunning(chatId: string | number): boolean {
  const active = activeExecutions.get(chatId);
  return !!active?.child;
}

/**
 * Non-destructive lookup of the lane's currently owned execution lock handle,
 * for callers (ACP steering) that need to claim/complete pending-message rows
 * against a still-live turn without aborting it. Unlike
 * {@link abortExecutionAndWait}, this never kills the process or waits for
 * lifecycle completion.
 */
export function getActiveLaneHandle(chatId: string | number): ExecutionLaneHandle | null {
  return activeExecutions.get(chatId)?.lifecycleHandle ?? null;
}

/** `onContained` reports that no provider process of this lane is left, before
 * the owning execution has settled and delivered. */
export async function abortExecutionAndWait(chatId: number | string, onContained?: () => void): Promise<ExecutionLaneHandle | null> {
  const active = activeExecutions.get(chatId);
  if (!active) { onContained?.(); return null; }
  const handle = active.lifecycleHandle;
  await abortCliProcessAndWait(chatId);
  onContained?.();
  await active.lifecycleDone;
  return handle;
}

export function shutdownCliProcesses(): number {
  const count = new Set([...activeExecutions.values()].flatMap((active) => active.child ? [active.child] : [])).size;
  void shutdownCliProcessesAndWait().catch((error) => console.error("[supervisor] shutdown failed", error));
  return count;
}

export async function shutdownCliProcessesAndWait(): Promise<number> {
  const ownedRequest = !serviceShutdownRequested;
  if (ownedRequest) requestServiceShutdown();
  try {
    const entries = [...activeExecutions.entries()];
    const children = new Set(entries.flatMap(([, active]) => active.child ? [active.child] : []));
    await Promise.all(entries.map(async ([chatId, active]) => {
      active.abortRequested = "shutdown";
      const lifecycleDone = active.lifecycleDone;
      await abortCliProcessAndWait(chatId, 100);
      // An admitted lifecycle may launch after shutdown begins. Its abort flag
      // remains set until it finishes, and the final scan covers that attempt.
      await lifecycleDone;
    }));
    for (const [chatId, active] of entries) {
      if (activeExecutions.get(chatId) === active && !active.child && !active.lifecycleToken) activeExecutions.delete(chatId);
    }
    return children.size;
  } finally {
    // Service entrypoints assert process-lifetime closure before stopping their
    // ingress and runners. Standalone shutdown calls own only this scope.
    if (ownedRequest) serviceShutdownRequested = false;
  }
}

const PROMPT_REDACT_THRESHOLD = 100;

export function redactArgs(args: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  return args.map((arg) => {
    const credentialSafe = redactProviderApiKeySecrets(arg, env);
    if (credentialSafe !== arg) return credentialSafe;
    return arg.length > PROMPT_REDACT_THRESHOLD ? `[prompt: ${arg.length}chars]` : arg;
  });
}

function formatSpawnLog(
  command: string,
  args: string[],
  cwd: string,
  chatId?: number | string,
  stdin?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const safeArgs = redactArgs(args, env).map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ");
  const chatPart = chatId != null ? ` chatId=${String(chatId)}` : "";
  const stdinPart = stdin ? ` stdin=[${stdin.length}chars]` : "";
  return `[spawn]${chatPart} cwd=${cwd} command=${command} args=${safeArgs}${stdinPart}`;
}

export async function runSupervisedProcess(
  command: string,
  args: string[],
  cwd: string,
  options: CliOptions = {},
  onProgress?: (text: string) => void,
): Promise<{ stdout: string }> {
  const { timeoutMs, idleTimeoutMs } = resolveSupervisorTimeouts(options);
  const killGraceMs = options.killGraceMs ?? defaultKillGraceMs();
  const onEvent = options.onEvent;
  const evtCtx = options.eventContext;
  const redactionEnv = buildChildEnv(options.contextEnv);
  const providerId: ProviderId | null = options.bot
    ? options.bot === "antigravity" ? "agy" : options.bot
    : null;
  if (
    providerId
    && isProviderApiKeyConfigured(providerId, redactionEnv)
    && !isProviderApiKeyVerified(providerId, redactionEnv)
  ) {
    await verifyProviderApiKey(providerId, { env: redactionEnv });
  }
  const redact = (text: string): string => redactProviderApiKeySecrets(text, redactionEnv);
  const secretValues = getProviderApiKeySecretValues(redactionEnv);
  const stdoutRedactor = createStreamingSecretRedactor(secretValues);
  const stderrRedactor = createStreamingSecretRedactor(secretValues);

  const emit = (event: BridgeEvent) => {
    try {
      const e: BridgeEvent = event.type === "run.failed"
        ? { ...event, error: redact(event.error) }
        : event.type === "text.delta" || event.type === "run.completed"
          ? { ...event, text: redact(event.text) }
          : event;
      if (e.type === "run.started") {
        console.log(`[event] run.started runId=${e.runId} bot=${e.bot} chatId=${e.chatId}`);
      } else if (e.type === "run.completed") {
        console.log(`[event] run.completed runId=${e.runId} sessionId=${e.sessionId}`);
      } else if (e.type === "run.failed") {
        console.log(`[event] run.failed runId=${e.runId} category=${e.category} error="${e.error.replace(/\n/g, " ")}"`);
      } else if (e.type === "run.cancelled") {
        console.log(`[event] run.cancelled runId=${e.runId} reason=${e.reason}`);
      }
      onEvent?.(e);
    } catch {
      /* never let event emission break execution */
    }
  };

  const publishStdout = (safeChunk: string) => {
    if (!safeChunk) return;
    onProgress?.(safeChunk);
    options.onProviderOutputChunk?.(safeChunk);
    if (evtCtx) emit(evtType.textDelta({ ...evtCtx, text: safeChunk, source: "stdout" }));
  };

  return new Promise((resolve, reject) => {
    if (options.chatId != null && activeExecutions.get(options.chatId)?.abortRequested) {
      reject(new Error(`Execution already aborted for chatId=${String(options.chatId)}`));
      return;
    }
    const spawnInvocation = buildWorkspaceLockedInvocation(command, args, cwd, {
      bypassWorkspaceLock: options.bypassWorkspaceLock,
    });
    console.log(formatSpawnLog(command, args, cwd, options.chatId, options.stdin, redactionEnv));
    const { child, processRunId, oomBaseline } = spawnOwnedChild(spawnInvocation, cwd, options, redactionEnv);
    if (options.stdin) child.stdin?.write(options.stdin);
    child.stdin?.end();
    if (options.chatId != null) registerProcess(options.chatId, child, processRunId);
    const pid = child.pid;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let pendingError: Error | null = null;
    let pendingKill: Promise<void> | null = null;

    if (evtCtx) emit(evtType.runStarted({ ...evtCtx, command, cwd, model: null, process: spawnedProcess(pid) }));

    const doReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const doResolve = (val: { stdout: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const timer: NodeJS.Timeout | null = timeoutMs === 0 ? null : setTimeout(() => {
      if (settled || pendingError) return;
      console.error(`[HARD TIMEOUT] CLI hard timeout after ${timeoutMs}ms - killing process\n${formatSpawnLog(command, args, cwd, options.chatId, undefined, redactionEnv)}`);
      if (evtCtx) emit(evtType.runFailed({ ...evtCtx, error: `CLI hard timeout after ${timeoutMs}ms`, category: "timeout" }));
      pendingError = new CliTimeoutError(`CLI hard timeout after ${timeoutMs}ms`, "hard");
      pendingKill = killChildTree(child, killGraceMs, processRunId);
    }, timeoutMs);

    const processWatchTimer = options.processWatch?.({
      args,
      readStdout: () => stdout,
      onFailure: (error, category = "unknown") => {
        if (settled || pendingError) return;
        error.message = redact(error.message);
        (error as any).category = category;
        console.error(`[PROCESS WATCH] ${error.message}${options.chatId != null ? ` chatId=${String(options.chatId)}` : ""}`);
        if (evtCtx) emit(evtType.runFailed({ ...evtCtx, error: error.message, category }));
        pendingError = error;
        pendingKill = killChildTree(child, killGraceMs, processRunId);
      },
    }) ?? null;

    let idleTimer: NodeJS.Timeout | null = null;
    const resetIdleTimer = () => {
      if (idleTimeoutMs === null || idleTimeoutMs === 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled || pendingError) return;
        console.error(`[IDLE TIMEOUT] CLI idle timeout after ${idleTimeoutMs}ms with no stdout/stderr${options.chatId != null ? ` chatId=${String(options.chatId)}` : ""}`);
        if (evtCtx) emit(evtType.runFailed({ ...evtCtx, error: `CLI idle timeout after ${idleTimeoutMs}ms`, category: "timeout" }));
        pendingError = new CliTimeoutError(`CLI idle timeout after ${idleTimeoutMs}ms`, "idle");
        pendingKill = killChildTree(child, killGraceMs, processRunId);
      }, idleTimeoutMs);
    };

    resetIdleTimer();

    child.stdout.on("data", (data) => {
      const chunk = data.toString();
      stdout += chunk;
      resetIdleTimer();
      publishStdout(stdoutRedactor.push(chunk));
    });

    child.stderr.on("data", (data) => {
      const chunk = data.toString();
      stderr += chunk;
      const safeChunk = stderrRedactor.push(chunk);
      if (safeChunk) {
        console.error(`[stderr]${options.chatId != null ? ` chatId=${String(options.chatId)}` : ""} pid=${pid ?? "?"} ${safeChunk.trimEnd()}`);
      }
      resetIdleTimer();
    });

    let closeHandled = false;
    const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (closeHandled) return;
      closeHandled = true;
      if (timer) clearTimeout(timer);
      if (processWatchTimer) clearInterval(processWatchTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (options.chatId != null) deregisterProcess(options.chatId, child);
      publishStdout(stdoutRedactor.flush());
      const safeStderrTail = stderrRedactor.flush();
      if (safeStderrTail) {
        console.error(`[stderr]${options.chatId != null ? ` chatId=${String(options.chatId)}` : ""} pid=${pid ?? "?"} ${safeStderrTail.trimEnd()}`);
      }
      console.log(`[settle]${options.chatId != null ? ` chatId=${String(options.chatId)}` : ""} pid=${pid ?? "?"} code=${code} signal=${signal ?? "none"}`);

      if (settled) return;
      if (pendingError) {
        const err = pendingError;
        (pendingKill ?? Promise.resolve()).then(() => doReject(err));
        return;
      }

      const safeStdout = redact(stdout);
      const safeStderr = redact(stderr);
      const rawOutputBytes = Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
      const safeOutputBytes = Buffer.byteLength(safeStdout) + Buffer.byteLength(safeStderr);
      const redactionApplied = stdout !== safeStdout || stderr !== safeStderr;
      const attachExitDiagnostics = (err: Error) => {
        (err as any).stdout = safeStdout;
        (err as any).stderr = safeStderr;
        (err as any).exitCode = code;
        (err as any).signal = signal;
        (err as any).rawOutputBytes = rawOutputBytes;
        (err as any).safeOutputBytes = safeOutputBytes;
        (err as any).redactionApplied = redactionApplied;
        return err;
      };
      if (signal || (code !== 0 && code !== null)) {
        console.warn(`[cli-exit] bot=${options.bot ?? "unknown"} code=${code ?? "null"} signal=${signal ?? "none"} rawBytes=${rawOutputBytes} safeBytes=${safeOutputBytes} redacted=${redactionApplied}`);
      }
      if (signal && abortedChildren.has(child)) {
        if (evtCtx) emit(evtType.runCancelled({ ...evtCtx, reason: "user" }));
        doResolve({ stdout: safeStdout });
      } else if (signal) {
        const combined = [safeStderr.trim(), safeStdout.slice(-2000).trim()].filter(Boolean).join("\n");
        const diagnostic = combined || "(no diagnostic output)";
        const message = `CLI killed by signal ${signal}: ${diagnostic}`;
        const error = annotatePossibleOom(new Error(message), oomBaseline, signal);
        const oom = possibleOomKill(error);
        if (evtCtx) emit(evtType.runFailed({ ...evtCtx, error: oom?.message ?? (combined ? `CLI killed by signal ${signal}` : message), category: oom ? "possible_oom" : "cli" }));
        doReject(attachExitDiagnostics(error));
      } else if (code !== 0 && code !== null) {
        const combined = [safeStderr.trim(), safeStdout.slice(-2000).trim()].filter(Boolean).join("\n");
        const diagnostic = combined || "(no diagnostic output)";
        const message = `CLI exited with code ${code}: ${diagnostic}`;
        if (evtCtx) emit(evtType.runFailed({ ...evtCtx, error: combined ? `CLI exited with code ${code}` : message, category: "cli" }));
        doReject(attachExitDiagnostics(new Error(message)));
      } else {
        const validationError = validateSuccessfulCliExit(options.bot, { stdout, stderr });
        if (validationError) {
          validationError.message = redact(validationError.message);
          if (evtCtx) emit(evtType.runFailed({ ...evtCtx, error: validationError.message, category: "cli" }));
          (validationError as any).stdout = safeStdout;
          (validationError as any).stderr = safeStderr;
          doReject(validationError);
          return;
        }
        if (evtCtx) emit(evtType.runCompleted({ ...evtCtx, text: safeStdout, sessionId: null }));
        doResolve({ stdout: safeStdout });
      }
    };

    child.once("close", handleExit);
    child.once("exit", (code, signal) => {
      // The provider leader owns completion. A detached tool may inherit its
      // pipes, so allow already-written output to drain through this turn and
      // then close our ends instead of waiting for that tool to exit.
      setImmediate(() => {
        if (closeHandled) return;
        for (const stream of child.stdio) stream?.destroy();
        handleExit(code, signal);
      });
    });

    child.on("error", (error) => {
      error.message = redact(error.message);
      // An error after spawn can be a failed signal, not process exit. Keep
      // the registered child and wait for close before ending this attempt.
      if (child.pid) {
        if (!pendingError && evtCtx) emit(evtType.runFailed({ ...evtCtx, error: error.message, category: "cli" }));
        pendingError ??= error;
        return;
      }
      if (timer) clearTimeout(timer);
      if (processWatchTimer) clearInterval(processWatchTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (options.chatId != null) deregisterProcess(options.chatId, child);
      if (evtCtx) emit(evtType.runFailed({ ...evtCtx, error: error.message, category: "cli" }));
      doReject(error);
    });
  });
}

export interface SupervisedStdio {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly signal: AbortSignal;
}

/**
 * Spawn a long-lived stdio child under the same ownership, timeout, abort,
 * workspace-lock, env-scrubbing, and redaction guarantees as one-shot CLI
 * runs. Stdout is protocol traffic, not user-visible text.
 */
export async function runSupervisedStdioSession<T>(
  command: string,
  args: string[],
  cwd: string,
  options: CliOptions,
  session: (io: SupervisedStdio) => Promise<T>,
): Promise<T> {
  const { timeoutMs, idleTimeoutMs } = resolveSupervisorTimeouts(options);
  const killGraceMs = options.killGraceMs ?? defaultKillGraceMs();
  const redactionEnv = buildChildEnv(options.contextEnv);
  const providerId: ProviderId | null = options.bot
    ? options.bot === "antigravity" ? "agy" : options.bot
    : null;
  if (
    providerId
    && isProviderApiKeyConfigured(providerId, redactionEnv)
    && !isProviderApiKeyVerified(providerId, redactionEnv)
  ) {
    await verifyProviderApiKey(providerId, { env: redactionEnv });
  }
  const redact = (text: string): string => redactProviderApiKeySecrets(text, redactionEnv);
  const stderrRedactor = createStreamingSecretRedactor(getProviderApiKeySecretValues(redactionEnv));
  const stdioAbort = new AbortController();
  if (options.chatId != null && activeExecutions.get(options.chatId)?.abortRequested) {
    throw new Error(`Execution already aborted for chatId=${String(options.chatId)}`);
  }
  const providerInvocation = options.providerCredentialLock
    ? buildFileLockedInvocation(
        command,
        args,
        options.providerCredentialLock.lockFile,
        options.providerCredentialLock.mode,
      )
    : { command, args };
  const spawnInvocation = buildWorkspaceLockedInvocation(providerInvocation.command, providerInvocation.args, cwd, {
    bypassWorkspaceLock: options.bypassWorkspaceLock,
    waitSeconds: resolveWorkspaceLockWaitSeconds(),
  });
  console.log(formatSpawnLog(command, args, cwd, options.chatId, undefined, redactionEnv));
  const { child, processRunId, oomBaseline } = spawnOwnedChild(spawnInvocation, cwd, options, redactionEnv);
  if (!child.stdin || !child.stdout || !child.stderr) {
    child.kill();
    throw new Error("ACP child is missing stdio pipes");
  }
  if (options.chatId != null) {
    registerProcess(options.chatId, child, processRunId);
    const active = activeExecutions.get(options.chatId);
    if (active) active.stdioAbort = stdioAbort;
  }
  const evtCtx = options.eventContext;
  const onEvent = options.onEvent;
  if (evtCtx) {
    onEvent?.(evtType.runStarted({ ...evtCtx, command, cwd, model: null, process: spawnedProcess(child.pid) }));
  }

  let settled = false;
  let pendingError: Error | null = null;
  const timer: NodeJS.Timeout | null = timeoutMs === 0 ? null : setTimeout(() => {
    if (settled) return;
    pendingError = new CliTimeoutError(`CLI hard timeout after ${timeoutMs}ms`, "hard");
    if (evtCtx) onEvent?.(evtType.runFailed({ ...evtCtx, error: pendingError.message, category: "timeout" }));
    stdioAbort.abort(pendingError);
    void killChild(child, killGraceMs, processRunId);
  }, timeoutMs);

  let idleTimer: NodeJS.Timeout | null = null;
  const resetIdleTimer = () => {
    if (idleTimeoutMs === null || idleTimeoutMs === 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (settled) return;
      pendingError = new ProviderStallError(`ACP provider idle timeout: stalled after ${idleTimeoutMs}ms without protocol activity`);
      console.warn(`[PROVIDER STALL] ${pendingError.message}${options.chatId != null ? ` chatId=${String(options.chatId)}` : ""}`);
      // Do not emit run.failed here. The interactive owner may continue the
      // admitted action through provider fallback before terminal lifecycle is decided.
      stdioAbort.abort(pendingError);
      void killChild(child, killGraceMs, processRunId);
    }, idleTimeoutMs);
  };
  resetIdleTimer();

  // ACP stdout is protocol traffic and therefore authoritative liveness.
  // stderr is diagnostic only: periodic logging must not keep a wedged
  // provider alive forever.
  let protocolStarted = false;
  child.stdout.on("data", () => { protocolStarted = true; resetIdleTimer(); });
  // flock --no-fork execs the provider in place, so the conflict status can only
  // be the lock's: before any protocol traffic and only after the full bounded
  // wait, which a provider exiting early on its own cannot imitate.
  const lockWaitSeconds = spawnInvocation.workspaceLock ? resolveWorkspaceLockWaitSeconds() : null;
  const lockWaitStartedAt = Date.now();
  const lockWasBusy = (code: number | null): boolean => lockWaitSeconds !== null
    && code === WORKSPACE_LOCK_CONFLICT_EXIT_CODE
    && !protocolStarted
    && Date.now() - lockWaitStartedAt >= lockWaitSeconds * 1000 - 250;
  const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
  if (lockWaitSeconds !== null) {
    child.once("exit", (code) => {
      if (settled || !lockWasBusy(code)) return;
      pendingError = new WorkspaceLockBusyError();
      stdioAbort.abort(pendingError);
    });
  }
  child.stderr.on("data", (data) => {
    const safeChunk = stderrRedactor.push(data.toString());
    if (safeChunk) {
      console.error(`[stderr]${options.chatId != null ? ` chatId=${String(options.chatId)}` : ""} pid=${child.pid ?? "?"} ${redact(safeChunk).trimEnd()}`);
    }
  });

  // A spawn failure (e.g. a missing ACP adapter binary, ENOENT) surfaces
  // here via the child "error" event. Captured separately from `closed` so
  // the caller sees the real spawn error instead of a downstream write/EPIPE
  // failure from the ACP protocol trying to use an unusable stdin pipe.
  let spawnError: Error | null = null;
  const closed = new Promise<void>((resolve, reject) => {
    child.on("error", (error) => {
      error.message = redact(error.message);
      spawnError = error;
      if (!child.pid) reject(error);
    });
    child.once("close", () => resolve());
  });
  // Attached immediately so a same-tick spawn failure never reports as an
  // unhandled rejection; the real error is still drained in `finally` below
  // and, when present, preferred over whatever `session()` threw.
  closed.catch(() => undefined);

  try {
    const result = await session({
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      signal: stdioAbort.signal,
    });
    return result;
  } catch (error) {
    // The session can reject on stream close before the exit status is delivered.
    const checkLockExit = lockWaitSeconds !== null && !protocolStarted;
    const checkOomExit = oomBaseline && !abortedChildren.has(child) && child.stdout.readableEnded &&
      child.exitCode === null && child.signalCode === null;
    if (!pendingError && !spawnError && (checkLockExit || checkOomExit)) {
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 500).unref())]);
      if (checkLockExit && lockWasBusy(child.exitCode)) pendingError = new WorkspaceLockBusyError();
    }
    if (pendingError) throw pendingError;
    if (spawnError) throw spawnError;
    // Observe before our finally cleanup can send a SIGKILL of its own.
    if (error instanceof Error && !abortedChildren.has(child)) annotatePossibleOom(error, oomBaseline, child.signalCode);
    throw error;
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    if (idleTimer) clearTimeout(idleTimer);
    try { child.stdin.end(); } catch { /* already closed */ }
    await killChild(child, killGraceMs, processRunId).catch(() => undefined);
    await closed.catch(() => undefined);
    if (options.chatId != null) deregisterProcess(options.chatId, child);
  }
}
