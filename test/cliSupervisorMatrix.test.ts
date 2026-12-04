import { areAcquisitionProcessesAbsent, containRunProcesses, getRunOwnedProcessState } from "../src/runOwnedProcesses.js";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  abortCliProcess,
  abortCliProcessAndWait,
  getExecutionProcessState,
  runCli,
  runCliAsync,
  resolveSupervisorTimeouts,
  shutdownCliProcessesAndWait,
  shutdownCliProcesses,
  abortExecutionAndWait,
  beginExecutionLifecycle,
  completeExecutionLifecycle,
  buildCliInvocation,
  buildExecutionOptions,
  isChildRunning,
  isAbortRequested,
} from "../src/cli.js";
import type { BridgeEvent } from "../src/events/types.js";
import type { CliOptions } from "../src/types.js";
import { killChildTree, runSupervisedStdioSession } from "../src/cliSupervisor.js";

// Issue #135 Phase 2 — CLI supervisor consolidation.
// Locks in sync/async (runCli/runCliAsync) behavioural parity and the
// registry/cancellation race guarantees the shared internal supervisor must
// preserve exactly, per docs/implementation-plans/issue-135-code-cleanup.md
// section "PR 2 — unified CLI process supervision".

const cliTestCwd = mkdtempSync(join(tmpdir(), "agent-bridge-supervisor-matrix-"));

describe("supervisor timeout defaults", () => {
  it("disables hard and idle timeouts when callers omit options", () => {
    expect(resolveSupervisorTimeouts({})).toEqual({ timeoutMs: 0, idleTimeoutMs: null });
  });
});

describe("shared child termination", () => {
  it("coalesces concurrent callers and honors the shorter escalation deadline", async () => {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"], {
      detached: true, stdio: ["ignore", "pipe", "ignore"],
    });
    await once(child.stdout!, "data");
    try {
      const first = killChildTree(child, 10_000);
      const second = killChildTree(child, 50);
      expect(second).toBe(first);
      await Promise.race([
        first,
        new Promise((_, reject) => setTimeout(() => reject(new Error("shared termination did not escalate")), 2_000)),
      ]);
      expect(child.signalCode).toBe("SIGKILL");
    } finally {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }, 5_000);
});

describe("durable execution liveness", () => {
  it("detects a marked CLI process without relying on this process registry", async () => {
    const runId = `orphan-process-${Date.now()}-${Math.random()}`;
    const execution = runCli(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], cliTestCwd, {
      chatId: "liveness-test",
      eventContext: { runId, bot: "codex", chatId: "chat-1" },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(getExecutionProcessState(runId)).toBe("live");
    } finally {
      await abortCliProcessAndWait("liveness-test");
      await execution.catch(() => undefined);
      expect(getExecutionProcessState(runId)).toBe("absent");
    }
  });
});

function initRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "agent-bridge-supervisor-matrix-repo-"));
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", root, "config", "user.name", "Agent Bridge Test"]);
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["-C", root, "add", "README.md"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "fixture"]);
  return root;
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const roots: string[] = [];
const previousLockMode = process.env.BRIDGE_WORKSPACE_LOCK_MODE;

beforeEach(() => {
  // Enable workspace locking by default for tests in this file
  delete process.env.BRIDGE_WORKSPACE_LOCK_MODE;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (previousLockMode === undefined) delete process.env.BRIDGE_WORKSPACE_LOCK_MODE;
  else process.env.BRIDGE_WORKSPACE_LOCK_MODE = previousLockMode;
  await shutdownCliProcessesAndWait();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("1. env-scrub parity", () => {
  it("runCli and runCliAsync apply identical Telegram-secret scrubbing", async () => {
    const envDump = "console.log(JSON.stringify(process.env))";
    const fakeEnv = {
      ...process.env,
      TELEGRAM_BOT_TOKEN: "leaked-telegram-secret",
      TELEGRAM_ALLOWED_USER_IDS: "123,456",
    };
    const previous = { ...process.env };
    Object.assign(process.env, fakeEnv);
    try {
      const [syncRaw, asyncRaw] = await Promise.all([
        runCli(process.execPath, ["-e", envDump], cliTestCwd, {}),
        runCliAsync(process.execPath, ["-e", envDump], cliTestCwd, {}),
      ]);
      const syncEnv = JSON.parse(syncRaw);
      const asyncEnv = JSON.parse((asyncRaw as { text: string }).text);

      for (const env of [syncEnv, asyncEnv]) {
        expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
        expect(env.TELEGRAM_ALLOWED_USER_IDS).toBeUndefined();
      }
      expect(Object.keys(syncEnv).sort()).toEqual(Object.keys(asyncEnv).sort());
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in previous)) delete process.env[key];
      }
      Object.assign(process.env, previous);
    }
  });
});

describe("provider output observation", () => {
  it("forwards provider output chunks to the caller without interpreting them", async () => {
    const chunks: string[] = [];
    await runCliAsync(process.execPath, ["-e", "process.stdout.write('provider-chunk')"], cliTestCwd, {
      onProviderOutputChunk: (chunk) => chunks.push(chunk),
    } as CliOptions);
    expect(chunks.join(""), "provider output callback should receive the complete stdout stream").toContain("provider-chunk");
  });
});

