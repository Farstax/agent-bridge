import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, open, readdir, rm, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { cleanOutputDir } from "../fileOutput.js";
import type { BridgeDb } from "../db.js";
import { OUTWARD_ACP_SURFACE } from "./recovery.js";

// Only agent-facing scratch delivery remains under /tmp. Accepted files and
// bounded availability records are owned by the interactive database's data root.
const LEGACY_ROOT = "/tmp/bridge-out";
const MANIFEST = ".desk-artifacts.json";
const artifactFile = (id: string): string => `.artifact-${id}`;
const RETENTION_MARKER = ".delivery-retained.json";
export const DESK_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const LEGACY_RETENTION_MS = 24 * 60 * 60 * 1000;
// Keep metadata-only unavailable entries for another seven days, bounded by
// count as well as age; old clients still enforce the recorded expiresAt.
const MAX_UNAVAILABLE_RECORDS = 1024;
const MAX_FILES = 8;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_CONVERSATION_RETAINED_BYTES = 64 * 1024 * 1024;
const MAX_GUEST_RETAINED_BYTES = 96 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown",
  ".markdown": "text/markdown", ".csv": "text/csv", ".json": "application/json",
  ".xml": "application/xml", ".yaml": "text/yaml", ".yml": "text/yaml",
  ".toml": "application/toml", ".log": "text/plain",
  ".js": "text/plain", ".jsx": "text/plain", ".ts": "text/plain",
  ".tsx": "text/plain", ".py": "text/plain", ".go": "text/plain",
  ".rs": "text/plain", ".java": "text/plain", ".c": "text/plain",
  ".h": "text/plain", ".cpp": "text/plain", ".sh": "text/plain",
  ".sql": "text/plain", ".html": "text/plain", ".css": "text/plain",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword", ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
};

export interface DeskArtifact {
  id: string;
  runId: string;
  turnIndex: number;
  name: string;
  mimeType: string;
  size: number;
  expiresAt: string;
  availability?: "expired" | "evicted";
}

type Manifest = {
  conversationId: string;
  runId: string;
  expiresAt: string;
  /** New manifests are private until their exact Run has durably settled. */
  published?: boolean;
  artifacts: DeskArtifact[];
};
type Stored = { dir: string; data: Manifest; legacy: boolean };
type Entry = { stored: Stored; artifact: DeskArtifact };

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const commitName = (conversationId: string, runId: string) => `${hash(conversationId)}-${hash(runId)}`;
const isOpaque = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

function safeName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value !== "." && value !== ".." && value === basename(value)
    && !/[\\/\x00-\x1f\x7f]/.test(value) && value.length <= 160;
}

function ownedDirectory(dir: string, forbiddenMode = 0o077): boolean {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & forbiddenMode) === 0
      && realpathSync(dir) === dir;
  } catch { return false; }
}

function durableRoot(db: BridgeDb, create = false): string | null {
  // Never let in-memory fixture databases select a working-directory store.
  if (db.raw.memory) return null;
  const database = realpathSync(resolve(db.raw.name));
  // Platform's workspace migration already carries the workspace-owned data
  // directory. Keep delivery bytes inside it, never under a release or /tmp.
  const data = join(dirname(database), "data");
  if (create) {
    try { mkdirSync(data, { mode: 0o700 }); }
    catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  }
  if (!ownedDirectory(data, 0o022)) {
    if (create) throw new Error("unsafe Desk artifact data directory");
    return null;
  }
  const dir = join(data, basename(database) + ".desk-artifacts");
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  }
  if (ownedDirectory(dir)) return dir;
  if (create) throw new Error("unsafe Desk artifact data directory");
  return null;
}

export function deskArtifactDirectory(db: BridgeDb, conversationId: string, runId: string): string {
  const root = durableRoot(db, true);
  if (!root) throw new Error("Desk artifact retention requires a persistent interactive database");
  return join(root, commitName(conversationId, runId));
}

