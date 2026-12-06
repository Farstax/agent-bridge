import { ChildProcess, spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const observation = vi.hoisted(() => ({ pid: 0, mode: "normal" as "normal" | "missing" | "reused", synthetic: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: ((path: any, ...args: any[]) => {
    if (path === `/proc/${observation.pid}/stat`) {
      if (observation.mode === "missing") throw Object.assign(new Error("denied"), { code: "EACCES" });
      if (observation.mode === "reused") {
        const stat = observation.synthetic || (fs.readFileSync as any)(path, ...args) as string;
        const offset = stat.lastIndexOf(")") + 2;
        const fields = stat.slice(offset).split(" ");
        fields[19] = String(BigInt(fields[19]) + 1n);
        return stat.slice(0, offset) + fields.join(" ");
      }
    }
    return (fs.readFileSync as any)(path, ...args);
  }) as typeof fs.readFileSync };
});
import { abortCliProcessAndWait, isChildRunning, killChildTree } from "../src/cliSupervisor.js";
import { runCliAsync } from "../src/cli.js";

afterEach(() => { observation.pid = 0; observation.mode = "normal"; observation.synthetic = ""; vi.restoreAllMocks(); });

it.each(["missing", "reused"] as const)("does not signal a child when its instance observation is %s", async (mode) => {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  const pid = child.pid!;
  observation.pid = pid;
  const realKill = process.kill.bind(process);
  const originalKill = child.kill.bind(child);
  let denied = true; let groupCalls = 0; let childCalls = 0;
  const group = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
    if (target === -pid && signal !== 0) {
      groupCalls++;
      if (denied) { observation.mode = mode; throw Object.assign(new Error("denied"), { code: "EPERM" }); }
    }
    return realKill(target, signal);
  }) as typeof process.kill);
  const childSignal = vi.spyOn(child, "kill").mockImplementation((signal) => {
    childCalls++;
    if (denied) return false;
    return originalKill(signal);
  });
  const close = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const termination = killChildTree(child, 50);
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(groupCalls).toBe(1);
    expect(childCalls).toBe(1);
    if (mode === "reused") await expect(termination).rejects.toThrow("process identity is reused");
    else {
      denied = false; observation.mode = "normal";
      await expect(termination).rejects.toThrow("process identity is unobservable");
    }
  } finally {
    denied = false; observation.mode = "normal"; group.mockRestore(); childSignal.mockRestore();
    try { realKill(-pid, "SIGKILL"); } catch { /* fixture already exited */ }
    await close;
  }
}, 5000);

it("never targets a recycled PID when termination starts after the child exited", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  const pid = child.pid!;
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = new Promise<void>((resolve) => child.once("close", () => resolve()));
  process.kill(-pid, "SIGTERM");
  await close;
  observation.pid = pid; observation.synthetic = stat; observation.mode = "reused";
  const realKill = process.kill.bind(process);
  const group = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
    if (target === -pid && signal !== 0) return true;
    return realKill(target, signal);
  }) as typeof process.kill);
  await killChildTree(child, 10);
  expect(group.mock.calls.filter(([target, signal]) => target === -pid && signal !== 0)).toHaveLength(0);
});

it("returns an explicit cancellation failure when child identity becomes unobservable", async () => {
  const mode = "missing" as const;
  let pid = 0; let groupCalls = 0; let denied = true;
  const execution = runCliAsync(process.execPath, ["-e", "setTimeout(()=>process.exit(0),1000)"], process.cwd(), {
    chatId: "reused-after-spawn", killGraceMs: 50,
    eventContext: { runId: "reused-after-spawn-run", bot: "codex", chatId: "reused-after-spawn" },
    onEvent: (event) => { if (event.type === "run.started") pid = event.process?.pid ?? 0; },
  }).catch(() => undefined);
  await vi.waitFor(() => expect(pid).toBeGreaterThan(0));
  observation.pid = pid;
  const realKill = process.kill.bind(process);
  const group = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
    if (denied && target === -pid && signal !== 0) {
      groupCalls++;
      observation.mode = mode;
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    }
    return realKill(target, signal);
  }) as typeof process.kill);
  let childCalls = 0;
  const childKill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess) {
    if (this.pid === pid && denied) { childCalls++; return false; }
    return false;
  });
  const stop = abortCliProcessAndWait("reused-after-spawn");
  const observedStop = stop.catch((error) => error);
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(groupCalls).toBe(1);
    expect(childCalls).toBe(1);
    expect(await observedStop).toMatchObject({ message: expect.stringContaining("process identity is unobservable") });
    expect(isChildRunning("reused-after-spawn")).toBe(true);
    denied = false; observation.mode = "normal";
    await execution;
  } finally {
    denied = false; observation.mode = "normal"; group.mockRestore();
    childKill.mockRestore();
    try { realKill(-pid, "SIGKILL"); } catch { /* gone */ }
    await Promise.all([observedStop, execution]);
  }
}, 10_000);
