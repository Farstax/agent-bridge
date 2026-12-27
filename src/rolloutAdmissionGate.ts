import type Database from "better-sqlite3";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** Temporary dual-fence compatibility. Remove this marker read and legacy
 * classifier with the old trigger owner after the proven rollback floor. */
export const IDLE_UPGRADE_FENCE_KEY = "agent-bridge:idle-maintenance:v1";
const RECEIPT_PARENT = "/etc/agent-bridge";
const RECEIPT_DIRECTORY = "rollout-transaction";
const RECEIPT_FILE = "receipt.json";
const MAX_RECEIPT_BYTES = 16_384;

function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function trustedDirectory(path: string, uid: number): boolean {
  const info = lstatSync(path);
  return info.isDirectory() && info.uid === uid && (info.mode & 0o022) === 0;
}

/**
 * The root release owner creates the dedicated directory durably at the first
 * managed transaction and never removes it. Its absence is legacy standalone
 * compatibility; absence of the receipt inside an existing directory is NOT.
 * Open the currently published inode, not a cached receipt or a symlink.
 * The caller supplies the trusted anchor only for isolated filesystem tests;
 * the deployed reader below uses fixed, root-owned paths.
 */
export function receiptAllowsAdmission(parent: string, uid: number): boolean {
  let descriptor: number | undefined;
  try {
    try {
      if (!trustedDirectory(parent, uid)) return false;
    } catch (error) {
      return absent(error);
    }
    const directory = join(parent, RECEIPT_DIRECTORY);
    try {
      if (!trustedDirectory(directory, uid)) return false;
    } catch (error) {
      return absent(error);
    }
    descriptor = openSync(join(directory, RECEIPT_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o022) !== 0 || info.nlink !== 1 ||
        info.size <= 0 || info.size > MAX_RECEIPT_BYTES) return false;
    const contents = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < contents.length) {
      const bytes = readSync(descriptor, contents, offset, contents.length - offset, offset);
      if (bytes === 0) break;
      offset += bytes;
    }
    if (offset !== info.size) return false;
    const receipt: unknown = JSON.parse(contents.subarray(0, offset).toString("utf8"));
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
    const record = receipt as Record<string, unknown>;
    // A single accepted receipt is both the terminal record and admission
    // authority. Unknown/nonterminal phase or damaged evidence never opens it.
    return record.version === 1 && record.phase === "accepted"
      && typeof record.transactionId === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(record.transactionId)
      && typeof record.activeCommit === "string" && /^[0-9a-f]{40}$/.test(record.activeCommit)
      && typeof record.acceptedAt === "string" && Number.isFinite(Date.parse(record.acceptedAt));
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function rolloutAllowsAdmission(): boolean {
  // Neither an environment variable nor a workspace DB can change this path.
  try {
    const etc = lstatSync("/etc");
    if (!etc.isDirectory() || (etc.mode & 0o022) !== 0) return false;
    try { lstatSync(RECEIPT_PARENT); }
    catch (error) {
      // A standalone installation has no managed control directory. This
      // also permits isolated, non-root test/container filesystems. Existing
      // managed directories always require the trusted root-owned chain.
      return absent(error);
    }
    return etc.uid === 0 && (etc.mode & 0o022) === 0 && receiptAllowsAdmission(RECEIPT_PARENT, 0);
  } catch {
    return false;
  }
}

/**
 * Evaluating this non-deterministic scalar INSIDE a write statement is the
 * serialization point: SQLite has acquired its write transaction before it
 * evaluates the value/WHERE expression, including nested deferred savepoints.
 * A check before the write could race the deployer's BEGIN IMMEDIATE idle
 * observation. No receipt cache or persistent trigger is introduced here.
 */
/** A scan/launch hint, not admission authority. Keep the original legacy
 * marker closed until its existing exact-token release during compatibility.
 * A malformed marker is still present. The SQL scalar and trigger decide each
 * consequential write, including a race after this read. */
export function rolloutAllowsNativeDispatch(db: Database.Database): boolean {
  return rolloutAllowsAdmission() &&
    !db.prepare("SELECT 1 FROM settings WHERE key = ?").get(IDLE_UPGRADE_FENCE_KEY);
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
  return key.startsWith("run-continuation:v1:") || key.startsWith("outward-queue-reservation:") || key.startsWith("run-ingress:execution-started:");
}