function readOwnedJson(file: string): unknown {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 64 * 1024) throw new Error("unsafe Desk artifact manifest");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function readManifest(dir: string, legacy: boolean): Stored | null {
  if (!ownedDirectory(dir)) return null;
  try {
    const data = readOwnedJson(join(dir, MANIFEST)) as Manifest;
    if (typeof data.conversationId !== "string" || !data.conversationId || typeof data.runId !== "string" || !data.runId
      || typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt)) || !Array.isArray(data.artifacts) || data.artifacts.length > MAX_FILES
      || (legacy ? !basename(dir).endsWith(`-${data.conversationId}-${data.runId}`) : basename(dir) !== commitName(data.conversationId, data.runId))
      || (!legacy && typeof data.published !== "boolean")
      || (legacy && (readOwnedJson(join(dir, RETENTION_MARKER)) as { expiresAt?: unknown }).expiresAt !== data.expiresAt)
      || data.artifacts.some(item => !isOpaque(item.id) || !safeName(item.name) || item.runId !== data.runId
        || !Number.isSafeInteger(item.turnIndex) || item.turnIndex < 0 || typeof item.mimeType !== "string"
        || MIME[extname(item.name).toLowerCase()] !== item.mimeType
        || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_BYTES
        || item.expiresAt !== data.expiresAt
        || (item.availability !== undefined && item.availability !== "expired" && item.availability !== "evicted"))
      || data.artifacts.reduce((total, item) => total + item.size, 0) > MAX_TOTAL_BYTES
      || new Set(data.artifacts.map(item => item.id)).size !== data.artifacts.length) return null;
    return { dir, data, legacy };
  } catch { return null; }
}

function writeManifest(stored: Stored): void {
  const pending = join(stored.dir, `${MANIFEST}.${randomUUID()}.tmp`);
  try {
    writeFileSync(pending, JSON.stringify(stored.data), { mode: 0o600, flag: "wx" });
    renameSync(pending, join(stored.dir, MANIFEST));
  } finally { rmSync(pending, { force: true }); }
}

function pendingManifestName(name: string): boolean {
  return name.startsWith(MANIFEST + ".") && name.endsWith(".tmp")
    && isOpaque(name.slice(MANIFEST.length + 1, -4));
}

/** The only invalid-manifest state safe to reclaim: the owner's interrupted
 * first atomic write, with no committed manifest or artifact bytes. */
function initialManifestTemps(dir: string): string[] | null {
  if (!ownedDirectory(dir)) return null;
  try {
    const files = readdirSync(dir);
    return files.every(name => {
      if (!pendingManifestName(name)) return false;
      const stat = lstatSync(join(dir, name));
      return stat.isFile() && stat.uid === process.getuid?.();
    }) ? files : null;
  } catch { return null; }
}

function sweepUninitializedDirs(db: BridgeDb, now: number, known: ReadonlySet<string>): boolean {
  const root = durableRoot(db);
  if (!root) return false;
  let unknownBytes = false;
  const active = new Set(db.listRunningRuns(OUTWARD_ACP_SURFACE).map(run => commitName(run.chat_id, run.run_id)));
  for (const item of readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^[0-9a-f]{64}-[0-9a-f]{64}$/.test(item.name)) continue;
    const dir = join(root, item.name);
    if (known.has(dir)) continue;
    if (!ownedDirectory(dir)) { unknownBytes = true; continue; }
    const temps = initialManifestTemps(dir);
    if (!temps) {
      // No authority to delete a malformed committed manifest. Tiny
      // metadata-only remnants don't hide artifact bytes; anything else
      // makes hard byte-cap accounting unprovable.
      try {
        if (readdirSync(dir).some(name => {
          if (name !== MANIFEST && !pendingManifestName(name)) return true;
          const stat = lstatSync(join(dir, name));
          return !stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 64 * 1024;
        })) unknownBytes = true;
      } catch { unknownBytes = true; }
      continue;
    }
    if (active.has(item.name) || lstatSync(dir).mtimeMs > now - LEGACY_RETENTION_MS) continue;
    for (const name of temps) unlinkSync(join(dir, name));
    // Nonrecursive: a newly created file must prevent removal.
    try { rmdirSync(dir); }
    catch (error) { if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "ENOENT") throw error; }
  }
  return unknownBytes;
}