describe("2. Codex disabled-tool flag parity", () => {
  it("runCli and runCliAsync normalize --disable flags identically for a codex-named command", async () => {
    const echoArgv = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
    const codexScript = join(cliTestCwd, "codex");
    writeFileSync(codexScript, `#!/usr/bin/env node\n${echoArgv}\n`, { mode: 0o755 });

    const rawArgs = ["chat prompt", "--disable", "shell_tool", "--disable", "browser_use", "--json"];
    const [syncOut, asyncOut] = await Promise.all([
      runCli(codexScript, rawArgs, cliTestCwd),
      runCliAsync(codexScript, rawArgs, cliTestCwd),
    ]);
    const syncArgv = JSON.parse(syncOut);
    const asyncArgv = JSON.parse((asyncOut as { text: string }).text);

    expect(syncArgv).toEqual(asyncArgv);
    expect(syncArgv).toEqual(
      expect.arrayContaining(["--disable", "shell_tool", "--disable", "browser_use"]),
    );
  });
});

describe("3. idle-timeout parity", () => {
  it("runCli and runCliAsync both kill the full process group (including grandchildren) on idle timeout", async () => {
    async function assertGrandchildKilled(runner: typeof runCli | typeof runCliAsync, label: string) {
      const pidFile = join(cliTestCwd, `grandchild-${label}.pid`);
      const p = runner(
        "bash",
        ["-c", `sleep 30 & echo $! > ${pidFile}; wait`],
        cliTestCwd,
        { idleTimeoutMs: 300, timeoutMs: 10_000, killGraceMs: 150 },
      );
      await expect(p).rejects.toThrow(/idle timeout/i);
      await new Promise((r) => setTimeout(r, 400));
      const grandchildPid = parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      expect(Number.isFinite(grandchildPid)).toBe(true);
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
      }
      if (alive) {
        try { process.kill(grandchildPid, "SIGKILL"); } catch { /* cleanup */ }
      }
      expect(alive, `${label} grandchild should be dead after idle timeout`).toBe(false);
    }

    await assertGrandchildKilled(runCli, "sync");
    await assertGrandchildKilled(runCliAsync, "async");
  }, 15_000);
});


