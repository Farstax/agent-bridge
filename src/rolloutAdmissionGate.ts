import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { join } from "node:path";

/** Temporary dual-fence compatibility. Remove this marker read and legacy
 * classifier with the old trigger owner after the proven rollback floor. */
export const IDLE_UPGRADE_FENCE_KEY = "agent-bridge:idle-maintenance:v1";
const RECEIPT_PARENT = "/etc/agent-bridge";
const RECEIPT_DIRECTORY = "rollout-transaction";
const RECEIPT_FILE = "receipt.json";
const MAX_RECEIPT_BYTES = 16_384;
// This is proof of a successful directory durability barrier, never cached
// admission authority. Every call still reads the current receipt inode.
let durableAcceptance: string | undefined;

function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function trustedDirectory(path: string, uid: number) {
  const info = lstatSync(path, { bigint: true });
  return info.isDirectory() && info.uid === BigInt(uid) && (info.mode & 0o022n) === 0n ? info : null;
}

/**
 * The root release owner creates the dedicated directory durably at the first
 * managed transaction and never removes it. Its absence is legacy standalone
 * compatibility; absence of the receipt inside an existing directory is NOT.
 * Open the currently published inode, not a cached receipt or a symlink.
 * The caller supplies the trusted anchor only for isolated filesystem tests;
 * the deployed reader below uses fixed, root-owned paths.
 */
interface RawReceipt {
  record: Record<string, unknown>;
  bytes: Buffer;
  directory: string;
  directoryInfo: BigIntStats;
  receiptPath: string;
  info: BigIntStats;
}

