import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const installRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function readManifest(root: string) {
  try {
    return JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as {
      commit?: unknown;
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
export function readInstalledReleaseIdentity(root = installRoot) {
  const manifest = readManifest(root);
  const commit = manifestCommit(manifest?.commit);
  const tag = manifest?.release?.tag;
  const version = manifest?.release?.compatibility_version;
  if (!commit || typeof tag !== "string" || !/^release-\d{4}\.\d{2}\.\d{2}-[1-9]\d{0,15}$/.test(tag) ||
      typeof version !== "string" || !/^\d{4}\.\d{1,2}\.\d{1,2}-[1-9]\d{0,15}$/.test(version)) return null;
  try {
    const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown } | null;
    return metadata?.version === version ? { tag, commit, version } : null;
  } catch {
    return null;
  }
}
