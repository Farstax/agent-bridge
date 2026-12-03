import { readdirSync, readFileSync } from "node:fs";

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

/** Every supervised provider child, and whatever it starts, inherits these. */
export const RUN_MARKER_ENV = "AGENT_BRIDGE_RUN_ID";
export const ACQUISITION_MARKER_ENV = "AGENT_BRIDGE_ACQUISITION_ID";
const PROCESS_POLL_MS = 25;
const FINAL_KILL_POLL_MS = 1_000;
const CONTAINMENT_RETRY_MS = 1_000;

export type RunOwnedProcessState = "live" | "absent" | "ambiguous";
interface OwnedProcess { pid: number; startTicks: string }

export function defaultKillGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = parseInt(env.AGENT_BRIDGE_KILL_GRACE_MS ?? "", 10);
  return !Number.isNaN(parsed) && parsed >= 0 ? parsed : 5_000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Live processes that carry one of the markers; null when the process table
 * cannot be read. Another user's processes are neither readable nor signalable
 * here and stay out of scope, and so does a process that dropped its markers. */
function listOwnedProcesses(markers: ReadonlySet<string>, excludePid = process.pid): OwnedProcess[] | null {
  for (let scan = 1; ; scan += 1) {
    const owned: OwnedProcess[] = [];
    let vanished = false;
    let entries: string[];
    try { entries = readdirSync("/proc"); } catch { return null; }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry) || Number(entry) === excludePid) continue;
      try {
        if (!readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").some((item) => markers.has(item))) continue;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") vanished = true;
        else if (code !== "EACCES" && code !== "EPERM") return null;
        continue;
      }
      const startTicks = readProcessStartTicks(Number(entry));
      if (startTicks) owned.push({ pid: Number(entry), startTicks });
    }
    // A process that exited during the scan may have left a child that the scan did not list.
    if (owned.length || !vanished || scan === 3) return owned;
  }
}

const runMarkers = (runIds: readonly string[]) => new Set(runIds.filter(Boolean).map((id) => `${RUN_MARKER_ENV}=${id}`));

/** True only when the process table proves that no listed Run has a live process. */
export function areRunProcessesAbsent(runIds: readonly string[]): boolean {
  const markers = runMarkers(runIds);
  return markers.size === 0 || listOwnedProcesses(markers)?.length === 0;
}

/** The same proof for everything started under one lane acquisition, whatever
 * its Runs' rows say. */
export function areAcquisitionProcessesAbsent(acquisitionId: string): boolean {
  return listOwnedProcesses(new Set([`${ACQUISITION_MARKER_ENV}=${acquisitionId}`]))?.length === 0;
}

export function getRunOwnedProcessState(runId: string, excludePid = process.pid): RunOwnedProcessState {
  const owned = runId ? listOwnedProcesses(runMarkers([runId]), excludePid) : [];
  return owned === null ? "ambiguous" : owned.length ? "live" : "absent";
}

/** A dead process that nobody has reaped yet is still listed, as a zombie. */
function isExecuting({ pid, startTicks }: OwnedProcess): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19] === startTicks && fields[0] !== "Z" && fields[0] !== "X";
  } catch { return false; }
}

/** One bounded attempt: SIGTERM, then SIGKILL after the grace. Only the process
 * instances observed with this Run's marker are signalled. Returns the last proof. */
export async function killRunOwnedDescendants(
  runId: string, graceMs = defaultKillGraceMs(), excludePid = process.pid,
): Promise<RunOwnedProcessState> {
  if (!runId) return "absent";
  const markers = runMarkers([runId]);
  const killAt = Date.now() + Math.max(0, graceMs);
  const endAt = killAt + FINAL_KILL_POLL_MS;
  for (;;) {
    const owned = listOwnedProcesses(markers, excludePid);
    if (owned === null) return "ambiguous";
    if (owned.length === 0) return "absent";
    const now = Date.now();
    if (now >= endAt) return "live";
    for (const { pid, startTicks } of owned) {
      if (readProcessStartTicks(pid) !== startTicks) continue;
      try { process.kill(pid, now >= killAt ? "SIGKILL" : "SIGTERM"); } catch { /* already gone */ }
    }
    const until = now >= killAt ? endAt : killAt;
    do await sleep(PROCESS_POLL_MS); while (Date.now() < until && owned.some(isExecuting));
  }
}

const containments = new Map<string, Promise<void>>();

/**
 * The containment boundary of a Run that may start no further process. Resolves
 * only when no process of the Run is left, and never rejects: a surviving
 * process or an unreadable process table is retried for as long as it takes.
 * Stop confirmation, the host slot and the lane all wait for this one proof.
 */
export function containRunProcesses(runId: string): Promise<void> {
  const current = containments.get(runId);
  if (current) return current;
  if (getRunOwnedProcessState(runId) === "absent") return Promise.resolve();
  const work = (async () => {
    for (let attempt = 1; ; attempt += 1) {
      const state = await killRunOwnedDescendants(runId, attempt === 1 ? undefined : 0);
      if (state === "absent") return;
      if (attempt === 1) console.error(`[containment] Run processes are ${state}; keeping its fences runId=${runId}`);
      await sleep(CONTAINMENT_RETRY_MS);
    }
  })().finally(() => { containments.delete(runId); });
  containments.set(runId, work);
  return work;
}