function entries(db: BridgeDb, conversationIds?: readonly string[]): Stored[] {
  const result: Stored[] = [];
  const selected = conversationIds ? new Set(conversationIds) : null;
  const hashes = conversationIds?.map(id => hash(id) + "-");
  const legacyMarkers = conversationIds?.map(id => `-${id}-`);
  const root = durableRoot(db);
  for (const [base, legacy] of [[root, false], [LEGACY_ROOT, true]] as const) {
    if (!base) continue;
    let dirs;
    try { dirs = readdirSync(base, { withFileTypes: true }); }
    catch (error) { if (errorCode(error) === "ENOENT" || (legacy && errorCode(error) === "EACCES")) continue; throw error; }
    for (const dir of dirs) {
      if (!dir.isDirectory() || (!legacy && !/^[0-9a-f]{64}-[0-9a-f]{64}$/.test(dir.name))) continue;
      if (legacy ? legacyMarkers && !legacyMarkers.some(marker => dir.name.includes(marker))
        : hashes && !hashes.some(prefix => dir.name.startsWith(prefix))) continue;
      const stored = readManifest(join(base, dir.name), legacy);
      if (stored && (!selected || selected.has(stored.data.conversationId))) result.push(stored);
    }
  }
  return result;
}

function exactRun(db: BridgeDb, data: Pick<Manifest, "conversationId" | "runId">) {
  const run = db.getRun(data.runId);
  return run?.surface_identity === OUTWARD_ACP_SURFACE && run.chat_id === data.conversationId ? run : null;
}

function available(item: DeskArtifact, now: number): DeskArtifact {
  if (item.availability) return item;
  return Date.parse(item.expiresAt) <= now ? { ...item, availability: "expired" } : item;
}

async function readBounded(handle: FileHandle, size: number): Promise<Buffer | null> {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
    if (!bytesRead) return null;
    offset += bytesRead;
  }
  return (await handle.stat()).size === size ? buffer : null;
}

function removeBytes(stored: Stored, item: DeskArtifact): void {
  const file = join(stored.dir, artifactFile(item.id));
  try { unlinkSync(file); }
  catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    if (stored.legacy) {
      try { unlinkSync(join(stored.dir, item.name)); }
      catch (legacyError) { if (errorCode(legacyError) !== "ENOENT") throw legacyError; }
    }
  }
}

function markUnavailable(entry: Entry, availability: "expired" | "evicted"): void {
  const { stored, artifact } = entry;
  const next = { ...artifact, availability };
  stored.data.artifacts = stored.data.artifacts.map(item => item.id === artifact.id ? next : item);
  // Publish the reason before deleting bytes. An interrupted deletion is
  // retried by the same expiry owner, but clients never see unavailable bytes.
  writeManifest(stored);
  entry.artifact = next;
  removeBytes(stored, next);
}

const orderedAge = ({ stored, artifact }: Entry) =>
  Date.parse(artifact.expiresAt) - (stored.legacy ? LEGACY_RETENTION_MS : DESK_ARTIFACT_RETENTION_MS);
const compareAge = (a: Entry, b: Entry) => orderedAge(a) - orderedAge(b)
  || a.artifact.turnIndex - b.artifact.turnIndex || a.artifact.name.localeCompare(b.artifact.name) || a.artifact.id.localeCompare(b.artifact.id);

/** Called only under the existing interactive DB write lock; no large file copy
 * or provider work occurs in this section. New pending bytes do not displace
 * completed deliverables until the Run's durable terminal status is done. */
