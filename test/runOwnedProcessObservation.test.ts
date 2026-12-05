import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ statPid: 0, unstablePid: 0, badLimitPid: 0, foreignPid: 0, foreignReads: 0, reads: 0, vanished: false, remaining: 0, hideOnScan: 0, scanCount: 0, procScans: 0, tableUnavailable: false, omitOnce: 0, environmentPid: 0, environmentError: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (path: Parameters<typeof fs.readdirSync>[0], ...args: any[]) => {
      if (path === "/proc" && fault.tableUnavailable) throw Object.assign(new Error("process table unavailable"), { code: "EIO" });
      const result = (fs.readdirSync as any)(path, ...args);
      if (path === "/proc") fault.procScans += 1;
      if (path === "/proc" && fault.omitOnce) {
        const pid = fault.omitOnce; fault.omitOnce = 0;
        return [...result.filter((entry: string) => entry !== String(pid)), "2147483647"];
      }
      if (path === "/proc" && fault.hideOnScan && ++fault.scanCount === 2) fault.statPid = fault.hideOnScan;
      if (path === "/proc" && (fault.vanished || fault.remaining > 0)) {
        if (fault.remaining > 0) fault.remaining -= 1;
        return [...result, "2147483647"];
      }
      return result;
    },
    readFileSync: (path: Parameters<typeof fs.readFileSync>[0], ...args: any[]) => {
      if (fault.foreignPid && (path === `/proc/${fault.foreignPid}/environ` || path === `/proc/${fault.foreignPid}/limits`)) fault.foreignReads += 1;
      if ((fault.statPid && path === `/proc/${fault.statPid}/stat`) || (fault.vanished && path === "/proc/2147483647/environ")) {
        throw Object.assign(new Error("injected observation loss"), { code: "ENOENT" });
      }
      if (fault.environmentPid && path === `/proc/${fault.environmentPid}/environ`) {
        throw Object.assign(new Error("injected environment observation loss"), { code: fault.environmentError });
      }
      if (fault.badLimitPid && path === `/proc/${fault.badLimitPid}/limits`) return "Max file locks            corrupt              unlimited            locks\n";
      if (fault.foreignPid && path === `/proc/${fault.foreignPid}/status`) return "Uid:\t4294967294\t4294967294\t4294967294\t4294967294\n";
      if (fault.unstablePid && path === `/proc/${fault.unstablePid}/stat`) {
        const value = String((fs.readFileSync as any)(path, ...args));
        const end = value.lastIndexOf(")") + 2;
        const fields = value.slice(end).split(" ");
        fields[19] = String(Number(fields[19]) + (++fault.reads % 2));
        return value.slice(0, end) + fields.join(" ");
      }
      return (fs.readFileSync as any)(path, ...args);
    },
  };
});
import { getRunOwnedProcessState, areRunProcessesAbsent, areAcquisitionProcessesAbsent, withOwnerLimit, containRunProcesses } from "../src/runOwnedProcesses.js";
import { runSupervisedProcess, runSupervisedStdioSession, beginExecutionLifecycle, completeExecutionLifecycle } from "../src/cliSupervisor.js";
import { BridgeEngine } from "../src/engine.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { openDb } from "../src/db.js";
import { acquireRunExecutionCapacity } from "../src/executionCapacity.js";