function readReceipt<T>(parent: string, uid: number, observe: (receipt: RawReceipt) => T | null): T | "legacy" | null {
  let descriptor: number | undefined;
  try {
    try {
      if (!trustedDirectory(parent, uid)) return null;
    } catch (error) {
      return absent(error) ? "legacy" : null;
    }
    const directory = join(parent, RECEIPT_DIRECTORY);
    let directoryInfo;
    try {
      directoryInfo = trustedDirectory(directory, uid);
      if (!directoryInfo) return null;
    } catch (error) {
      return absent(error) ? "legacy" : null;
    }
    const receiptPath = join(directory, RECEIPT_FILE);
    descriptor = openSync(receiptPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor, { bigint: true });
    if (!info.isFile() || info.uid !== BigInt(uid) || (info.mode & 0o022n) !== 0n || info.nlink !== 1n ||
        info.size <= 0n || info.size > BigInt(MAX_RECEIPT_BYTES)) return null;
    const size = Number(info.size);
    const contents = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < contents.length) {
      const bytes = readSync(descriptor, contents, offset, contents.length - offset, offset);
      if (bytes === 0) break;
      offset += bytes;
    }
    if (offset !== size) return null;
    const receipt: unknown = JSON.parse(contents.subarray(0, offset).toString("utf8"));
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return null;
    // Keep the opened inode alive until the observer's current-name check.
    return observe({ record: receipt as Record<string, unknown>, bytes: contents.subarray(0, offset), directory, directoryInfo, receiptPath, info });
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function stillCurrent({ receiptPath, info }: RawReceipt): boolean {
  const current = lstatSync(receiptPath, { bigint: true });
  return current.dev === info.dev && current.ino === info.ino;
}

function acceptedReceipt(raw: RawReceipt, uid: number, launch: boolean) {
  const { record, bytes, directory, directoryInfo, info } = raw;
  // A single accepted receipt is both the terminal record and admission
  // authority. Unknown/nonterminal phase or damaged evidence never opens it.
  if (!(record.version === 1 && record.phase === "accepted"
    && typeof record.transactionId === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(record.transactionId)
    && typeof record.activeCommit === "string" && /^[0-9a-f]{40}$/.test(record.activeCommit)
    && typeof record.acceptedAt === "string" && Number.isFinite(Date.parse(record.acceptedAt)))) return null;
  const acceptance = [directoryInfo.dev, directoryInfo.ino, info.dev, info.ino,
    record.transactionId, record.activeCommit, record.acceptedAt].join(":");
  const needsBarrier = durableAcceptance !== acceptance;
  let descriptor: number | undefined;
  try {
    if (needsBarrier) {
      // The release owner fsyncs the immutable receipt before rename. A
      // reader may see that rename before the owner fsyncs the directory
      // (or after it is killed). Make the name durable before admitting work.
      descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const opened = fstatSync(descriptor, { bigint: true });
      if (!opened.isDirectory() || opened.dev !== directoryInfo.dev || opened.ino !== directoryInfo.ino
          || opened.uid !== BigInt(uid) || (opened.mode & 0o022n) !== 0n) return null;
      fsyncSync(descriptor);
    }
    if (needsBarrier || launch) {
      if (!stillCurrent(raw)) return null;
      if (needsBarrier) durableAcceptance = acceptance;
    }
    return { activeCommit: record.activeCommit, bytes };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function receiptAllowsAdmission(parent: string, uid: number): boolean {
  return readReceipt(parent, uid, raw => acceptedReceipt(raw, uid, false)) !== null;
}

function readCurrentReceipt<T>(observe: (receipt: RawReceipt) => T | null): T | "legacy" | null {
  // Neither an environment variable nor a workspace DB can change this path.
  try {
    const etc = lstatSync("/etc");
    if (!etc.isDirectory() || (etc.mode & 0o022) !== 0) return null;
    try { lstatSync(RECEIPT_PARENT); }
    catch (error) {
      // A standalone installation has no managed control directory. This
      // also permits isolated, non-root test/container filesystems. Existing
      // managed directories always require the trusted root-owned chain.
      return absent(error) ? "legacy" : null;
    }
    return etc.uid === 0 && (etc.mode & 0o022) === 0 ? readReceipt(RECEIPT_PARENT, 0, observe) : null;
  } catch {
    return null;
  }
}

/** A managed launcher may narrow, never grant, admission to the exact
 * accepted generation it observed before choosing runtime inputs. Hash only
 * for startup, not every SQLite admission. */
export function currentRolloutGeneration(): { fingerprint: string; activeCommit: string | null } | null {
  const receipt = readCurrentReceipt(raw => acceptedReceipt(raw, 0, true));
  if (receipt === null) return null;
  return receipt === "legacy" ? { fingerprint: "legacy", activeCommit: null }
    : { fingerprint: createHash("sha256").update(receipt.bytes).digest("hex"), activeCommit: receipt.activeCommit };
}

/** Read-only launch evidence for the private initialize probe. It never
 * authorizes a SQL/native admission, even with a matching closed receipt. */
export function currentPrivateProbeRollout() {
  const receipt = readCurrentReceipt(raw => {
    const { record, bytes } = raw;
    const sha = (value: unknown, length: number): value is string =>
      typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
    if (!(record.version === 1 && ["draining", "contained", "backed_up", "verifying"].includes(record.phase as string)
      && typeof record.transactionId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.transactionId)
      && sha(record.candidateCommit, 40) && sha(record.previousCommit, 40)
      && record.candidateCommit !== record.previousCommit
      && sha(record.artifactSha256, 64) && sha(record.precontainmentManifestSha256, 64)
      && (["draining", "contained"].includes(record.phase as string)
        ? record.backupManifestSha256 === null : sha(record.backupManifestSha256, 64))
      && Array.isArray(record.roles) && record.roles.length > 0
      && record.roles.every((slot, index) => slot && typeof slot === "object" && !Array.isArray(slot)
        && Object.keys(slot).length === 2 && slot.databaseIndex === index
        && ["interactive", "discord", "slack", "shared", "health"].includes(slot.role))
      && record.activeCommit === null && record.acceptedAt === null && record.outcome === null
      && stillCurrent(raw))) return null;
    return { fingerprint: createHash("sha256").update(bytes).digest("hex"), transactionId: record.transactionId,
      // Before switching, the only permitted root is the untouched/restored
      // prior release. A candidate cannot acquire verification early.
      candidateCommit: record.phase === "verifying" ? record.candidateCommit : null, previousCommit: record.previousCommit };
  });
  return receipt === "legacy" ? null : receipt;
}

export function rolloutAllowsAdmission(): boolean {
  return readCurrentReceipt(raw => acceptedReceipt(raw, 0, false)) !== null;
}

/**
 * Evaluating this non-deterministic scalar INSIDE a write statement is the
 * serialization point: SQLite has acquired its write transaction before it
 * evaluates the value/WHERE expression, including nested deferred savepoints.
 * A check before the write could race the deployer's BEGIN IMMEDIATE idle
 * observation. Only durability evidence is cached; no admission decision or
 * persistent trigger is introduced here.
 */
/** A scan/launch hint, not admission authority. Keep the original legacy
 * marker closed until its existing exact-token release during compatibility.
 * A malformed marker is still present. The SQL scalar and trigger decide each
 * consequential write, including a race after this read. */
export function rolloutAllowsNativeDispatch(db: Database.Database): boolean {
  return rolloutAllowsAdmission() && !hasLegacyRolloutFence(db);
}

export function hasLegacyRolloutFence(db: Database.Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM settings WHERE key = ?").get(IDLE_UPGRADE_FENCE_KEY));
}

export class RolloutAdmissionError extends Error {
  constructor() { super("workspace_rollout_in_progress"); }
}

export function isRolloutAdmissionRefusal(error: unknown): boolean {
  return error instanceof RolloutAdmissionError || (error instanceof Error
    && "code" in error && error.code === "SQLITE_CONSTRAINT_TRIGGER"
    && error.message === "agent_bridge_idle_maintenance_deferred_busy");
}

export function registerRolloutAdmissionGate(db: Database.Database): void {
  db.function("bridge_admit", { directOnly: true }, (value) => {
    if (!rolloutAllowsAdmission()) throw new RolloutAdmissionError();
    return value;
  });
}

export function isAdmissionSetting(key: string): boolean {
  return key.startsWith("run-continuation:v1:") || key.startsWith("outward-queue-reservation:") || key.startsWith("run-ingress:execution-started:") || key.startsWith("busy_message_mode:");
}