describe("5. cancellation classification — no success event on abort", () => {
  it("runCli and runCliAsync emit run.cancelled, never run.completed, on user abort", async () => {
    async function assertCancelledNotCompleted(runner: typeof runCli | typeof runCliAsync, chatId: string) {
      const events: BridgeEvent[] = [];
      const started = join(cliTestCwd, `cancel-started-${chatId}`);
      const p = runner(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(started)}, "1"); setTimeout(() => {}, 10000)`], cliTestCwd, {
        chatId,
        eventContext: { runId: chatId, bot: "codex", chatId },
        onEvent: (e) => events.push(e),
      });
      await waitForFile(started);
      await expect(abortCliProcessAndWait(chatId)).resolves.toBe(true);
      await p;

      const types = events.map((e) => e.type);
      expect(types).toContain("run.cancelled");
      expect(types).not.toContain("run.completed");
    }

    await assertCancelledNotCompleted(runCli, "cancel-classify-sync");
    await assertCancelledNotCompleted(runCliAsync, "cancel-classify-async");
  }, 10_000);
});

describe("6. single-shot close/error settlement under races", () => {
  it.each(["stop", "timeout", "shutdown"] as const)("keeps ACP %s pending after signal errors until the child closes", async (mode) => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    let pid = 0;
    let finished = false;
    let stopped = false;
    const execution = runSupervisedStdioSession(process.execPath, ["-e", "setInterval(()=>{},1000)"], cliTestCwd, {
      chatId: "stdio-signal-error", killGraceMs: 50, timeoutMs: mode === "timeout" ? 500 : 0,
      eventContext: { runId: "stdio-signal-error-run", bot: "codex", chatId: "stdio-signal-error" },
      onEvent: (event) => { if (event.type === "run.started") pid = event.process?.pid ?? 0; },
    }, async ({ signal }) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })).catch(() => undefined).finally(() => { finished = true; });
    await vi.waitFor(() => expect(pid).toBeGreaterThan(0));
    const realKill = process.kill.bind(process);
    const originalChildKill = ChildProcess.prototype.kill;
    const groupKill = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
      if (target === -pid) throw Object.assign(new Error("signal denied"), { code: "EPERM" });
      return realKill(target, signal);
    }) as typeof process.kill);
    const childKill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
      if (this.pid === pid) { this.emit("error", Object.assign(new Error("signal denied"), { code: "EPERM" })); return false; }
      return originalChildKill.call(this, signal);
    });
    let stop: Promise<unknown> | undefined;
    try {
      stop = (mode === "stop" ? abortCliProcessAndWait("stdio-signal-error")
        : mode === "shutdown" ? shutdownCliProcessesAndWait() : execution).then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 1700));
      expect(finished).toBe(false);
      expect(stopped).toBe(false);
      expect(isChildRunning("stdio-signal-error")).toBe(true);
      groupKill.mockRestore(); childKill.mockRestore();
      await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 2000 });
      await execution;
    } finally {
      groupKill.mockRestore(); childKill.mockRestore();
      try { realKill(-pid, "SIGKILL"); } catch { /* already exited */ }
      await Promise.all([execution, stop]);
    }
  });
  it.each(["stop", "timeout", "shutdown"] as const)("retries native %s after signalling becomes available", async (mode) => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    let pid = 0;
    let finished = false;
    let operationDone = false;
    const chatId = `signal-retry-${mode}`;
    const execution = runCliAsync(process.execPath, ["-e", "setInterval(()=>{},1000)"], cliTestCwd, {
      chatId, killGraceMs: 50, timeoutMs: mode === "timeout" ? 500 : 0,
      eventContext: { runId: `${chatId}-run`, bot: "codex", chatId },
      onEvent: (event) => { if (event.type === "run.started") pid = event.process?.pid ?? 0; },
    }).catch(() => undefined).finally(() => { finished = true; });
    await vi.waitFor(() => expect(pid).toBeGreaterThan(0));
    const realKill = process.kill.bind(process);
    const originalChildKill = ChildProcess.prototype.kill;
    const groupKill = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
      if (target === -pid) throw Object.assign(new Error("signal denied"), { code: "EPERM" });
      return realKill(target, signal);
    }) as typeof process.kill);
    const childKill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
      if (this.pid === pid) { this.emit("error", Object.assign(new Error("signal denied"), { code: "EPERM" })); return false; }
      return originalChildKill.call(this, signal);
    });
    let operation: Promise<unknown> | undefined;
    try {
      operation = (mode === "stop" ? abortCliProcessAndWait(chatId)
        : mode === "shutdown" ? shutdownCliProcessesAndWait() : execution).then(() => { operationDone = true; });
      await new Promise((resolve) => setTimeout(resolve, 1700));
      expect(finished).toBe(false);
      expect(operationDone).toBe(false);
      expect(isChildRunning(chatId)).toBe(true);
      groupKill.mockRestore(); childKill.mockRestore();
      await vi.waitFor(() => expect(operationDone).toBe(true), { timeout: 2500 });
      await execution;
    } finally {
      groupKill.mockRestore(); childKill.mockRestore();
      try { realKill(-pid, "SIGKILL"); } catch { /* fixture already exited */ }
      await Promise.all([execution, operation]);
    }
  }, 7000);
  it("terminates a group whose leader exits while a tool holds its pipes", async () => {
    const pidFile = join(cliTestCwd, "exit-leader-held-pipe.pid");
    const parent = `const p=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit']});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(p.pid));process.exit(0)`;
    let settled = false;
    const execution = runCliAsync(process.execPath, ["-e", parent], cliTestCwd, { timeoutMs: 500, killGraceMs: 50,
      chatId: "exit-leader-pipe", eventContext: { runId: "exit-leader-pipe-run", bot: "codex", chatId: "exit-leader-pipe" },
    }).catch(() => undefined).finally(() => { settled = true; });
    await waitForFile(pidFile);
    const toolPid = Number(readFileSync(pidFile, "utf8"));
    try { await vi.waitFor(() => expect(settled).toBe(true), { timeout: 2500 }); }
    finally { try { process.kill(toolPid, "SIGKILL"); } catch { /* gone */ } await execution; }
  }, 5000);
  it("preserves an inherited Run identity on a standalone supervisor call", async () => {
    vi.stubEnv("AGENT_BRIDGE_RUN_ID", "parent-run-identity");
    const limits = readFileSync("/proc/self/limits", "utf8").match(/^Max file locks\s+(\S+)\s+(\S+)/m)?.slice(1);
    const script = `const fs=require('node:fs');process.stdout.write(JSON.stringify({id:process.env.AGENT_BRIDGE_RUN_ID,limits:fs.readFileSync('/proc/self/limits','utf8').match(/^Max file locks\\s+(\\S+)\\s+(\\S+)/m).slice(1)}))`;
    const result = await runCliAsync(process.execPath, ["-e", script], cliTestCwd, {});
    expect(JSON.parse(result.text)).toEqual({ id: "parent-run-identity", limits });
  });
  it("preserves an inherited ownership limit when the environment marker is absent", () => {
    const script = "process.stdout.write(require('node:fs').readFileSync('/proc/self/limits','utf8').split(String.fromCharCode(10)).find(x=>x.startsWith('Max file locks')).trim().split(/ +/)[3])";
    const nested = `import {runCliAsync} from './src/cli.ts';const r=await runCliAsync(process.execPath,['-e',${JSON.stringify(script)}],process.cwd(),{});process.stdout.write('RESULT:'+r.text)`;
    const output = execFileSync("/usr/bin/prlimit", ["--locks=123:", "--", process.execPath, "--import", "tsx", "--input-type=module", "-e", nested], {
      cwd: process.cwd(), env: { ...process.env, AGENT_BRIDGE_RUN_ID: "", AGENT_BRIDGE_ACQUISITION_ID: "" }, encoding: "utf8",
    });
    expect(output).toContain("RESULT:123");
  }, 10_000);
  it("times out a supervisor call without a Run when a tool holds its pipes", async () => {
    vi.stubEnv("AGENT_BRIDGE_RUN_ID", "");
    vi.stubEnv("AGENT_BRIDGE_ACQUISITION_ID", "");
    const pidFile = join(cliTestCwd, "unowned-exit-leader-held-pipe.pid");
    const parent = `const p=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit']});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(p.pid));process.exit(0)`;
    let settled = false;
    const execution = runCliAsync(process.execPath, ["-e", parent], cliTestCwd, { timeoutMs: 500, killGraceMs: 50 })
      .catch(() => undefined).finally(() => { settled = true; });
    await waitForFile(pidFile);
    const toolPid = Number(readFileSync(pidFile, "utf8"));
    try { await vi.waitFor(() => expect(settled).toBe(true), { timeout: 2500 }); }
    finally { try { process.kill(toolPid, "SIGKILL"); } catch { /* gone */ } await execution; }
  }, 5000);
  it("recovers when an exited leader's tool holds its pipes through a denied kill", async () => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    const pidFile = join(cliTestCwd, "exit-leader-denied-pipe.pid");
    const parent = `const p=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit']});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(p.pid));process.exit(0)`;
    let leader = 0; let settled = false;
    const execution = runCliAsync(process.execPath, ["-e", parent], cliTestCwd, { timeoutMs: 500, killGraceMs: 50,
      chatId: "exit-leader-denied", eventContext: { runId: "exit-leader-denied-run", bot: "codex", chatId: "exit-leader-denied" },
      onEvent: (event) => { if (event.type === "run.started") leader = event.process?.pid ?? 0; },
    }).catch(() => undefined).finally(() => { settled = true; });
    await waitForFile(pidFile);
    const toolPid = Number(readFileSync(pidFile, "utf8")); const realKill = process.kill.bind(process);
    let denied = true;
    const kill = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
      if (denied && signal !== 0 && (target === -leader || target === toolPid)) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return realKill(target, signal);
    }) as typeof process.kill);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1800));
      expect(settled).toBe(false);
      denied = false;
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 4000 });
    } finally { denied = false; kill.mockRestore(); try { realKill(toolPid, "SIGKILL"); } catch { /* gone */ } await execution; }
  }, 8000);
  it("keeps shutdown open for a child admitted after shutdown begins", async () => {
    const chatId = "shutdown-late-child";
    const token = beginExecutionLifecycle(chatId, null);
    let finished = false;
    const shutdown = shutdownCliProcessesAndWait().then(() => { finished = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const wasPending = !finished;
    const execution = runCliAsync(process.execPath, ["-e", "setInterval(()=>{},1000)"], cliTestCwd, {
      chatId, eventContext: { runId: "shutdown-late-child-run", bot: "codex", chatId }, killGraceMs: 50,
    }).catch(() => undefined).finally(() => completeExecutionLifecycle(chatId, token));
    try {
      expect(wasPending).toBe(true);
      await Promise.all([execution, shutdown]);
    } finally {
      await abortCliProcessAndWait(chatId);
      await execution;
      completeExecutionLifecycle(chatId, token);
      await shutdown;
    }
  }, 10_000);
  it("keeps the known child registered after a non-waiting shutdown request", async () => {
    let pid = 0;
    const execution = runCliAsync(process.execPath, ["-e", "setInterval(()=>{},1000)"], cliTestCwd, {
      chatId: "shutdown-nowait", eventContext: { runId: "shutdown-nowait-run", bot: "codex", chatId: "shutdown-nowait" },
      onEvent: (event) => { if (event.type === "run.started") pid = event.process?.pid ?? 0; },
    }).catch(() => undefined);
    await vi.waitFor(() => expect(pid).toBeGreaterThan(0));
    const realKill = process.kill.bind(process); const childKill = ChildProcess.prototype.kill;
    const group = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
      if (target === -pid) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return realKill(target, signal);
    }) as typeof process.kill);
    const child = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
      if (this.pid === pid) { this.emit("error", Object.assign(new Error("denied"), { code: "EPERM" })); return false; }
      return childKill.call(this, signal);
    });
    try {
      expect(shutdownCliProcesses()).toBe(1);
      expect(isChildRunning("shutdown-nowait")).toBe(true);
      group.mockRestore(); child.mockRestore();
      await vi.waitFor(() => expect(isChildRunning("shutdown-nowait")).toBe(false), { timeout: 7000 });
      await execution;
      await vi.waitFor(() => expect(isAbortRequested("shutdown-nowait")).toBe(false), { timeout: 3000 });
    } finally {
      group.mockRestore(); child.mockRestore();
      try { realKill(-pid, "SIGKILL"); } catch { /* gone */ }
      await execution;
    }
  }, 10_000);
  it("keeps shutdown pending while an attributed detached tool survives", async () => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    const pidFile = join(cliTestCwd, "shutdown-detached.pid");
    const tool = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`;
    const parent = `require('node:child_process').spawn(${JSON.stringify(process.execPath)},['-e',${JSON.stringify(tool)}],{detached:true,stdio:'ignore'}).unref();setInterval(()=>{},1000)`;
    const execution = runCliAsync(process.execPath, ["-e", parent], cliTestCwd, {
      chatId: "shutdown-detached", eventContext: { runId: "shutdown-detached-run", bot: "codex", chatId: "shutdown-detached" },
    }).catch(() => undefined);
    await waitForFile(pidFile);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const realKill = process.kill.bind(process);
    let denied = true; let finished = false;
    const kill = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
      if (denied && target === pid && signal !== 0) return true;
      return realKill(target, signal);
    }) as typeof process.kill);
    const shutdown = shutdownCliProcessesAndWait().then(() => { finished = true; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1800));
      expect(finished).toBe(false);
      denied = false;
      await vi.waitFor(() => expect(finished).toBe(true), { timeout: 5000 });
      await execution;
    } finally {
      denied = false; kill.mockRestore();
      try { realKill(pid, "SIGKILL"); } catch { /* gone */ }
      await Promise.all([shutdown, execution]);
    }
  }, 10_000);
  it("retains a live child after a signalling error until its close", async () => {
    let pid = 0;
    let finished = false;
    const execution = runCliAsync(process.execPath, ["-e", "setInterval(()=>{},1000)"], cliTestCwd, {
      chatId: "signal-error", killGraceMs: 50,
      eventContext: { runId: "signal-error-run", bot: "codex", chatId: "signal-error" },
      onEvent: (event) => { if (event.type === "run.started") pid = event.process?.pid ?? 0; },
    }).catch(() => undefined).finally(() => { finished = true; });
    await vi.waitFor(() => expect(pid).toBeGreaterThan(0));
    const realKill = process.kill.bind(process);
    const originalChildKill = ChildProcess.prototype.kill;
    const groupKill = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
      if (target === -pid) throw Object.assign(new Error("signal denied"), { code: "EPERM" });
      return realKill(target, signal);
    }) as typeof process.kill);
    const childKill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
      if (this.pid === pid) { this.emit("error", Object.assign(new Error("signal denied"), { code: "EPERM" })); return false; }
      return originalChildKill.call(this, signal);
    });
    try {
      abortCliProcess("signal-error");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(finished).toBe(false);
      expect(isChildRunning("signal-error")).toBe(true);
    } finally {
      groupKill.mockRestore(); childKill.mockRestore();
      try { realKill(-pid, "SIGKILL"); } catch { /* already exited */ }
      await execution;
    }
  });
  it("emits exactly one terminal lifecycle event when the hard timeout fires and the killed child closes shortly after, with no unhandled errors", async () => {
    // Promise.allSettled always reports "fulfilled" or "rejected" no matter
    // what happens internally — it cannot prove single settlement, and a
    // degenerate timeoutMs (e.g. 1ms) makes the "race" scheduler-dependent
    // rather than controlled. Instead: the child writes a ready marker, runs
    // with a generous timeoutMs, traps SIGTERM, and deliberately waits a
    // short but fixed delay before exiting once signalled. This makes the
    // sequence deterministic — hard-timeout fires first (pendingError set,
    // kill sent), the child's close arrives predictably ~30ms later — while
    // still exercising the exact pendingError-then-close ordering that a
    // double-settlement or double-emit bug would violate.
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandledRejection);

    const script = (ready: string) => [
      `require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready');`,
      "process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 30); });",
      "setTimeout(() => {}, 10000);",
    ].join("\n");

    try {
      for (const runner of [runCli, runCliAsync] as const) {
        const label = runner === runCli ? "sync" : "async";
        for (let i = 0; i < 5; i++) {
          const ready = join(cliTestCwd, `race-ready-${label}-${i}`);
          const events: BridgeEvent[] = [];
          const chatId = `race-${label}-${i}`;
          const p = runner(process.execPath, ["-e", script(ready)], cliTestCwd, {
            timeoutMs: 200,
            killGraceMs: 1_000,
            chatId,
            eventContext: { runId: chatId, bot: "codex", chatId },
            onEvent: (e) => events.push(e),
          });
          await waitForFile(ready);
          await p.catch(() => "rejected");

          const terminal = events.filter((e) =>
            e.type === "run.completed" || e.type === "run.failed" || e.type === "run.cancelled",
          );
          expect(terminal, `${chatId} should emit exactly one terminal event, got: ${terminal.map((e) => e.type).join(",")}`).toHaveLength(1);
          expect(terminal[0].type).toBe("run.failed");
        }
      }
      // Give any stray timers/callbacks a tick to surface before asserting.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  }, 20_000);
});

