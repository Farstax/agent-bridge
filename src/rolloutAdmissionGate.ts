import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync } from "node:fs";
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
type ReceiptObservation = "legacy" | { activeCommit: string; bytes: Buffer } | null;

function readReceipt(parent: string, uid: number, launch = false): ReceiptObservation {
  let descriptor: number | undefined;
  let directoryDescriptor: number | undefined;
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
    const record = receipt as Record<string, unknown>;
    // A single accepted receipt is both the terminal record and admission
    // authority. Unknown/nonterminal phase or damaged evidence never opens it.
    if (!(record.version === 1 && record.phase === "accepted"
      && typeof record.transactionId === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(record.transactionId)
      && typeof record.activeCommit === "string" && /^[0-9a-f]{40}$/.test(record.activeCommit)
      && typeof record.acceptedAt === "string" && Number.isFinite(Date.parse(record.acceptedAt)))) return null;
    const acceptance = [directoryInfo.dev, directoryInfo.ino, info.dev, info.ino,
      record.transactionId, record.activeCommit, record.acceptedAt].join(":");
    const needsBarrier = durableAcceptance !== acceptance;
    if (needsBarrier) {
      // The release owner fsyncs the immutable receipt before rename. A
      // reader may see that rename before the owner fsyncs the directory
      // (or after it is killed). Make the name durable before admitting work.
      directoryDescriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const opened = fstatSync(directoryDescriptor, { bigint: true });
      if (!opened.isDirectory() || opened.dev !== directoryInfo.dev || opened.ino !== directoryInfo.ino
          || opened.uid !== BigInt(uid) || (opened.mode & 0o022n) !== 0n) return null;
      fsyncSync(directoryDescriptor);
    }
    if (needsBarrier || launch) {
      const current = lstatSync(receiptPath, { bigint: true });
      if (current.dev !== info.dev || current.ino !== info.ino) return null;
      if (needsBarrier) durableAcceptance = acceptance;
    }
    return { activeCommit: record.activeCommit, bytes: contents.subarray(0, offset) };
  } catch {
    return null;
  } finally {
    try {
      if (directoryDescriptor !== undefined) closeSync(directoryDescriptor);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }
}

export function receiptAllowsAdmission(parent: string, uid: number): boolean {
  return readReceipt(parent, uid) !== null;
}

function readCurrentReceipt(launch = false): ReceiptObservation {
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
    return etc.uid === 0 && (etc.mode & 0o022) === 0 ? readReceipt(RECEIPT_PARENT, 0, launch) : null;
  } catch {
    return null;
  }
}

/** A managed launcher may narrow, never grant, admission to the exact
 * accepted generation it observed before choosing runtime inputs. Hash only
 * for startup, not every SQLite admission. */
export function currentRolloutGeneration(): { fingerprint: string; activeCommit: string | null } | null {
  const receipt = readCurrentReceipt(true);
  if (receipt === null) return null;
  return receipt === "legacy" ? { fingerprint: "legacy", activeCommit: null }
    : { fingerprint: createHash("sha256").update(receipt.bytes).digest("hex"), activeCommit: receipt.activeCommit };
}

export function rolloutAllowsAdmission(): boolean {
  return readCurrentReceipt() !== null;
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
