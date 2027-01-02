import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalRuntimeReaderForTest, type LocalDeskRuntimeIdentity } from "../src/desk/localRuntimeIdentity.js";
import { currentLocalAcpSocketIdentityForTest, type LocalAcpSocketStat } from "../src/desk/localAcpTransport.js";
import { readInstalledReleaseIdentityForTest } from "../src/releaseIdentity.js";

const commit = "a".repeat(40);
const otherCommit = "b".repeat(40);
const tag = "release-2027.01.02-1";
const version = "2027.1.2-1";
const stamp = { commit, tag, version };
const entry = "dist/acpServer/stdio.js";
const roots: string[] = [];

function removeFixture(path: string) {
  // Respect the fixture's immutable mode during proof, then restore only
  // its owned temp directories so the nonroot test can remove them.
  const info = lstatSync(path);
  if (!info.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) removeFixture(join(path, name));
}
afterEach(() => {
  for (const root of roots.splice(0)) { removeFixture(root); rmSync(root, { recursive: true, force: true }); }
});

function artifact(releases: string, revision: string) {
  const root = join(releases, revision);
  mkdirSync(join(root, "dist/acpServer"), { recursive: true });
  const bytes = Buffer.from("fixture immutable ACP entry\n");
  writeFileSync(join(root, entry), bytes, { mode: 0o444 });
  writeFileSync(join(root, "package.json"), JSON.stringify({ version }), { mode: 0o444 });
  writeFileSync(join(root, "manifest.json"), JSON.stringify({
    schema_version: 1, commit: revision, release: { tag, compatibility_version: version },
    files: [{ path: entry, type: "file", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
  }), { mode: 0o444 });
  for (const path of [join(root,"dist/acpServer"), join(root,"dist"), root]) chmodSync(path, 0o555);
  return root;
}

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "desk-runtime-identity-"));
  roots.push(temp);
  const releases = join(temp, "releases");
  mkdirSync(releases, { mode: 0o755 });
  const root = artifact(releases, commit);
  const pointer = join(releases, "current");
  symlinkSync(commit, pointer);
  const uid = process.getuid!();
  const socketPath = "/run/agent-bridge-desk-acp/acp.sock";
  const parent = "/run/agent-bridge-desk-acp";
  const socketOptions = { path: socketPath, directoryRoot: "/", directoryUid: 0, runtimeUid: uid };
  const dir = (ino: bigint): LocalAcpSocketStat => ({
    dev: 1n, ino, uid: 0n, gid: 0n, mode: 0o40755n, ctimeNs: 1n,
    isDirectory: () => true, isSocket: () => false,
  });
  const socket = (): LocalAcpSocketStat => ({
    dev: 1n, ino: 4n, uid: BigInt(uid), gid: BigInt(uid), mode: 0o140600n, ctimeNs: 1n,
    isDirectory: () => false, isSocket: () => true,
  });
  const sockets = new Map([["/", dir(1n)], ["/run", dir(2n)], [parent, dir(3n)], [socketPath, socket()]]);
  const readSocket = () => currentLocalAcpSocketIdentityForTest(socketOptions, name => {
    const stat = sockets.get(name);
    if (!stat) throw new Error("missing fixture socket");
    return stat;
  });
  let reads = 0;
  let generation: { fingerprint: string; activeCommit: string | null } | null = { fingerprint: "legacy", activeCommit: null };
  const inputs = {
    releaseRoot: releases, trustRoot: temp, trustedUid: uid,
    readStat: (path: string) => lstatSync(path, { bigint: true }), readLink: readlinkSync,
    readRelease: (path: string, loaded: string) => {
      reads++;
      return readInstalledReleaseIdentityForTest(path, loaded, uid);
    },
    readGeneration: () => generation, readSocket,
  };
  function rewrite(path: string, bytes: string) {
    chmodSync(path, 0o644);
    writeFileSync(path, bytes);
    chmodSync(path, 0o444);
  }
  function replacePointer(target: string) {
    symlinkSync(target, pointer + ".next");
    renameSync(pointer + ".next", pointer);
  }
  return {
    ...createLocalRuntimeReaderForTest(inputs), inputs, root, releases, pointer, rewrite, replacePointer, readSocket,
    sockets, socketPath, setGeneration: (value: typeof generation) => { generation = value; }, reads: () => reads,
  };
}

