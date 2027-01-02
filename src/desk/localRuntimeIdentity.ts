import { lstatSync, readlinkSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { currentRolloutGeneration } from "../rolloutAdmissionGate.js";
import { readInstalledReleaseIdentity } from "../releaseIdentity.js";
import { currentLocalDeskAcpSocketIdentity, sameLocalAcpSocketIdentity, type LocalAcpSocketIdentity } from "./localAcpTransport.js";

const RELEASE_ROOT = "/opt/agent-bridge/releases";
const ACP_ENTRY = "dist/acpServer/stdio.js";
type ReleaseIdentity = NonNullable<ReturnType<typeof readInstalledReleaseIdentity>>;
type Identity = readonly [bigint, bigint, bigint, bigint, bigint, bigint | null, bigint | null];
type Snapshot = {
  readonly commit: string;
  readonly files: readonly Identity[];
  readonly socketIdentity: LocalAcpSocketIdentity;
};
type VerifiedSnapshot = Snapshot & { readonly releaseIdentity: Readonly<ReleaseIdentity> };
const capturedSnapshot = Symbol("local Desk runtime snapshot");

export interface LocalDeskRuntimeIdentity {
  readonly releaseIdentity: Readonly<ReleaseIdentity>;
  readonly socketIdentity: LocalAcpSocketIdentity;
  readonly [capturedSnapshot]: VerifiedSnapshot;
}

type FileStat = Pick<BigIntStats, "dev" | "ino" | "uid" | "gid" | "mode" | "ctimeNs" | "size" | "isDirectory" | "isFile" | "isSymbolicLink">;
interface RuntimeInputs {
  releaseRoot: string;
  trustRoot: string;
  trustedUid: number;
  readStat(path: string): FileStat;
  readLink(path: string): string;
  readRelease(root: string, entry: string): ReleaseIdentity | null;
  readGeneration(): ReturnType<typeof currentRolloutGeneration>;
  readSocket(): LocalAcpSocketIdentity | null;
}

function sameSnapshot(expected: Snapshot, actual: Snapshot): boolean {
  return expected.commit === actual.commit
    && expected.files.length === actual.files.length
    && expected.files.every((row, i) => row.every((value, j) => value === actual.files[i][j]))
    && sameLocalAcpSocketIdentity(expected.socketIdentity, actual.socketIdentity);
}

function inspectRuntime(inputs: RuntimeInputs): Snapshot {
  const generation = inputs.readGeneration();
  if (generation?.fingerprint !== "legacy" || generation.activeCommit !== null) throw new Error();
  const { releaseRoot, trustRoot, trustedUid, readStat, readLink } = inputs;
  if (!isAbsolute(releaseRoot) || normalize(releaseRoot) !== releaseRoot || !isAbsolute(trustRoot) || normalize(trustRoot) !== trustRoot) throw new Error();
  const ancestors: string[] = [];
  for (let directory = releaseRoot; ; directory = dirname(directory)) {
    ancestors.unshift(directory);
    if (directory === trustRoot) break;
    if (dirname(directory) === directory) throw new Error();
  }
  const files: Identity[] = [];
  function entryIdentity(path: string, kind: "directory" | "file" | "link", immutable: boolean): Identity {
    const stat = readStat(path);
    if (stat.uid !== BigInt(trustedUid) || (kind === "directory" ? !stat.isDirectory()
      : kind === "file" ? !stat.isFile() : !stat.isSymbolicLink())) throw new Error();
    // Symlink permission bits are not meaningful. Its fixed parent and owner
    // are authoritative. Immutable release directories/files must not be writable.
    if (kind !== "link" && (stat.mode & (immutable ? 0o222n : 0o022n)) !== 0n) throw new Error();
    // Mutable ancestor ctime changes when the deployer stages a sibling tree.
    // Don't retire the active runtime for that. The link and immutable target
    // keep exact ctime/size to detect replacement even if an inode is reused.
    return Object.freeze([stat.dev, stat.ino, stat.uid, stat.gid, stat.mode,
      immutable || kind === "link" ? stat.ctimeNs : null,
      immutable || kind === "link" ? stat.size : null]);
  }
  for (const directory of ancestors) files.push(entryIdentity(directory, "directory", false));
  const pointer = join(releaseRoot, "current");
  const pointerIdentity = entryIdentity(pointer, "link", false);
  files.push(pointerIdentity);
  const commit = readLink(pointer);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(); // relative immutable target only
  const root = join(releaseRoot, commit);
  for (const directory of [root, join(root, "dist"), join(root, "dist/acpServer")]) files.push(entryIdentity(directory, "directory", true));
  for (const path of [ACP_ENTRY, "manifest.json", "package.json"]) files.push(entryIdentity(join(root, path), "file", true));
  const socketIdentity = inputs.readSocket();
  if (!socketIdentity || readLink(pointer) !== commit
    || entryIdentity(pointer, "link", false).some((value, i) => value !== pointerIdentity[i])) throw new Error();
  const latestGeneration = inputs.readGeneration();
  if (latestGeneration?.fingerprint !== "legacy" || latestGeneration.activeCommit !== null) throw new Error();
  return Object.freeze({ commit, files: Object.freeze(files), socketIdentity });
}

function createLocalRuntimeReader(inputs: RuntimeInputs) {
  function capture(): LocalDeskRuntimeIdentity | null {
    try {
      const before = inspectRuntime(inputs);
      const root = join(inputs.releaseRoot, before.commit);
      // Full existing manifest/version and entry hash proof, once for this
      // attachment. Current checks below compare the captured immutable inodes.
      const identity = inputs.readRelease(root, join(root, ACP_ENTRY));
      if (!identity || identity.commit !== before.commit) return null;
      const after = inspectRuntime(inputs);
      if (!sameSnapshot(before, after)) return null;
      const releaseIdentity = Object.freeze({ ...identity });
      const verified = Object.freeze({ ...after, releaseIdentity });
      return Object.freeze({ releaseIdentity, socketIdentity: after.socketIdentity, [capturedSnapshot]: verified });
    } catch { return null; }
  }
  function isCurrent(expected: LocalDeskRuntimeIdentity): boolean {
    try {
      const proof = expected[capturedSnapshot];
      return proof.releaseIdentity === expected.releaseIdentity && proof.socketIdentity === expected.socketIdentity
        && sameSnapshot(proof, inspectRuntime(inputs));
    } catch { return false; }
  }
  function matchesTransport(expected: LocalDeskRuntimeIdentity, socket: LocalAcpSocketIdentity, release: unknown): boolean {
    try {
      if (!release || typeof release !== "object" || Array.isArray(release)) return false;
      const stamp = release as Record<string, unknown>;
      return Object.keys(stamp).length === 3
        && stamp.commit === expected.releaseIdentity.commit
        && stamp.tag === expected.releaseIdentity.tag
        && stamp.version === expected.releaseIdentity.version
        && sameLocalAcpSocketIdentity(expected.socketIdentity, socket)
        && isCurrent(expected);
    } catch { return false; }
  }
  return { capture, isCurrent, matchesTransport };
}

const fixed = createLocalRuntimeReader({
  releaseRoot: RELEASE_ROOT, trustRoot: "/", trustedUid: 0,
  readStat: path => lstatSync(path, { bigint: true }), readLink: readlinkSync,
  readRelease: readInstalledReleaseIdentity, readGeneration: currentRolloutGeneration,
  readSocket: currentLocalDeskAcpSocketIdentity,
});
export const captureLocalDeskRuntime = fixed.capture;
export const localDeskRuntimeIsCurrent = fixed.isCurrent;
export const localDeskRuntimeMatchesTransport = fixed.matchesTransport;

/** @internal Disposable fixture root, never supplied by a Desk request. */
export { createLocalRuntimeReader as createLocalRuntimeReaderForTest };