describe("7. stale-child deregistration protection", () => {
  it("a late close from a displaced child does not clear a newer child's registration", async () => {
    const chatId = "stale-deregister-parity";
    const resistTerm = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], '1'); setTimeout(() => {}, 10000)";
    const firstStarted = join(cliTestCwd, "stale-first-started");
    const first = runCliAsync(process.execPath, ["-e", resistTerm, firstStarted], cliTestCwd, {
      chatId,
      timeoutMs: 150,
      killGraceMs: 400,
    });
    await waitForFile(firstStarted);

    // Time out the first child; it resists SIGTERM so its close event is delayed
    // behind killGraceMs. Before that close fires, register a second child under
    // the same chatId — the delayed close from the first must not deregister it.
    const firstOutcome = first.catch(() => "rejected" as const);

    const secondStarted = join(cliTestCwd, "stale-second-started");
    const second = runCli(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(secondStarted)}, '1'); setTimeout(() => {}, 10000)`], cliTestCwd, {
      chatId,
      killGraceMs: 25,
    });
    await waitForFile(secondStarted);

    await firstOutcome;
    // If the first child's late close wrongly cleared the registry entry for
    // chatId, abortCliProcess would find nothing to kill for the still-running
    // second child.
    expect(abortCliProcess(chatId)).toBe(true);
    await second.catch(() => "rejected");
  }, 10_000);
});

describe("8. shutdown waits for all children; no leaks", () => {
  it("shutdownCliProcessesAndWait terminates every tracked child across both runners and clears the registry", async () => {
    const started = [0, 1, 2, 3].map((i) => join(cliTestCwd, `shutdown-started-${i}`));
    const script = (marker: string) => `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); setTimeout(() => {}, 10000)`;

    const runs = [
      runCli(process.execPath, ["-e", script(started[0])], cliTestCwd, { chatId: "shutdown-sync-0", killGraceMs: 25 }),
      runCliAsync(process.execPath, ["-e", script(started[1])], cliTestCwd, { chatId: "shutdown-async-0", killGraceMs: 25 }),
      runCli(process.execPath, ["-e", script(started[2])], cliTestCwd, { chatId: "shutdown-sync-1", killGraceMs: 25 }),
      runCliAsync(process.execPath, ["-e", script(started[3])], cliTestCwd, { chatId: "shutdown-async-1", killGraceMs: 25 }),
    ];
    await Promise.all(started.map((m) => waitForFile(m)));

    const settlements = Promise.allSettled(runs);
    const count = await shutdownCliProcessesAndWait();
    expect(count).toBeGreaterThanOrEqual(4);
    await settlements;

    // shutdownCliProcessesAndWait must not return until every OS child is
    // actually dead — verify no leaked child_process handles remain by
    // confirming a fresh run for one of the same chatIds is not blocked.
    const followUp = await runCli(process.execPath, ["-e", "process.stdout.write('clean')"], cliTestCwd, {
      chatId: "shutdown-sync-0",
    });
    expect(followUp.trim()).toBe("clean");
  }, 10_000);
});

describe("9. Issue #133 lock holder/waiter stays in the same cancellation tree", () => {
  it("a runCli waiter blocked on the worktree lock is cancellable through the same abort path as runCliAsync", async () => {
    const root = initRepository();
    roots.push(root);
    const holderStarted = join(root, ".holder-started");
    const waiterStarted = join(root, ".waiter-started");
    const waitScript = "require('node:fs').writeFileSync(process.argv[1], 'started'); setTimeout(() => {}, 10000)";

    const holder = runCliAsync(process.execPath, ["-e", waitScript, holderStarted], root, {
      chatId: "lock-tree-holder",
      killGraceMs: 25,
    });
    await waitForFile(holderStarted);

    // The waiter is a runCli (sync) invocation this time, proving both entry
    // points share the identical registry + flock-wrapped cancellation path
    // that the existing runCliAsync-only waiter tests already cover.
    const waiter = runCli(process.execPath, ["-e", waitScript, waiterStarted], root, {
      chatId: "lock-tree-waiter",
      killGraceMs: 25,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    await expect(abortCliProcessAndWait("lock-tree-waiter")).resolves.toBe(true);
    await expect(waiter).resolves.toBe("");
    expect(existsSync(waiterStarted)).toBe(false);

    await abortCliProcessAndWait("lock-tree-holder");
    await holder;
  }, 8_000);
});

describe("10. error-message truncation parity", () => {
  it("runCli truncates stdout in exit-code error messages the same way runCliAsync does", async () => {
    const bigOutput = "x".repeat(5_000);
    await expect(
      runCli(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(bigOutput)}); process.exit(1)`], cliTestCwd),
    ).rejects.toThrow(new RegExp(`CLI exited with code 1: x{2000}$`));
  });
});

