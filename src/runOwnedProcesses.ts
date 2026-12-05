import { createHash } from "node:crypto";
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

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

const digest = (value: string): bigint => BigInt(`0x${createHash("sha256").update(value).digest("hex").slice(0, 8)}`);
const PRLIMIT = "/usr/bin/prlimit";

/**
 * Give a provider child the second form of its identity. A process can hide its
 * environment from its own user (PR_SET_DUMPABLE=0: ssh-agent, hardened CLIs),
 * but not its resource limits. The kernel ignores RLIMIT_LOCKS since Linux 2.4,
 * and descendants initially inherit it, so its soft value can name the Run (low 32
 * bits) and the lane acquisition (high 31 bits) without any other effect.
 * prlimit execs in place: PID, signals and stdio stay those of the command.
 */
export function withOwnerLimit(
  invocation: { command: string; args: string[] }, owner: { runId?: string; acquisitionId?: string } | undefined,
  cwd: string, env: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  const executable = (path: string) => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  };
  const { command } = invocation;
  if (owner?.runId && !executable(PRLIMIT)) {
    throw new Error(`Run process attribution requires executable ${PRLIMIT} (util-linux prlimit)`);
  }
  if (!owner?.runId) return invocation;
  const found = command.includes("/") ? executable(resolve(cwd, command))
    : (env.PATH ?? "/usr/bin:/bin").split(delimiter).some((directory) => executable(resolve(cwd, directory || ".", command)));
  if (!found) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
  const limit = ((digest(owner.acquisitionId ?? "") >> 1n) << 32n) | digest(owner.runId);
  return { command: PRLIMIT, args: [`--locks=${limit}:`, "--", command, ...invocation.args] };
}

function sameUser(pid: string): boolean | null {
  const status = readFileSync(`/proc/${pid}/status`, "utf8").match(/^Uid:\s+(\d+)\s+\d+\s+(\d+)/m);
  return status ? status.slice(1).includes(String(process.getuid?.())) : null;
}

/** Whether a process belongs to one of the owners by its inherited limit;
 * null when that cannot be read. Another user's process is out of scope. */
function ownsByLimit(pid: string, owners: Owners, hashes: readonly bigint[]): boolean | null {
  const limit = readFileSync(`/proc/${pid}/limits`, "utf8").match(/^Max file locks\s+(\S+)/m)?.[1];
  if (limit === "unlimited") return false;
  if (!limit || !/^\d+$/.test(limit)) return null;
  const value = BigInt(limit);
  return hashes.some((hash) => owners.marker === RUN_MARKER_ENV
    ? (value & 0xffffffffn) === hash : value >> 32n === hash >> 1n);
}

interface Owners { marker: string; ids: readonly string[] }

/** Attributable live processes; null for unavailable process-table or
 * established ownership evidence. Previously unobserved processes without
 * observable ownership markers cannot be attributed. Other users are out of scope. */