function sweepAndPublish(db: BridgeDb, now: number): void {
  const all = entries(db);
  const unknownBytes = sweepUninitializedDirs(db, now, new Set(all.map(stored => stored.dir)));
  for (const stored of all) {
    if (stored.legacy) continue; // old /tmp expiry remains with fileOutput
    const run = exactRun(db, stored.data);
    if (run?.status === "running") continue;
    if (!run || run.status !== "done" || stored.data.artifacts.length === 0) {
      // A pending unknown/rejected/cancelled Run has no delivery authority.
      rmSync(stored.dir, { recursive: true, force: true });
      stored.data.artifacts = [];
      continue;
    }
    // A crash during copy or atomic manifest replacement can leave only
    // exact opaque files not referenced by this terminal Run's manifest.
    for (const name of readdirSync(stored.dir)) {
      if (name.startsWith(".artifact-") && isOpaque(name.slice(".artifact-".length))
        && !stored.data.artifacts.some(item => artifactFile(item.id) === name)) unlinkSync(join(stored.dir, name));
      else if (pendingManifestName(name)) unlinkSync(join(stored.dir, name));
    }
    for (const artifact of [...stored.data.artifacts]) {
      const state = available(artifact, now).availability;
      if (!state) continue;
      if (artifact.availability) removeBytes(stored, artifact);
      else markUnavailable({ stored, artifact }, state);
    }
  }

  // Each pending candidate already belongs to a completed Run. A crash after
  // settlement (or partial promotion) is recovered by the same owner on the
  // next read or maintenance; no event-replay or second Run is necessary.
  const pending = all.filter(stored => !stored.legacy && !stored.data.published
    && stored.data.artifacts.length && exactRun(db, stored.data)?.status === "done")
    .sort((a, b) => Date.parse(a.data.expiresAt) - Date.parse(b.data.expiresAt) || a.dir.localeCompare(b.dir));
  for (const candidate of unknownBytes ? [] : pending) {
    const live = all.filter(stored => (stored.legacy && exactRun(db, stored.data)) || stored.data.published || stored === candidate)
      .flatMap(stored => stored.data.artifacts.map(artifact => ({ stored, artifact })))
      .filter(entry => !available(entry.artifact, now).availability).sort(compareAge);
    const canEvict = (entry: Entry) => exactRun(db, entry.stored.data)?.status === "done";
    const bytes = (list: Entry[]) => list.reduce((sum, entry) => sum + entry.artifact.size, 0);
    const evictUntil = (scope: (entry: Entry) => boolean, cap: number) => {
      while (bytes(live.filter(scope)) > cap) {
        const victim = live.find(entry => scope(entry) && canEvict(entry));
        if (!victim) throw new Error("Desk artifact cap cannot be safely reclaimed");
        markUnavailable(victim, "evicted");
        live.splice(live.indexOf(victim), 1);
      }
    };
    evictUntil(entry => entry.stored.data.conversationId === candidate.data.conversationId, MAX_CONVERSATION_RETAINED_BYTES);
    evictUntil(() => true, MAX_GUEST_RETAINED_BYTES);
    candidate.data.published = true;
    writeManifest(candidate);
  }

  const unavailable = all.filter(stored => !stored.legacy && stored.data.artifacts.length)
    .flatMap(stored => stored.data.artifacts.filter(item => item.availability).map(artifact => ({ stored, artifact })))
    .sort(compareAge);
  const excess = Math.max(0, unavailable.length - MAX_UNAVAILABLE_RECORDS);
  const changed = new Set<Stored>();
  for (const [index, { stored, artifact }] of unavailable.entries()) {
    if (index >= excess && Date.parse(artifact.expiresAt) + DESK_ARTIFACT_RETENTION_MS > now) continue;
    stored.data.artifacts = stored.data.artifacts.filter(item => item.id !== artifact.id);
    changed.add(stored);
  }
  for (const stored of changed) {
    if (stored.data.artifacts.length) writeManifest(stored);
    else rmSync(stored.dir, { recursive: true, force: true });
  }
  if (unknownBytes) throw new Error("Desk artifact cap unavailable: unverified durable artifact bytes");
}

export function cleanupExpiredDeskArtifacts(db: BridgeDb, now = Date.now()): void {
  if (durableRoot(db)) db.runInTransaction(() => sweepAndPublish(db, now));
}

/** Common readback is read-only; only a durably completed, unpromoted Run
 * triggers recovery publication. */
function readableEntries(db: BridgeDb, conversationIds: readonly string[], now: number): Stored[] {
  let found = entries(db, conversationIds);
  if (found.some(stored => !stored.legacy && !stored.data.published
      && exactRun(db, stored.data)?.status === "done")) {
    // Deferred publication fails closed: unpublished files stay private,
    // but a cap/accounting failure must not fail Workstream or history reads.
    try { cleanupExpiredDeskArtifacts(db, now); }
    catch { console.warn("[acp:outward] Desk artifact publication deferred"); }
    found = entries(db, conversationIds);
  }
  return found.filter(stored => (stored.legacy || stored.data.published) && exactRun(db, stored.data)?.status === "done");
}

/** Stage bounded supported output outside the temporary tree. The exact Run's
 * completed DB status is the sole permission to publish it. */
