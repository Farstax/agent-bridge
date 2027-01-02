import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const installRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function readManifest(root: string) {
  try {
    return JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as {
      commit?: unknown;
      schema_version?: unknown;
      files?: unknown;
      release?: { tag?: unknown; compatibility_version?: unknown };
    } | null;
  } catch {
    return null;
  }
}

function manifestCommit(value: unknown): string | null {
  const commit = typeof value === "string" ? value.trim() : "";
  return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}

export function releaseManifestCommit(root: string): string | null {
  return manifestCommit(readManifest(root)?.commit);
}

/** Only report the identity of the artifact containing this runtime, not the active workspace. */
export function readInstalledReleaseIdentity(root = installRoot, managedEntry?: string) {
  return readIdentity(root, managedEntry, 0);
}

function readIdentity(root: string, managedEntry: string | undefined, trustedUid: number) {
  // A managed launch additionally proves the actual loaded entry against the
  // root-owned artifact. Ordinary public identity reporting stays unchanged.
  if (managedEntry && !trustedManagedFiles(root, managedEntry, trustedUid)) return null;
  const manifest = readManifest(root);
  if (managedEntry && !manifestBindsEntry(root, managedEntry, manifest)) return null;
  const commit = manifestCommit(manifest?.commit);
  const tag = typeof manifest?.release?.tag === "string" ? manifest.release.tag : "";
  const tagParts = /^release-(\d{4})\.(\d{2})\.(\d{2})-([1-9]\d{0,15})$/.exec(tag);
  if (!commit || !tagParts) return null;
  const version = `${Number(tagParts[1])}.${Number(tagParts[2])}.${Number(tagParts[3])}-${tagParts[4]}`;
  if (manifest?.release?.compatibility_version !== version) return null;
  try {
    const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown } | null;
    return metadata?.version === version ? { tag, commit, version } : null;
  } catch {
    return null;
  }
}


/** @internal Exercise actual manifest/entry proof in a disposable non-root fixture. */
export function readInstalledReleaseIdentityForTest(root: string, entry: string, fixtureUid: number) {
  return readIdentity(root, entry, fixtureUid);
}

function trustedManagedFiles(root: string, entry: string, trustedUid: number): boolean {
  try {
    const name = relative(root, entry);
    if (!["src/acpServer/stdio.ts", "dist/acpServer/stdio.js"].includes(name) || realpathSync(entry) !== entry) return false;
    for (const path of [root, dirname(dirname(entry)), dirname(entry)]) {
      const info = lstatSync(path);
      if (!info.isDirectory() || info.uid !== trustedUid || (info.mode & 0o022) !== 0) return false;
    }
    for (const path of [entry, join(root, "manifest.json"), join(root, "package.json")]) {
      const info = lstatSync(path);
      if (!info.isFile() || info.uid !== trustedUid || (info.mode & 0o022) !== 0) return false;
    }
    return true;
  } catch { return false; }
}

function manifestBindsEntry(root: string, entry: string, manifest: ReturnType<typeof readManifest>): boolean {
  try {
    if (manifest?.schema_version !== 1 || !Array.isArray(manifest.files)) return false;
    const records = manifest.files.filter((record) => record?.path === relative(root, entry));
    if (records.length !== 1 || (records[0].type !== undefined && records[0].type !== "file")) return false;
    const bytes = readFileSync(entry);
    return records[0].size === bytes.length && records[0].sha256 === createHash("sha256").update(bytes).digest("hex");
  } catch { return false; }
}
