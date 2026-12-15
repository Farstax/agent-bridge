import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { isProcessInstanceAbsent, killRunOwnedDescendants, readProcessStartTicks } from "../src/runOwnedProcesses.js";

const parents: ReturnType<typeof spawn>[] = [];
afterEach(() => { for (const parent of parents.splice(0)) parent.kill("SIGKILL"); });

/** A parent that spawns a child which exits at once, then blocks without reaping it. */
async function unreapedZombie(): Promise<number> {
  const script = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    process.stdout.write(child.pid + "\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  `;
  const parent = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  parents.push(parent);
  const pid = await new Promise<number>((resolve, reject) => {
    parent.once("error", reject);
    parent.stdout!.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
  });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    if (stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z") return pid;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("child did not become a zombie");
}

describe("process instance absence", () => {
  it("treats an exited but unreaped (zombie) process as absent", async () => {
    const pid = await unreapedZombie();
    const ticks = readProcessStartTicks(pid);
    expect(ticks).not.toBeNull();
    expect(isProcessInstanceAbsent(pid, ticks!)).toBe(true);
  }, 15_000);

  it("does not report a run ambiguous because an exited child is still unreaped", async () => {
    const runId = "zombie-owned-run";
    const script = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", env: { ...process.env, AGENT_BRIDGE_RUN_ID: ${JSON.stringify(runId)} } });
      process.stdout.write(child.pid + "\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    `;
    const parent = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    parents.push(parent);
    const pid = await new Promise<number>((resolve) => parent.stdout!.once("data", (c: Buffer) => resolve(Number(c.toString().trim()))));
    const deadline = Date.now() + 5_000;
    for (;;) {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z") break;
      if (Date.now() > deadline) throw new Error("child did not become a zombie");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const known = new Map([[pid, readProcessStartTicks(pid)!]]);
    await expect(killRunOwnedDescendants(runId, 100, process.pid, known)).resolves.toBe("absent");
  }, 15_000);

  it("does not treat a live process as absent", () => {
    expect(isProcessInstanceAbsent(process.pid, readProcessStartTicks(process.pid)!)).toBe(false);
  });
});
