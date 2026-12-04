import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ statPid: 0, unstablePid: 0, badLimitPid: 0, foreignPid: 0, foreignReads: 0, reads: 0, vanished: false, remaining: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (path: Parameters<typeof fs.readdirSync>[0], ...args: any[]) => {
      const result = (fs.readdirSync as any)(path, ...args);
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
import { getRunOwnedProcessState, areAcquisitionProcessesAbsent, withOwnerLimit } from "../src/runOwnedProcesses.js";
import { openDb } from "../src/db.js";
import { acquireRunExecutionCapacity } from "../src/executionCapacity.js";

describe("incomplete process observation", () => {
  it("does not treat an identified process as absent when its start time is unavailable", async () => {
    const runId = `observation-${process.pid}`; const acquisition = `acquisition-${runId}`;
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId, AGENT_BRIDGE_ACQUISITION_ID: acquisition }, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.statPid = child.pid!;
      expect(getRunOwnedProcessState(runId)).toBe("ambiguous");
      expect(areAcquisitionProcessesAbsent(acquisition)).toBe(false);
      fault.statPid = 0;
      expect(getRunOwnedProcessState(runId)).toBe("live");
    } finally { fault.statPid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });

  it("does not prove absence after all bounded scans lose a process", () => {
    const runId = `absent-${process.pid}`;
    try { fault.vanished = true; expect(getRunOwnedProcessState(runId)).toBe("ambiguous"); }
    finally { fault.vanished = false; }
    expect(getRunOwnedProcessState(runId)).toBe("absent");
  });

  it("recovers in the same bounded check after several transient disappearances", () => {
    try {
      fault.remaining = 8;
      expect(getRunOwnedProcessState(`retry-scan-${process.pid}`)).toBe("absent");
      expect(fault.remaining).toBe(0);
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

  it("does not prove absence when an unrelated PID changes during the scan", async () => {
    const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"], {
      env: {}, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.unstablePid = child.pid!; fault.reads = 0;
      expect(getRunOwnedProcessState(`unrelated-${process.pid}`)).toBe("ambiguous");
    } finally { fault.unstablePid = 0; child.kill("SIGKILL"); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
  });

  it("retains the capacity claim on repeated observation loss and releases it after recovery", async () => {
    const db = openDb(":memory:", { lockLeaseMs: 300 });
    const lease = acquireRunExecutionCapacity({ maxConcurrentExecutions: 1, executionCapacityDb: db }, `capacity-${process.pid}`, "acquisition", () => undefined);
    try {
      fault.vanished = true;
      lease.release();
      expect(db.executionCapacityCount()).toBe(1);
      fault.vanished = false;
      await vi.waitFor(() => expect(db.executionCapacityCount()).toBe(0), { timeout: 5000 });
    } finally { fault.vanished = false; db.close(); }
  }, 8000);

  it("treats an invalid limit observation as ambiguous for a same-user clean-environment process", async () => {
    const runId = `invalid-limit-${process.pid}`;
    const command = withOwnerLimit({ command: process.execPath, args: ["-e", "console.log('ready');setInterval(()=>{},1000)"] }, { runId }, process.cwd(), {});
    const child = spawn(command.command, command.args, { env: {}, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      fault.badLimitPid = child.pid!;
      expect(getRunOwnedProcessState(runId)).toBe("ambiguous");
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