function listOwnedProcesses(owners: Owners, excludePid = process.pid, known = new Map<number, string>(), rescanned = false): OwnedProcess[] | null {
  const markers = new Set(owners.ids.map((id) => `${owners.marker}=${id}`));
  const hashes = owners.ids.map(digest);
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { return null; }
  const owned: OwnedProcess[] = [];
  const observed = new Set<number>();
  let vanished = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry) || Number(entry) === excludePid) continue;
    const pid = Number(entry);
    const previous = known.get(pid);
    const startTicks = readProcessStartTicks(pid);
    if (!startTicks) {
      if (previous && !isProcessInstanceAbsent(pid, previous)) return null;
      if (previous) known.delete(pid);
      vanished = true;
    } else if (previous && previous !== startTicks) known.delete(pid);
    const established = startTicks !== null && known.get(pid) === startTicks;
    try {
      const user = sameUser(entry);
      if (user === null) { if (established) return null; continue; }
      if (!user) { known.delete(pid); continue; }
      let environment: string | null = null;
      try { environment = readFileSync(`/proc/${entry}/environ`, "utf8"); }
      catch { /* The inherited limit may still identify this process. */ }
      const environmentMatch = environment !== null && environment.split("\0").some((item) => markers.has(item));
      const limitMatch = environmentMatch ? false : ownsByLimit(entry, owners, hashes);
      // An observable marker establishes ownership, even when stat cannot
      // supply the process instance needed to safely signal it.
      if (!startTicks) {
        if (environmentMatch || limitMatch) return null;
        continue;
      }
      if (environmentMatch || limitMatch) known.set(pid, startTicks);
      if (readProcessStartTicks(pid) !== startTicks) {
        if (environmentMatch || limitMatch || (established && !isProcessInstanceAbsent(pid, startTicks))) return null;
        known.delete(pid);
        vanished = true;
        continue;
      }
      if (environmentMatch || limitMatch) {
        observed.add(pid);
        owned.push({ pid, startTicks });
      } else if (established && (environment === null || limitMatch === null)) {
        return null;
      } else {
        known.delete(pid);
      }
    } catch (error) {
      if (established && !isProcessInstanceAbsent(pid, startTicks)) return null;
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) vanished = true;
      known.delete(pid);
    }
  }
  for (const [pid, startTicks] of known) {
    if (!observed.has(pid)) {
      if (!isProcessInstanceAbsent(pid, startTicks)) return null;
      known.delete(pid);
      vanished = true;
    }
  }
  // A disappearing process may have forked after the first snapshot. Bound
  // the retry so unrelated process churn cannot hold a lane indefinitely.
  if (!owned.length && vanished && !rescanned) return listOwnedProcesses(owners, excludePid, known, true);
  return owned;
}

const runOwners = (runIds: readonly string[]): Owners => ({ marker: RUN_MARKER_ENV, ids: runIds.filter(Boolean) });

/** Whether this scan found no attributable process for the listed Runs. */
export function areRunProcessesAbsent(runIds: readonly string[]): boolean {
  const owners = runOwners(runIds);
  return owners.ids.length === 0 || (!owners.ids.some((id) => containments.has(id)) && listOwnedProcesses(owners)?.length === 0);
}

/** The same proof for everything started under one lane acquisition, whatever
 * its Runs' rows say. */
export function areAcquisitionProcessesAbsent(acquisitionId: string): boolean {
  return listOwnedProcesses({ marker: ACQUISITION_MARKER_ENV, ids: [acquisitionId] })?.length === 0;
}

export function getRunOwnedProcessState(runId: string, excludePid = process.pid): RunOwnedProcessState {
  if (containments.has(runId)) return "ambiguous";
  const owned = runId ? listOwnedProcesses(runOwners([runId]), excludePid) : [];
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
 * instances observed with this Run's identity are signalled. Returns the last proof. */
export async function killRunOwnedDescendants(
  runId: string, graceMs = defaultKillGraceMs(), excludePid = process.pid, known = new Map<number, string>(),
  firstObservation?: OwnedProcess[],
): Promise<RunOwnedProcessState> {
  if (!runId) return "absent";
  const killAt = Date.now() + Math.max(0, graceMs);
  const endAt = killAt + FINAL_KILL_POLL_MS;
  for (;;) {
    const owned = firstObservation ?? listOwnedProcesses(runOwners([runId]), excludePid, known);
    firstObservation = undefined;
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
 * when no observable or previously established owned process is left, and never
 * rejects. A surviving known process or an unreadable process table is retried.
 * Previously unobserved processes with no readable marker cannot be attributed.
 * Stop confirmation, host capacity and the lane wait for this boundary.
 */
export function containRunProcesses(runId: string, onContained?: () => void): Promise<void> {
  const current = containments.get(runId);
  if (current) return onContained ? current.then(onContained) : current;
  const known = new Map<number, string>();
  const initial = listOwnedProcesses(runOwners([runId]), process.pid, known);
  if (initial?.length === 0) { onContained?.(); return Promise.resolve(); }
  const work = (async () => {
    for (let attempt = 1; ; attempt += 1) {
      const state = await killRunOwnedDescendants(runId, attempt === 1 ? undefined : 0, process.pid, known, attempt === 1 ? initial ?? undefined : undefined);
      if (state === "absent") return;
      if (attempt === 1) console.error(`[containment] Run processes are ${state}; keeping its fences runId=${runId}`);
      await sleep(CONTAINMENT_RETRY_MS);
    }
  })().finally(() => { containments.delete(runId); });
  containments.set(runId, work);
  return onContained ? work.then(onContained) : work;
}
