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

/** True only when /proc proves this exact instance has exited and merely awaits
 * reaping: it can no longer run, fork or hold resources, but kill(pid, 0) still succeeds. */
function isExactInstanceDead(pid: number, startTicks: string): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (rest[0] === "Z" || rest[0] === "X") && rest[19] === startTicks;
  } catch { return false; }
}

/** PID reuse or confirmed process absence, never an unreadable process identity. */
export function isProcessInstanceAbsent(pid: number, startTicks: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  const ticks = readProcessStartTicks(pid);
  return ticks !== null && (ticks !== startTicks || isExactInstanceDead(pid, startTicks));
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

/** A supervised provider remains part of its Run's owner after the Bridge
 * process exits. Detached tools are deliberately absent from run.started. */
export function hasLiveRecordedProvider(events: readonly { type?: string; payload_json?: string }[]): boolean {
  for (const event of events) {
    if (event.type !== "run.started" || typeof event.payload_json !== "string") continue;
    let payload: unknown;
    try { payload = JSON.parse(event.payload_json); } catch { continue; }
    if (!payload || typeof payload !== "object") continue;
    const process = (payload as { process?: unknown }).process;
    if (!process || typeof process !== "object") continue;
    const { pid, startTicks } = process as { pid?: unknown; startTicks?: unknown };
    if (!Number.isSafeInteger(pid) || typeof startTicks !== "string" || !/^\d+$/.test(startTicks)) return true;
    if (!isProcessInstanceAbsent(pid as number, startTicks)) return true;
  }
  return false;
}


/** Every supervised provider child, and whatever it starts, inherits these. */
export const RUN_MARKER_ENV = "AGENT_BRIDGE_RUN_ID";
export const ACQUISITION_MARKER_ENV = "AGENT_BRIDGE_ACQUISITION_ID";
const PROCESS_POLL_MS = 25;
const FINAL_KILL_POLL_MS = 1_000;

export type RunOwnedProcessState = "live" | "absent" | "ambiguous";
interface OwnedProcess { pid: number; startTicks: string }

export function defaultKillGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = parseInt(env.AGENT_BRIDGE_KILL_GRACE_MS ?? "", 10);
  return !Number.isNaN(parsed) && parsed >= 0 ? parsed : 5_000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameUser(pid: string): boolean | null {
  const status = readFileSync(`/proc/${pid}/status`, "utf8").match(/^Uid:\s+(\d+)\s+\d+\s+(\d+)/m);
  return status ? status.slice(1).includes(String(process.getuid?.())) : null;
}

interface Owners { marker: string; ids: readonly string[] }

/** Attributable live processes; null for unavailable process-table or
 * established ownership evidence. Previously unobserved processes without
 * observable ownership markers cannot be attributed. Other users are out of scope. */
function listOwnedProcesses(owners: Owners, excludePid = process.pid, known = new Map<number, string>(), rescanned = false): OwnedProcess[] | null {
  const markers = new Set(owners.ids.map((id) => `${owners.marker}=${id}`));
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
        catch { /* No readable ownership marker. */ }
      const environmentMatch = environment !== null && environment.split("\0").some((item) => markers.has(item));
      // An observable marker establishes ownership, even when stat cannot
      // supply the process instance needed to safely signal it.
      if (!startTicks) {
        if (environmentMatch) return null;
        continue;
      }
      if (environmentMatch) known.set(pid, startTicks);
      if (readProcessStartTicks(pid) !== startTicks) {
        if (environmentMatch) {
          // The marker could belong to a reused PID. Only confirmed PID
          // absence permits the existing bounded rescan, not a changed or
          // unreadable identity alone.
          try { process.kill(pid, 0); return null; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return null; }
        } else if (established && !isProcessInstanceAbsent(pid, startTicks)) return null;
        known.delete(pid);
        vanished = true;
        continue;
      }
      if (environmentMatch) {
        observed.add(pid);
        owned.push({ pid, startTicks });
      } else if (established && environment === null) {
        // An exited-but-unreaped instance has no readable environment; only that
        // proven-dead exact instance is released, any other unreadable one is ambiguous.
        if (!isProcessInstanceAbsent(pid, startTicks)) return null;
        known.delete(pid);
        vanished = true;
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

export function getRunOwnedProcessState(runId: string, excludePid = process.pid): RunOwnedProcessState {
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
