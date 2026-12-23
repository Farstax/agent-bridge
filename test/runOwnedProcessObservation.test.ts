import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ statPid: 0, unstablePid: 0, foreignPid: 0, foreignReads: 0, reads: 0, vanished: false, remaining: 0, hideOnScan: 0, scanCount: 0, procScans: 0, tableUnavailable: false, omitOnce: 0, environmentPid: 0, environmentError: "", retireAfterMarkerRead: 0 }));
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
      if (fault.foreignPid && path === `/proc/${fault.foreignPid}/environ`) fault.foreignReads += 1;
      if ((fault.statPid && path === `/proc/${fault.statPid}/stat`) || (fault.vanished && path === "/proc/2147483647/environ")) {
        throw Object.assign(new Error("injected observation loss"), { code: "ENOENT" });
      }
      if (fault.environmentPid && path === `/proc/${fault.environmentPid}/environ`) {
        throw Object.assign(new Error("injected environment observation loss"), { code: fault.environmentError });
      }
      if (fault.foreignPid && path === `/proc/${fault.foreignPid}/status`) return "Uid:\t4294967294\t4294967294\t4294967294\t4294967294\n";
      if (fault.unstablePid && path === `/proc/${fault.unstablePid}/stat`) {
        const value = String((fs.readFileSync as any)(path, ...args));
        const end = value.lastIndexOf(")") + 2;
        const fields = value.slice(end).split(" ");
        fields[19] = String(Number(fields[19]) + (++fault.reads % 2));
        return value.slice(0, end) + fields.join(" ");
      }
      const result = (fs.readFileSync as any)(path, ...args);
      if (fault.retireAfterMarkerRead && path === `/proc/${fault.retireAfterMarkerRead}/environ`) {
        // Allow the real parent to reap this process after its marker was read,
        // before the observer rechecks its identity. No fabricated stat values.
        const pid = fault.retireAfterMarkerRead;
        fault.retireAfterMarkerRead = 0;
        process.kill(pid, "SIGKILL");
        const deadline = Date.now() + 2_000;
        while (fs.existsSync(`/proc/${pid}/stat`) && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        if (fs.existsSync(`/proc/${pid}/stat`)) throw Error("test fixture did not reap child");
      }
      return result;
    },
  };
});
import { getRunOwnedProcessState, killRunOwnedDescendants } from "../src/runOwnedProcesses.js";
import { runSupervisedProcess, runSupervisedStdioSession, beginExecutionLifecycle, completeExecutionLifecycle } from "../src/cliSupervisor.js";
import { BridgeEngine } from "../src/engine.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { openDb } from "../src/db.js";
import { acquireRunExecutionCapacity } from "../src/executionCapacity.js";

