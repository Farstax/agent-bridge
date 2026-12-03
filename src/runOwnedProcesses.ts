import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Kernel start time (clock ticks since boot); with the PID it names one process instance. */
export function readProcessStartTicks(pid: number | undefined): string | null {
  if (!pid) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return ticks && /^\d+$/.test(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

export function currentBootId(): string | null {
  try {
    const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().toLowerCase();
    return /^[0-9a-f-]{36}$/.test(value) ? value : null;
  } catch { return null; }
}

/** PID reuse or confirmed process absence, never an unreadable process identity. */
export function isProcessInstanceAbsent(pid: number, startTicks: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  const ticks = readProcessStartTicks(pid);
  return ticks !== null && ticks !== startTicks;
}

/** One durable owner format for every lane lock and capacity slot: the exact
 * kernel process incarnation, so a paused or reused PID is never mistaken for
 * a dead owner. Null only where the kernel cannot identify this process. */
export function currentProcessOwner(): string | null {
  const boot = currentBootId();
  const ticks = readProcessStartTicks(process.pid);
  return boot && ticks ? `${boot}/${process.pid}/${ticks}` : null;
}

/** `ownedId` is `<boot>/<pid>/<startTicks>/<uuid>`. Any other format is an
 * unknown owner and is never reported absent. */
export function isOwnerProcessAbsent(ownedId: string): boolean {
  const match = /^([0-9a-f-]{36})\/([1-9][0-9]*)\/([0-9]+)\/([0-9a-f-]{36})$/.exec(ownedId);
  const boot = currentBootId();
  if (!match || !boot) return false;
  return boot !== match[1] || isProcessInstanceAbsent(Number(match[2]), match[3]);
}

const RUN_MARKER_ENV = "AGENT_BRIDGE_RUN_ID";
const PROCESS_POLL_MS = 25;
const FINAL_KILL_POLL_MS = 1_000;

export type RunOwnedProcessState = "live" | "absent" | "ambiguous";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True only when one process-table read proves that no listed Run has a live process. */
export function areRunProcessesAbsent(runIds: readonly string[]): boolean {
  const pids = runIds.length ? listRunOwnedPids(runIds) : [];
  return pids !== null && pids.length === 0;
}

function listRunOwnedPids(runIds: string | readonly string[], excludePid = process.pid): number[] | null {
  const markers = new Set((typeof runIds === "string" ? [runIds] : runIds).filter(Boolean)
    .map((runId) => `${RUN_MARKER_ENV}=${runId}`));
  if (markers.size === 0) return [];
  let processTable: string;
  try {
    processTable = execFileSync("/usr/bin/ps", ["eww", "-eo", "pid=,args="], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }

  const pids: number[] = [];
  for (const line of processTable.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === excludePid) continue;
    const fields = match[2].split(/\s+/);
    if (fields.some((field) => markers.has(field))) pids.push(pid);
  }
  return pids;
}

export function getRunOwnedProcessState(runId: string, excludePid = process.pid): RunOwnedProcessState {
  const pids = listRunOwnedPids(runId, excludePid);
  if (pids === null) return "ambiguous";
  return pids.length > 0 ? "live" : "absent";
}

export function hasLiveRunOwnedDescendants(runId: string, excludePid = process.pid): boolean {
  return getRunOwnedProcessState(runId, excludePid) === "live";
}

function signalRunOwned(runId: string, signal: NodeJS.Signals, excludePid = process.pid): void {
  const pids = listRunOwnedPids(runId, excludePid);
  if (!pids) return;
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch { /* process may have exited between scan and signal */ }
  }
}

export async function killRunOwnedDescendants(
  runId: string,
  graceMs = 5_000,
  excludePid = process.pid,
): Promise<void> {
  if (!runId || getRunOwnedProcessState(runId, excludePid) !== "live") return;

  signalRunOwned(runId, "SIGTERM", excludePid);
  const graceDeadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < graceDeadline) {
    if (getRunOwnedProcessState(runId, excludePid) !== "live") return;
    await sleep(PROCESS_POLL_MS);
  }

  signalRunOwned(runId, "SIGKILL", excludePid);
  const finalDeadline = Date.now() + FINAL_KILL_POLL_MS;
  while (Date.now() < finalDeadline) {
    if (getRunOwnedProcessState(runId, excludePid) !== "live") return;
    await sleep(PROCESS_POLL_MS);
  }
}