describe("standalone Desk verified runtime identity", () => {
  it("proves the immutable ACP entry and handshake exactly once, then cheaply rechecks the current attachment", () => {
    const f = fixture();
    const runtime = f.capture()!;
    expect(runtime.releaseIdentity).toEqual(stamp);
    expect(f.reads()).toBe(1);
    expect(f.isCurrent(runtime)).toBe(true);
    expect(f.matchesTransport(runtime, f.readSocket()!, stamp)).toBe(true);
    for (const wrong of [null, undefined, {}, { status: "unavailable" }, { ...stamp, commit: otherCommit },
      { ...stamp, tag: "release-2027.01.02-2" }, { ...stamp, version: "wrong" }, { ...stamp, status: "unavailable" }]) {
      expect(f.matchesTransport(runtime, f.readSocket()!, wrong)).toBe(false);
    }
    expect(f.isCurrent({ ...runtime, releaseIdentity: { ...stamp, version: "forged" } })).toBe(false);
    expect(f.isCurrent({ releaseIdentity: stamp, socketIdentity: runtime.socketIdentity } as LocalDeskRuntimeIdentity)).toBe(false);
    mkdirSync(join(f.releases, "unrelated-staged-sibling"));
    expect(f.isCurrent(runtime)).toBe(true);
    expect(f.reads()).toBe(1);
  });

  it.each(["changed release", "same target replaced link", "absolute link", "writable artifact", "writable ancestor", "corrupt entry", "missing pointer", "bad package stamp", "closed generation", "managed generation", "missing socket"] as const)(
    "refuses stale or incompatible evidence (%s)", mode => {
      const f = fixture();
      const runtime = f.capture()!;
      expect(runtime.releaseIdentity).toEqual(stamp);
      switch (mode) {
        case "changed release": artifact(f.releases, otherCommit); f.replacePointer(otherCommit); break;
        case "same target replaced link": f.replacePointer(commit); break;
        case "absolute link": f.replacePointer(f.root); break;
        case "writable artifact": chmodSync(f.root, 0o755); break;
        case "writable ancestor": chmodSync(f.releases, 0o777); break;
        case "corrupt entry": f.rewrite(join(f.root, entry), "wrong immutable ACP bytes"); break;
        case "missing pointer": unlinkSync(f.pointer); break;
        case "bad package stamp": f.rewrite(join(f.root, "package.json"), JSON.stringify({version:"wrong"})); break;
        case "closed generation": f.setGeneration(null); break;
        case "managed generation": f.setGeneration({ fingerprint:"other", activeCommit:commit }); break;
        case "missing socket": f.sockets.delete(f.socketPath); break;
      }
      expect(f.isCurrent(runtime)).toBe(false);
      expect(f.matchesTransport(runtime, runtime.socketIdentity, stamp)).toBe(false);
      expect(f.reads()).toBe(1);
      if (mode !== "changed release" && mode !== "same target replaced link") expect(f.capture()).toBeNull();
    },
  );

  it("refuses a symlinked immutable file or root", () => {
    const f = fixture();
    chmodSync(f.root, 0o755);
    renameSync(join(f.root,"manifest.json"), join(f.root,"manifest.actual"));
    symlinkSync("manifest.actual", join(f.root,"manifest.json"));
    chmodSync(f.root, 0o555);
    expect(f.capture()).toBeNull();
    renameSync(f.root, f.root + ".actual");
    symlinkSync(commit + ".actual", f.root);
    expect(f.capture()).toBeNull();
  });

  it("refuses listener recreation even when inode/owner/mode are reused", () => {
    const f = fixture();
    const runtime = f.capture()!;
    f.sockets.set(f.socketPath, { ...f.sockets.get(f.socketPath)!, ctimeNs: 2n });
    expect(f.isCurrent(runtime)).toBe(false);
    const renewed = f.capture()!;
    expect(renewed.releaseIdentity).toEqual(stamp);
    expect(f.matchesTransport(renewed, runtime.socketIdentity, stamp)).toBe(false);
    expect(f.matchesTransport(renewed, renewed.socketIdentity, stamp)).toBe(true);
  });

  it("cannot publish a snapshot when the pointer or socket changed during manifest proof", () => {
    const f = fixture();
    const readRelease = f.inputs.readRelease;
    f.inputs.readRelease = (root, loaded) => {
      const identity = readRelease(root, loaded);
      f.replacePointer(commit);
      return identity;
    };
    expect(f.capture()).toBeNull();
    const next = fixture();
    const read = next.inputs.readRelease;
    next.inputs.readRelease = (root, loaded) => {
      const identity = read(root, loaded);
      next.sockets.delete(next.socketPath);
      return identity;
    };
    expect(next.capture()).toBeNull();
  });
});