export async function retainDeskArtifacts(
  outDir: string, conversationId: string, runId: string, turnIndex: number, db: BridgeDb, now = Date.now(),
): Promise<{ retained: number; discarded: number }> {
  if (!ownedDirectory(outDir) || dirname(outDir) !== LEGACY_ROOT || !basename(outDir).endsWith(`-${conversationId}-${runId}`))
    throw new Error("unsafe Desk Run output directory");
  const sourceEntries = await readdir(outDir, { withFileTypes: true });
  if (sourceEntries.length === 0) {
    const root = durableRoot(db);
    const previous = root && readManifest(join(root, commitName(conversationId, runId)), false);
    await cleanOutputDir(outDir);
    return { retained: previous ? previous.data.artifacts.length : 0, discarded: 0 };
  }
  // Settle earlier completed private stages (or detect unprovable disk
  // accounting) before admitting another Run's bytes. Ordinary text-only
  // Runs never acquire this write lock.
  if (exactRun(db, { conversationId, runId })) cleanupExpiredDeskArtifacts(db, now);
  const dir = deskArtifactDirectory(db, conversationId, runId);
  let created = true;
  try { await mkdir(dir, { mode: 0o700 }); }
  catch (error) { if (errorCode(error) !== "EEXIST") throw error; created = false; }
  if (!ownedDirectory(dir)) throw new Error("unsafe Desk artifact Run directory");
  const previous = readManifest(dir, false);
  if (!created && !previous) {
    // A previous owner may have died between mkdir and first manifest
    // commit. Only the exact live Run and an empty/temporary-only directory
    // allow recovering this first write.
    const temps = exactRun(db, { conversationId, runId })?.status === "running" ? initialManifestTemps(dir) : null;
    if (!temps) throw new Error("Desk artifact Run manifest is unavailable");
    for (const name of temps) unlinkSync(join(dir, name));
  }
  const legacy = exactRun(db, { conversationId, runId })?.status === "done" ? readManifest(outDir, true) : null;
  const old = previous?.data.artifacts ?? [];
  const previousLegacy = legacy?.data.artifacts ?? [];
  const expiresAt = previous?.data.expiresAt ?? new Date(now + DESK_ARTIFACT_RETENTION_MS).toISOString();
  const data: Manifest = { conversationId, runId, expiresAt, published: false, artifacts: [...old] };
  const stored = { dir, data, legacy: false };
  if (!previous) {
    try { writeManifest(stored); } // recovery can identify interrupted copy ownership
    catch (error) { if (created) rmSync(dir, { recursive: true, force: true }); throw error; }
  }
  for (const entry of await readdir(dir)) {
    if (entry.startsWith(".artifact-") && isOpaque(entry.slice(".artifact-".length))
      && !old.some(item => artifactFile(item.id) === entry)) {
      await unlink(join(dir, entry)); // exact Run's interrupted, unpublished additions
    }
  }
  const additions: DeskArtifact[] = [];
  let total = [...old, ...previousLegacy].reduce((sum, item) => sum + item.size, 0);
  let discarded = 0;
  try {
    for (const entry of sourceEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === MANIFEST || entry.name === RETENTION_MARKER
        || previousLegacy.some(item => artifactFile(item.id) === entry.name)) continue;
      const legacyByName = previousLegacy.find(item => item.name === entry.name);
      if (legacyByName) {
        // Older manifests had bytes under the original name, not an ID.
        try { lstatSync(join(outDir, artifactFile(legacyByName.id))); }
        catch (error) { if (errorCode(error) === "ENOENT") continue; throw error; }
      }
      const source = join(outDir, entry.name);
      const mimeType = MIME[extname(entry.name).toLowerCase()];
      if (!entry.isFile() || !safeName(entry.name) || !mimeType || old.length + previousLegacy.length + additions.length >= MAX_FILES) {
        discarded++;
        await rm(source, { recursive: true, force: true });
        continue;
      }
      const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      if (!handle) { discarded++; await unlink(source).catch(() => undefined); continue; }
      let bytes: Buffer | null = null;
      try {
        const stat = await handle.stat();
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_BYTES && total + stat.size <= MAX_TOTAL_BYTES) {
          // Read a bounded descriptor, not a provider-controlled path; a
          // growing file must never exceed the admitted byte limit.
          bytes = await readBounded(handle, stat.size);
        }
      } finally { await handle.close(); }
      if (!bytes) { discarded++; await unlink(source).catch(() => undefined); continue; }
      const artifact = { id: randomUUID(), runId, turnIndex, name: entry.name, mimeType, size: bytes.length, expiresAt };
      additions.push(artifact);
      await writeFile(join(dir, artifactFile(artifact.id)), bytes, { flag: "wx", mode: 0o600 });
      total += bytes.length;
    }
    if (!old.length && !additions.length) {
      rmSync(dir, { recursive: true, force: true });
    } else if (additions.length) {
      data.artifacts.push(...additions);
      writeManifest(stored);
    }
  } catch (error) {
    for (const item of additions) await unlink(join(dir, artifactFile(item.id))).catch(() => undefined);
    if (!previous) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  // Preserve existing legacy manifests and their original expiry; no backfill.
  try {
    if (!legacy) await cleanOutputDir(outDir);
    else for (const item of additions) await unlink(join(outDir, item.name));
  } catch { console.warn("[acp:outward] temporary Desk output cleanup deferred"); }
  return { retained: previousLegacy.length + old.length + additions.length, discarded };
}