describe("11. adapter-specific onProgress behaviour", () => {
  it("runCli never invokes onProgress even if a caller sets it on options", async () => {
    const onProgress = vi.fn();
    const options: CliOptions = { onProgress };
    await runCli(process.execPath, ["-e", "process.stdout.write('a'); process.stdout.write('b')"], cliTestCwd, options);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("runCliAsync invokes onProgress for each stdout chunk", async () => {
    const onProgress = vi.fn();
    await runCliAsync(process.execPath, ["-e", "process.stdout.write('a'); process.stdout.write('b')"], cliTestCwd, {
      onProgress,
    });
    expect(onProgress).toHaveBeenCalled();
  });
});

describe("12. abort and shutdown wait for the full process tree, not just the leader", () => {
  // The leader spawns a non-detached descendant (inherits the leader's
  // process group) that traps and ignores SIGTERM, then the leader itself
  // exits immediately on SIGTERM (no trap). This makes "leader closed" and
  // "descendant dead" observably different instants: if the *AndWait APIs
  // only waited for the leader, the descendant would still be alive at the
  // moment the awaited promise resolves — checked with no buffer sleep.
  function leaderScript(descendantPidFile: string, readyFile: string): string {
    return [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      `const d = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setTimeout(()=>{},10000)"], { stdio: 'ignore' });`,
      `fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(d.pid));`,
      `fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
      "setTimeout(() => {}, 10000);",
    ].join("\n");
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it("abortCliProcessAndWait does not resolve until the TERM-resistant descendant is confirmed dead", async () => {
    const descendantPidFile = join(cliTestCwd, "abort-descendant.pid");
    const ready = join(cliTestCwd, "abort-leader-ready");
    const p = runCliAsync(process.execPath, ["-e", leaderScript(descendantPidFile, ready)], cliTestCwd, {
      chatId: "abort-tree",
      killGraceMs: 150,
    });
    await waitForFile(ready);
    await waitForFile(descendantPidFile);
    const descendantPid = parseInt(readFileSync(descendantPidFile, "utf8").trim(), 10);

    await expect(abortCliProcessAndWait("abort-tree")).resolves.toBe(true);
    // No buffer sleep here — the assertion runs the instant the await above
    // returns control, so it only passes if abortCliProcessAndWait itself
    // waited for the descendant, not merely the leader's own close.
    const alive = isAlive(descendantPid);
    if (alive) { try { process.kill(descendantPid, "SIGKILL"); } catch { /* cleanup */ } }
    expect(alive, "descendant should already be confirmed dead when abortCliProcessAndWait resolves").toBe(false);
    await p.catch(() => "rejected");
  }, 8_000);

  // Agy's shell tool runs in its own session, so the provider's process group
  // never contains it. Stop must still end every process that carries the Run's
  // ownership marker, and nothing else.
  function detachedToolScript(toolPidFile: string, readyFile: string): string {
    return [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "process.on('SIGTERM', () => {});",
      "const t = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { detached: true, stdio: 'ignore' });",
      "t.unref();",
      `fs.writeFileSync(${JSON.stringify(toolPidFile)}, String(t.pid));`,
      `fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
      "setTimeout(() => {}, 10000);",
    ].join("\n");
  }

  it("Stop also ends a Run-owned tool that left the provider's process group, and spares unrelated processes", async () => {
    const toolPidFile = join(cliTestCwd, "detached-tool.pid");
    const ready = join(cliTestCwd, "detached-leader-ready");
    const runId = `detached-tool-${Date.now()}-${Math.random()}`;
    const bystander = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { detached: true, stdio: "ignore" });
    bystander.unref();
    const p = runCliAsync(process.execPath, ["-e", detachedToolScript(toolPidFile, ready)], cliTestCwd, {
      chatId: "detached-tool",
      killGraceMs: 150,
      eventContext: { runId, bot: "codex", chatId: "chat-1" },
    });
    await waitForFile(ready);
    await waitForFile(toolPidFile);
    const toolPid = parseInt(readFileSync(toolPidFile, "utf8").trim(), 10);
    expect(isAlive(toolPid)).toBe(true);

    await expect(abortCliProcessAndWait("detached-tool")).resolves.toBe(true);
    // An unreaped tool is a zombie: dead, but still signalable by pid.
    const toolAlive = isAlive(toolPid) && (() => {
      try { return !readFileSync(`/proc/${toolPid}/stat`, "utf8").split(") ")[1]?.startsWith("Z"); } catch { return false; }
    })();
    const bystanderAlive = isAlive(bystander.pid!);
    for (const pid of [toolPid, bystander.pid!]) { try { process.kill(pid, "SIGKILL"); } catch { /* cleanup */ } }
    expect(toolAlive, "Run-owned detached tool should be dead when Stop resolves").toBe(false);
    expect(bystanderAlive, "a process without the Run marker must not be touched").toBe(true);
    expect(getExecutionProcessState(runId)).toBe("absent");
    await p.catch(() => "rejected");
  }, 8_000);

  it("shutdownCliProcessesAndWait does not resolve until the TERM-resistant descendant is confirmed dead", async () => {
    const descendantPidFile = join(cliTestCwd, "shutdown-descendant.pid");
    const ready = join(cliTestCwd, "shutdown-leader-ready");
    const p = runCli(process.execPath, ["-e", leaderScript(descendantPidFile, ready)], cliTestCwd, {
      chatId: "shutdown-tree",
      killGraceMs: 150,
    });
    await waitForFile(ready);
    await waitForFile(descendantPidFile);
    const descendantPid = parseInt(readFileSync(descendantPidFile, "utf8").trim(), 10);

    await shutdownCliProcessesAndWait();
    const alive = isAlive(descendantPid);
    if (alive) { try { process.kill(descendantPid, "SIGKILL"); } catch { /* cleanup */ } }
    expect(alive, "descendant should already be confirmed dead when shutdownCliProcessesAndWait resolves").toBe(false);
    await p.catch(() => "rejected");
  }, 8_000);
});


describe("13. ownership of processes that hide their environment", () => {
  const hide = "import ctypes,time;ctypes.CDLL(None).prctl(4,0,0,0,0);print('hidden',flush=True);time.sleep(20)";
  const unreadable = (pid: number) => { try { readFileSync(`/proc/${pid}/environ`); return false; } catch { return true; } };
  const running = (pid: number) => { try { return !readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].startsWith("Z"); } catch { return false; } };

  it("recognises a detached child with a clean readable environment by both inherited identities", async () => {
    const runId = `clean-${Date.now()}-${Math.random()}`; const acquisitionId = `acquisition-${runId}`;
    const pidFile = join(cliTestCwd, `clean-${Math.random()}.pid`);
    const otherPidFile = `${pidFile}.other`;
    const bystander = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore", env: {} });
    bystander.unref();
    let pid = 0;
    let otherPid = 0;
    try {
      const otherId = `${runId}-other`; const otherAcquisition = `${acquisitionId}-other`;
      await runCliAsync(process.execPath, ["-e",
        `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',env:{}});`
        + `require('node:fs').writeFileSync(${JSON.stringify(otherPidFile)},String(c.pid));c.unref();`],
      cliTestCwd, { chatId: "clean-other", eventContext: { runId: otherId, bot: "codex", chatId: "2", chatKey: "2", acquisitionId: otherAcquisition } });
      otherPid = Number(readFileSync(otherPidFile, "utf8"));
      await runCliAsync(process.execPath, ["-e",
        `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',env:{}});`
        + `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();`],
      cliTestCwd, { chatId: "clean-owner", eventContext: { runId, bot: "codex", chatId: "1", chatKey: "1", acquisitionId } });
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(readFileSync(`/proc/${pid}/environ`, "utf8")).toBe("");
      expect(running(pid)).toBe(true);
      expect(getRunOwnedProcessState(runId)).toBe("live");
      expect(areAcquisitionProcessesAbsent(acquisitionId)).toBe(false);
      await containRunProcesses(runId);
      expect(running(pid)).toBe(false);
      expect(areAcquisitionProcessesAbsent(acquisitionId)).toBe(true);
      expect(running(bystander.pid!)).toBe(true);
      expect(running(otherPid)).toBe(true);
      expect(getRunOwnedProcessState(otherId)).toBe("live");
      expect(areAcquisitionProcessesAbsent(otherAcquisition)).toBe(false);
      await containRunProcesses(otherId);
    } finally {
      bystander.kill("SIGKILL");
      for (const id of [pid, otherPid]) if (id && running(id)) { try { process.kill(id, "SIGKILL"); } catch {} }
    }
  }, 15_000);

  it("contains a clean-environment tool before another attempt of the same Run starts", async () => {
    const runId = `retry-clean-${Date.now()}-${Math.random()}`;
    const pidFile = join(cliTestCwd, `${runId}.pid`); const nextFile = `${pidFile}.next`;
    const context = { runId, bot: "codex" as const, chatId: "1", chatKey: "1", acquisitionId: `lane-${runId}` };
    let pid = 0; let release = false; let second: Promise<unknown> | undefined;
    const kill = process.kill.bind(process);
    const signal = vi.spyOn(process, "kill").mockImplementation(((target: number, value?: any) =>
      !release && target === pid && value !== 0 ? true : kill(target, value)) as any);
    try {
      await runCliAsync(process.execPath, ["-e",
        `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',env:{}});`
        + `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();`],
      cliTestCwd, { chatId: "clean-retry", eventContext: context });
      pid = Number(readFileSync(pidFile, "utf8"));
      second = runCliAsync(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(nextFile)},'started')`],
        cliTestCwd, { chatId: "clean-retry", eventContext: context });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(running(pid)).toBe(true);
      expect(existsSync(nextFile)).toBe(false);
      release = true;
      await second;
      expect(running(pid)).toBe(false);
      expect(existsSync(nextFile)).toBe(true);
    } finally {
      release = true;
      await second?.catch(() => undefined);
      signal.mockRestore();
      if (pid && running(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
    }
  }, 15_000);

  it("contains the Run's own one, and neither touches nor waits for unrelated ones", async () => {
    const runId = `hidden-${Date.now()}-${Math.random()}`; const acquisitionId = `acquisition-${runId}`;
    const pidFile = join(cliTestCwd, `hidden-${Math.random()}.pid`);
    // Same user, unreadable, live for the whole test: one outside every Run, one of another live Run.
    const bystander = spawn("python3", ["-c", hide], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => bystander.stdout!.once("data", resolve));
    const other = runCliAsync("python3", ["-c", hide], cliTestCwd, { chatId: "hidden-other", eventContext: { runId: `${runId}-other`, bot: "codex", chatId: "2", chatKey: "2", acquisitionId: `${acquisitionId}-other` } });
    try {
      await runCliAsync(process.execPath, ["-e",
        `const c=require('node:child_process').spawn('python3',['-c',${JSON.stringify(hide)}],{detached:true,stdio:['ignore','pipe','ignore']});`
        + `c.stdout.once('data',()=>{require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.exit(0)})`],
      cliTestCwd, { chatId: "hidden-owner", eventContext: { runId, bot: "codex", chatId: "1", chatKey: "1", acquisitionId } });
      const tool = Number(readFileSync(pidFile, "utf8"));
      expect([unreadable(tool), unreadable(bystander.pid!), running(tool)]).toEqual([true, true, true]);
      expect(getRunOwnedProcessState(runId)).toBe("live");
      expect(areAcquisitionProcessesAbsent(acquisitionId)).toBe(false);
      await containRunProcesses(runId);
      expect(running(tool)).toBe(false);
      expect(getRunOwnedProcessState(runId)).toBe("absent");
      expect(areAcquisitionProcessesAbsent(acquisitionId)).toBe(true);
      expect(running(bystander.pid!)).toBe(true);
      expect(getRunOwnedProcessState(`${runId}-other`)).toBe("live");
    } finally {
      bystander.kill("SIGKILL");
      await abortCliProcessAndWait("hidden-other"); await other.catch(() => undefined);
    }
  }, 15_000);

  it("still reports a missing provider executable as a spawn failure", async () => {
    await expect(runCliAsync("agent-bridge-no-such-provider", [], cliTestCwd, { eventContext: { runId: "missing-binary", bot: "codex", chatId: "1", chatKey: "1" } }))
      .rejects.toMatchObject({ code: "ENOENT" });
  });
});