describe("incomplete process observation", () => {
  it("reuses the positive ownership observation for the first cancellation signal", async () => {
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
      expect(await killRunOwnedDescendants(runId)).toBe("absent");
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

  it("allows the next provider attempt after the prior child has settled", async () => {
    const runId = `retry-table-${process.pid}`;
    const context = { runId, bot: "codex" as const, chatId: "retry", chatKey: "retry" };
    const token = beginExecutionLifecycle("retry-lane", { surface: "test", chatKey: "retry", serviceId: "test", runId, acquisitionId: "retry-acquisition" });
    const options = { chatId: "retry-lane", eventContext: context };
    await runSupervisedProcess(process.execPath, ["-e", "process.stdout.write('first')"], process.cwd(), options);
    fault.tableUnavailable = true;
    const execution = runSupervisedProcess(process.execPath, ["-e", "process.stdout.write('retry')"], process.cwd(), options);
    try {
      const result = await Promise.race([execution, new Promise<null>((resolve) => setTimeout(() => resolve(null), 250))]);
      expect(result?.stdout).toBe("retry");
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

  it("releases capacity without scanning or terminating detached tools", async () => {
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
      expect(fault.statPid).toBe(0);
      expect(db.executionCapacityCount()).toBe(0);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      fault.hideOnScan = 0; fault.statPid = 0;
    } finally {
      fault.hideOnScan = 0; fault.statPid = 0;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      db.close();
    }
  }, 8000);

  it("bounds cancellation when an established process identity becomes unreadable", async () => {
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
      const state = await killRunOwnedDescendants(runId, 100);
      expect(state).toBe("ambiguous");
      expect(getRunOwnedProcessState(runId)).not.toBe("absent");
      fault.statPid = 0; kill.mockRestore();
      expect(await killRunOwnedDescendants(runId)).toBe("absent");
    } finally { fault.statPid = 0; vi.restoreAllMocks(); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  }, 10000);

  it("retains the fence when a readable environment marker lacks a process-instance observation", async () => {
    const runId = `instance-observation-${process.pid}`;
    const acquisitionId = `acquisition-${runId}`;
    const invocation = { command: process.execPath, args: ["-e", "console.log('ready');setInterval(()=>{},1000)"] };
    const child = spawn(invocation.command, invocation.args, { env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId, AGENT_BRIDGE_ACQUISITION_ID: acquisitionId }, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.statPid = child.pid!;
      expect(getRunOwnedProcessState(runId)).toBe("ambiguous");
      fault.statPid = 0;
      expect(getRunOwnedProcessState(runId)).toBe("live");
    } finally { fault.statPid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });

  it("does not infer ownership of an unmarked hardened process", async () => {
    const runId = `unobservable-${process.pid}`;
    const acquisitionId = `acquisition-${runId}`;
    const child = spawn("python3", ["-c",
      "import ctypes,time;ctypes.CDLL(None).prctl(4,0,0,0,0);print('ready',flush=True);time.sleep(30)"],
      { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      // Keep the observation deterministic even under a privileged test runner.
      fault.environmentPid = child.pid!; fault.environmentError = "EACCES";
      expect(getRunOwnedProcessState(runId)).toBe("absent");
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

  it("contains an auth-probe owner that exits after its marker is read", async () => {
    const runId = `reaped-marker-${process.pid}`;
    const parent = spawn(process.execPath, ["-e",
      'const child = require("node:child_process").spawn(process.execPath, ["-e", "console.log(1);setTimeout(()=>{},10000)"], { env: { AGENT_BRIDGE_RUN_ID: process.argv[1] }, stdio: ["ignore","pipe","ignore"] });child.stdout.once("data",()=>console.log(child.pid));', runId],
      { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    try {
      const pid = Number(await new Promise<string>((resolve, reject) => {
        parent.stdout.once("data", (data) => resolve(String(data).trim()));
        parent.once("error", reject);
        parent.once("exit", () => reject(Error("fixture exited before child was ready")));
      }));
      expect(getRunOwnedProcessState(runId)).toBe("live");
      fault.retireAfterMarkerRead = pid;
      expect(await killRunOwnedDescendants(runId, 100)).toBe("absent");
      expect(fault.retireAfterMarkerRead).toBe(0);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      fault.retireAfterMarkerRead = 0;
      if (parent.exitCode === null && parent.signalCode === null) {
        // Parent normally reaps the marked child itself; wait for that, with the
        // fixture's own bounded child lifetime even after an assertion fails.
        await new Promise<void>((resolve) => parent.once("exit", () => resolve()));
      }
    }
  }, 15_000);

  it("does not signal a PID whose process identity changes during attribution", async () => {
    const runId = `unstable-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.unstablePid = child.pid!; fault.reads = 0;
      const kill = vi.spyOn(process, "kill");
      try {
        expect(await killRunOwnedDescendants(runId, 100)).toBe("ambiguous");
        expect(kill.mock.calls.filter(([pid]) => pid === child.pid).every(([, signal]) => signal === 0)).toBe(true);
        expect(child.exitCode).toBeNull();
        expect(child.signalCode).toBeNull();
      } finally { kill.mockRestore(); }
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

  it.each(["EIO", "ENOENT"])("does not attribute an unmarked process after an environment read fails with %s", async (code) => {
    const runId = `environment-read-${code}-${process.pid}`;
    const acquisitionId = `acquisition-${runId}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"],
      { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.environmentPid = child.pid!; fault.environmentError = code;
      expect(getRunOwnedProcessState(runId)).toBe("absent");
      expect(child.exitCode).toBeNull();
    } finally {
      fault.environmentPid = 0; fault.environmentError = "";
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
    }
  });

  it("does not attribute an unmarked process", async () => {
    const runId = `invalid-limit-${process.pid}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      expect(getRunOwnedProcessState(runId)).toBe("absent");
    } finally { child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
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