/** Exact Run evidence for the existing terminal transaction, not public readback. */
export function stagedDeskRunArtifacts(conversationId: string, runId: string, db: BridgeDb): DeskArtifact[] {
  const root = durableRoot(db);
  const stored = root && readManifest(join(root, commitName(conversationId, runId)), false);
  return stored ? stored.data.artifacts.filter(item => !available(item, Date.now()).availability) : [];
}

export async function listDeskArtifactsMany(conversationIds: readonly string[], db: BridgeDb, now = Date.now()): Promise<Map<string, DeskArtifact[]>> {
  const result = new Map<string, DeskArtifact[]>();
  if (!conversationIds.length) return result;
  for (const { data } of readableEntries(db, conversationIds, now)) {
    const current = result.get(data.conversationId) ?? [];
    current.push(...data.artifacts.map(item => available(item, now)));
    result.set(data.conversationId, current);
  }
  return result;
}

export async function listDeskArtifacts(conversationId: string, db: BridgeDb, now = Date.now()): Promise<DeskArtifact[]> {
  return (await listDeskArtifactsMany([conversationId], db, now)).get(conversationId)
    ?.sort((a, b) => a.turnIndex - b.turnIndex || a.name.localeCompare(b.name)) ?? [];
}

type ArtifactRead =
  | { status: "found"; artifact: DeskArtifact; base64: string }
  | { status: "expired" | "evicted"; artifact: DeskArtifact }
  | { status: "not_found" };

/** Read an opaque ID from the server-resolved, completed conversation. */
export async function readDeskArtifact(conversationId: string, id: string, db: BridgeDb, nowMs?: number): Promise<ArtifactRead> {
  if (!isOpaque(id)) return { status: "not_found" };
  const now = nowMs ?? Date.now();
  for (const stored of readableEntries(db, [conversationId], now)) {
    const record = stored.data.artifacts.find(item => item.id === id);
    if (!record) continue;
    const artifact = available(record, now);
    if (artifact.availability) return { status: artifact.availability, artifact };
    let handle;
    try {
      handle = await open(join(stored.dir, artifactFile(id)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (stored.legacy && errorCode(error) === "ENOENT") {
        handle = await open(join(stored.dir, artifact.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      }
    }
    const latestRecord = () => {
      const latest = readManifest(stored.dir, stored.legacy);
      if (!latest || (!latest.legacy && !latest.data.published) || latest.data.conversationId !== conversationId
        || latest.data.runId !== artifact.runId || exactRun(db, latest.data)?.status !== "done") return null;
      const item = latest.data.artifacts.find(entry => entry.id === id);
      return item ? available(item, nowMs ?? Date.now()) : null;
    };
    if (!handle) {
      // The concurrent cap owner writes the tombstone before unlink.
      const latest = latestRecord();
      if (latest?.availability) return { status: latest.availability, artifact: latest };
      return { status: "not_found" };
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== artifact.size || stat.size > MAX_BYTES) return { status: "not_found" };
      const bytes = await readBounded(handle, artifact.size);
      if (!bytes) return { status: "not_found" };
      // An unlinked inode remains readable through an already-open fd. The
      // final current manifest and Run, not the old descriptor, authorize
      // delivery after a concurrent eviction, expiry or removal.
      const latest = latestRecord();
      if (!latest || latest.size !== artifact.size || latest.name !== artifact.name || latest.mimeType !== artifact.mimeType)
        return { status: "not_found" };
      if (latest.availability) return { status: latest.availability, artifact: latest };
      return { status: "found", artifact: latest, base64: bytes.toString("base64") };
    } finally { await handle.close(); }
  }
  return { status: "not_found" };
}

/** Reclaim staged output if durable Run settlement rejects/cancels it. */
export async function discardDeskRunArtifacts(conversationId: string, runId: string, db: BridgeDb): Promise<void> {
  db.runInTransaction(() => {
    if (exactRun(db, { conversationId, runId })?.status === "done") return;
    for (const { dir, data } of entries(db, [conversationId])) {
      if (data.runId === runId) rmSync(dir, { recursive: true, force: true });
    }
  });
}