describe("incomplete process observation", () => {
  it("reuses the positive containment observation for the first signal attempt", async () => {
    const runId = `single-containment-scan-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"],
    });
    const realKill = process.kill.bind(process);
    let scansAtFirstSignal: number | undefined;
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === child.pid && signal !== 0 && scansAtFirstSignal === undefined) scansAtFirstSignal = fault.procScans;
      return realKill(pid, signal);
    }) as typeof process.kill);
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.procScans = 0;
      await containRunProcesses(runId);
      expect(scansAtFirstSignal).toBe(1);
    } finally {
      kill.mockRestore();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  });

  it("rescans once when a disappearing process could have left an owned child", async () => {
    const runId = `fork-race-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.omitOnce = child.pid!;
      expect(getRunOwnedProcessState(runId)).toBe("live");
    } finally {
      fault.omitOnce = 0; child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  });

  it("allows execution and capacity release beside an unrelated hardened process", async () => {
    const hardened = spawn("python3", ["-c", "import ctypes,time;ctypes.CDLL(None).prctl(4,0,0,0,0);print('ready',flush=True);time.sleep(30)"], { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    const db = openDb(":memory:", { lockLeaseMs: 300 });
    try {
      await new Promise<void>((resolve) => hardened.stdout.once("data", () => resolve()));
      const runId = `unrelated-hardened-${process.pid}`;
      const lane = `lane-${runId}`;
      const token = beginExecutionLifecycle(lane, { surface: "test", chatKey: lane, serviceId: "test", runId, acquisitionId: lane });
      const lease = acquireRunExecutionCapacity({ maxConcurrentExecutions: 1, executionCapacityDb: db }, runId, lane, () => undefined);
      const result = await runSupervisedProcess(process.execPath, ["-e", "process.stdout.write('done')"], process.cwd(), { chatId: lane, eventContext: { runId, bot: "codex", chatId: lane, chatKey: lane } });
      expect(result.stdout).toBe("done");
      lease.release();
      await vi.waitFor(() => expect(db.executionCapacityCount()).toBe(0), { timeout: 5000 });
      expect(hardened.exitCode).toBeNull();
      expect(hardened.signalCode).toBeNull();
      completeExecutionLifecycle(lane, token);
    } finally {
      if (hardened.exitCode === null && hardened.signalCode === null) hardened.kill("SIGKILL");
      db.close();
    }
  }, 8000);

  it("allows a fresh /btw first launch during process-table outage", async () => {
    const db = openDb(":memory:");
    const engine = new BridgeEngine({ surfaceIdentity: "test:btw", kind: "codex", botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() }, db, { capabilities: TELEGRAM_SURFACE_CAPABILITIES } as any, {
      runProviderInvocation: async (_provider: unknown, _invocation: unknown, cwd: string, options: any) => {
        const result = await runSupervisedProcess(process.execPath, ["-e", "process.stdout.write('side-ready')"], cwd, options);
        return { text: result.stdout, sessionId: null, stopReason: "end_turn" };
      },
    } as any);
    fault.tableUnavailable = true;
    const execution = engine.executeSurfaceNeutralBtw("inspect", "chat1");
    try {
      const result = await Promise.race([execution, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))]);
      expect(result).toBe("side-ready");
    } finally {
      fault.tableUnavailable = false;
      await execution;
      db.close();
    }
  }, 8000);

  it("allows a first provider launch when the process table is temporarily unavailable", async () => {
    const runId = `first-${process.pid}`;
    const context = { runId, bot: "codex" as const, chatId: "first", chatKey: "first" };
    const token = beginExecutionLifecycle("first-lane", { surface: "test", chatKey: "first", serviceId: "test", runId, acquisitionId: "first-acquisition" });
    fault.tableUnavailable = true;
    const execution = runSupervisedProcess(process.execPath, ["-e", "process.stdout.write('started')"], process.cwd(), { chatId: "first-lane", eventContext: context });
    try {
      const result = await Promise.race([execution, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))]);
      expect(result?.stdout).toBe("started");
    } finally {
      fault.tableUnavailable = false;
      await execution;
      completeExecutionLifecycle("first-lane", token);
    }
  }, 8000);

  it("does not bypass containment for a later attempt of the same Run", async () => {
    const runId = `retry-table-${process.pid}`;
    const context = { runId, bot: "codex" as const, chatId: "retry", chatKey: "retry" };
    const token = beginExecutionLifecycle("retry-lane", { surface: "test", chatKey: "retry", serviceId: "test", runId, acquisitionId: "retry-acquisition" });
    const options = { chatId: "retry-lane", eventContext: context };
    await runSupervisedProcess(process.execPath, ["-e", "process.stdout.write('first')"], process.cwd(), options);
    fault.tableUnavailable = true;
    const execution = runSupervisedProcess(process.execPath, ["-e", "process.stdout.write('retry')"], process.cwd(), options);
    try {
      const result = await Promise.race([execution, new Promise<null>((resolve) => setTimeout(() => resolve(null), 250))]);
      expect(result).toBeNull();
    } finally {
      fault.tableUnavailable = false;
      expect((await execution).stdout).toBe("retry");
      completeExecutionLifecycle("retry-lane", token);
    }
  }, 8000);

  it("allows a first ACP stdio launch when the process table is temporarily unavailable", async () => {
    const runId = `first-acp-${process.pid}`;
    const context = { runId, bot: "codex" as const, chatId: "first-acp", chatKey: "first-acp" };
    const token = beginExecutionLifecycle("first-acp-lane", { surface: "test", chatKey: "first-acp", serviceId: "test", runId, acquisitionId: "first-acp-acquisition" });
    fault.tableUnavailable = true;
    const execution = runSupervisedStdioSession(process.execPath, ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"], process.cwd(), { chatId: "first-acp-lane", eventContext: context, killGraceMs: 0 }, async (io) => {
      const chunk = await new Promise<Buffer>((resolve) => io.stdout.once("data", resolve));
      return chunk.toString();
    });
    try {
      const result = await Promise.race([execution, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))]);
      expect(result).toBe("ready");
    } finally {
      fault.tableUnavailable = false;
      await execution;
      completeExecutionLifecycle("first-acp-lane", token);
    }
  }, 8000);

  it("finishes a first ACP turn after its child closed while the process table is unavailable", async () => {
    const runId = `first-closed-acp-${process.pid}`;
    const context = { runId, bot: "codex" as const, chatId: "first-closed-acp", chatKey: "first-closed-acp" };
    const token = beginExecutionLifecycle("first-closed-acp-lane", { surface: "test", chatKey: "first-closed-acp", serviceId: "test", runId, acquisitionId: "first-closed-acp-acquisition" });
    fault.tableUnavailable = true;
    const execution = runSupervisedStdioSession(process.execPath, ["-e", "process.stdout.write('ready')"], process.cwd(), { chatId: "first-closed-acp-lane", eventContext: context }, async (io) => {
      let output = "";
      for await (const chunk of io.stdout) output += chunk.toString();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return output;
    });
    try {
      const result = await Promise.race([execution, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))]);
      expect(result).toBe("ready");
    } finally {
      fault.tableUnavailable = false;
      await execution;
      completeExecutionLifecycle("first-closed-acp-lane", token);
    }
  }, 8000);

  it("releases capacity when the first containment signal ends a process before its next observation", async () => {
    const runId = `capacity-known-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"],
    });
    const db = openDb(":memory:", { lockLeaseMs: 300 });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      const lease = acquireRunExecutionCapacity({ maxConcurrentExecutions: 1, executionCapacityDb: db }, runId, "acquisition", () => undefined);
      fault.hideOnScan = child.pid!; fault.scanCount = 0;
      lease.release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fault.statPid).toBe(child.pid);
      expect(db.executionCapacityCount()).toBe(0);
      fault.hideOnScan = 0; fault.statPid = 0;
    } finally {
      fault.hideOnScan = 0; fault.statPid = 0;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      db.close();
    }
  }, 8000);

  it("retains an established process instance while its identity becomes unreadable", async () => {
    const runId = `known-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      const realKill = process.kill.bind(process);
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === child.pid && signal !== 0) { fault.statPid = child.pid!; return true; }
        return realKill(pid, signal);
      });
      let completed = false;
      const containment = containRunProcesses(runId).then(() => { completed = true; });
      await new Promise((resolve) => setTimeout(resolve, 1400));
      expect(completed).toBe(false);
      expect(getRunOwnedProcessState(runId)).not.toBe("absent");
      expect(areRunProcessesAbsent([runId])).toBe(false);
      fault.statPid = 0; kill.mockRestore();
      await containment;
      expect(completed).toBe(true);
    } finally { fault.statPid = 0; vi.restoreAllMocks(); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  }, 10000);

  it.each(["environment", "limit"])("retains the fence when a readable %s marker lacks a process-instance observation", async (marker) => {
    const runId = `instance-observation-${marker}-${process.pid}`;
    const acquisitionId = `acquisition-${runId}`;
    const invocation = { command: process.execPath, args: ["-e", "console.log('ready');setInterval(()=>{},1000)"] };
    const command = marker === "limit" ? withOwnerLimit(invocation, { runId, acquisitionId }, process.cwd(), {}) : invocation;
    const env = marker === "environment" ? { ...process.env, AGENT_BRIDGE_RUN_ID: runId, AGENT_BRIDGE_ACQUISITION_ID: acquisitionId } : {};
    const child = spawn(command.command, command.args, { env, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.statPid = child.pid!;
      expect(getRunOwnedProcessState(runId)).toBe("ambiguous");
      expect(areAcquisitionProcessesAbsent(acquisitionId)).toBe(false);
      fault.statPid = 0;
      expect(getRunOwnedProcessState(runId)).toBe("live");
    } finally { fault.statPid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });

  it("does not infer ownership or independence for an unobserved hidden process with a reset limit", async () => {
    const runId = `unobservable-${process.pid}`;
    const acquisitionId = `acquisition-${runId}`;
    const command = withOwnerLimit({ command: "/usr/bin/prlimit", args: ["--locks=unlimited:", "--", "python3", "-c",
      "import ctypes,time;ctypes.CDLL(None).prctl(4,0,0,0,0);print('ready',flush=True);time.sleep(30)"] },
      { runId, acquisitionId }, process.cwd(), process.env);
    const child = spawn(command.command, command.args, { env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId, AGENT_BRIDGE_ACQUISITION_ID: acquisitionId }, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      // Keep the observation deterministic even under a privileged test runner.
      fault.environmentPid = child.pid!; fault.environmentError = "EACCES";
      expect(getRunOwnedProcessState(runId)).toBe("absent");
      expect(areAcquisitionProcessesAbsent(acquisitionId)).toBe(true);
      await containRunProcesses(runId);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      fault.environmentPid = 0; fault.environmentError = "";
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
    }
  });

  it("allows progress when unrelated processes disappear during every scan", () => {
    const runId = `absent-${process.pid}`;
    try { fault.vanished = true; expect(getRunOwnedProcessState(runId)).toBe("absent"); }
    finally { fault.vanished = false; }
    expect(getRunOwnedProcessState(runId)).toBe("absent");
  });

  it("recovers in the same bounded check after several transient disappearances", () => {
    try {
      fault.remaining = 8;
      expect(getRunOwnedProcessState(`retry-scan-${process.pid}`)).toBe("absent");
      expect(fault.remaining).toBe(6);
    } finally { fault.remaining = 0; }
  });

  it("does not signal a PID whose process identity changes during attribution", async () => {
    const runId = `unstable-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.unstablePid = child.pid!; fault.reads = 0;
      expect(getRunOwnedProcessState(runId)).toBe("ambiguous");
    } finally { fault.unstablePid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });

  it("allows progress when an unrelated PID changes during the scan", async () => {
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: {}, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.unstablePid = child.pid!; fault.reads = 0;
      expect(getRunOwnedProcessState(`unrelated-${process.pid}`)).toBe("absent");
    } finally { fault.unstablePid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });

  it("releases capacity despite unrelated process churn", async () => {
    const db = openDb(":memory:", { lockLeaseMs: 300 });
    const lease = acquireRunExecutionCapacity({ maxConcurrentExecutions: 1, executionCapacityDb: db }, `capacity-${process.pid}`, "acquisition", () => undefined);
    try {
      fault.vanished = true;
      lease.release();
      expect(db.executionCapacityCount()).toBe(0);
      fault.vanished = false;
    } finally { fault.vanished = false; db.close(); }
  }, 8000);

  it.each(["EIO", "ENOENT"])("retains inherited Run and acquisition identity after an environment read fails with %s", async (code) => {
    const runId = `environment-read-${code}-${process.pid}`;
    const acquisitionId = `acquisition-${runId}`;
    const command = withOwnerLimit({ command: process.execPath, args: ["-e", "console.log('ready');setInterval(()=>{},1000)"] },
      { runId, acquisitionId }, process.cwd(), {});
    const child = spawn(command.command, command.args, { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.environmentPid = child.pid!; fault.environmentError = code;
      expect(getRunOwnedProcessState(runId)).toBe("live");
      expect(areAcquisitionProcessesAbsent(acquisitionId)).toBe(false);
      await containRunProcesses(runId);
      await vi.waitFor(() => expect(child.signalCode).not.toBeNull());
    } finally {
      fault.environmentPid = 0; fault.environmentError = "";
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
    }
  });

  it("does not claim a process with no observable ownership marker", async () => {
    const runId = `invalid-limit-${process.pid}`;
    const command = withOwnerLimit({ command: process.execPath, args: ["-e", "console.log('ready');setInterval(()=>{},1000)"] }, { runId }, process.cwd(), {});
    const child = spawn(command.command, command.args, { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.badLimitPid = child.pid!;
      expect(getRunOwnedProcessState(runId)).toBe("absent");
      fault.badLimitPid = 0;
      expect(getRunOwnedProcessState(runId)).toBe("live");
    } finally { fault.badLimitPid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });

  it("does not attribute a readable marker belonging to another user", async () => {
    const runId = `foreign-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.foreignPid = child.pid!; fault.foreignReads = 0;
      expect(getRunOwnedProcessState(runId)).toBe("absent");
      expect(fault.foreignReads).toBe(0);
      expect(child.exitCode).toBeNull();
    } finally { fault.foreignPid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });
});
