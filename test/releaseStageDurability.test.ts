import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => {
  // Only our fixture directories, never retained host releases.
  execFileSync("find", [root, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
  rmSync(root, { recursive: true, force: true });
}));
const COMMIT = "1".repeat(40);
type Event = { action: string; path: string; mode?: number; directory?: boolean };
type Result = { result: string | null; error: string | null; events: Event[]; release: boolean; provenance: boolean; temporary: string[] };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bridge-stage-durability-"));
  roots.push(root);
  const releaseRoot = join(root, "fresh", "releases");
  const probe = String.raw`
import errno, hashlib, importlib.util, io, json, os, signal, stat, sys, tarfile
from pathlib import Path
spec = importlib.util.spec_from_file_location("release_stage", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root, mode, commit = Path(sys.argv[2]), sys.argv[3], sys.argv[4]
release_root = root / "fresh" / "releases"
release = release_root / commit
provenance = m.provenance_path(release_root, commit)
archive = root / "release.tar.gz"
os.environ["AGENT_BRIDGE_RELEASE_STAGE_TEST"] = "1"
def sha(data): return hashlib.sha256(data).hexdigest()
payload, lock = (b"x" * (2 * 1024**2) if mode=="sequential" else b"executable fixture\n"), b"lock\n"
files = [{"path":name,"sha256":sha(data),"size":len(data)} for name,data in
    (("package-lock.json",lock),("bin/runtime.js",payload),("bin/alias",payload))]
files.append({"path":"bin/link","type":"symlink","target":"runtime.js"})
manifest = json.dumps({"schema_version":1,"commit":commit,"tree":"2"*40,"files":files,
    "package_lock_sha256":sha(lock)}).encode()
if not archive.exists():
    with tarfile.open(archive, "w:gz") as bundle:
        for name,data,perm in (("manifest.json",manifest,0o644),("package-lock.json",lock,0o644),("bin/runtime.js",payload,0o755)):
            if mode=="manifest-mismatch" and name=="bin/runtime.js": data=b"tampered content\n"
            info=tarfile.TarInfo(name);info.size=len(data);info.mode=perm;bundle.addfile(info,io.BytesIO(data))
        info=tarfile.TarInfo("empty");info.type=tarfile.DIRTYPE;bundle.addfile(info)
        info=tarfile.TarInfo("bin/alias");info.type=tarfile.LNKTYPE;info.linkname="bin/runtime.js";bundle.addfile(info)
        info=tarfile.TarInfo("bin/link");info.type=tarfile.SYMTYPE;info.linkname="runtime.js";bundle.addfile(info)
        if mode=="late-unsafe":
            info=tarfile.TarInfo("../outside");info.size=1;bundle.addfile(info,io.BytesIO(b"x"))
        if mode=="late-duplicate":
            info=tarfile.TarInfo("bin/runtime.js");info.size=1;bundle.addfile(info,io.BytesIO(b"x"))
        if mode=="late-hardlink":
            info=tarfile.TarInfo("bin/forward");info.type=tarfile.LNKTYPE;info.linkname="bin/not-present";bundle.addfile(info)
        if mode=="late-symlink":
            info=tarfile.TarInfo("bin/escape");info.type=tarfile.SYMTYPE;info.linkname="../../outside";bundle.addfile(info)
        if mode=="late-device":
            info=tarfile.TarInfo("unsafe-device");info.type=tarfile.CHRTYPE;bundle.addfile(info)
        if mode=="late-unlisted":
            info=tarfile.TarInfo("extra");info.size=1;bundle.addfile(info,io.BytesIO(b"x"))
digest="0"*64 if mode=="wrong-digest" else sha(archive.read_bytes())
if mode=="snapshot-mutated": os.environ["AGENT_BRIDGE_RELEASE_STAGE_TEST_MUTATE_ARCHIVE"]="1"
if mode=="sequential":
    # Assert actual reverse reads of the verified compressed snapshot.
    class NoRewind:
        def __init__(self, source): self.source=source
        def read(self, *args): return self.source.read(*args)
        def tell(self): return self.source.tell()
        def seek(self, offset, whence=0):
            before=self.tell()
            result=self.source.seek(offset,whence)
            if result < before: raise OSError("compressed snapshot rewind")
            return result
    extract=m.extract_archive
    m.extract_archive=lambda source,destination: extract(NoRewind(source),destination)
events=[]
real_sync,real_rename,real_link,real_scandir=os.fsync,os.rename,os.link,os.scandir
verified=False
walk_failed=False
real_verify=m.verify_manifest
def verify(*args,**kwargs):
    global verified
    result=real_verify(*args,**kwargs)
    verified=True
    return result
def scandir(path):
    global walk_failed
    # Fail exactly one real directory enumeration, never cleanup. A verified
    # scan succeeded before the durability traversal; os.walk defaults to
    # silently skipping the failed subtree.
    if not walk_failed and isinstance(path,(str,os.PathLike)):
        path=Path(path)
        if ((mode=="walk-eio" and verified and path.name=="bin")
            or (mode=="verify-walk-eio" and not verified and path.name=="empty")):
            walk_failed=True
            raise OSError(errno.EIO,"fixture traversal error")
    return real_scandir(path)
m.verify_manifest=verify
os.scandir=scandir
def rel(path):
    value=Path(path)
    return str(value.relative_to(root)) if value.is_relative_to(root) else str(value)
def sync(fd):
    path=Path(os.readlink("/proc/self/fd/"+str(fd)))
    info=os.fstat(fd)
    events.append({"action":"sync","path":rel(path),"mode":stat.S_IMODE(info.st_mode),"directory":stat.S_ISDIR(info.st_mode)})
    if ((mode=="payload-eio" and path.name=="runtime.js")
        or (mode=="directory-eio" and path.name=="bin" and ".staging-" in str(path))
        or (mode=="provenance-eio" and ".provenance-" in path.name)
        or (mode=="root-eio" and path==release_root and provenance.exists())
        or (mode=="ancestor-eio" and path==release_root.parent and provenance.exists())):
        raise OSError(errno.EIO,"fixture durability error")
    return real_sync(fd)
def rename(source,target,*args,**kwargs):
    result=real_rename(source,target,*args,**kwargs)
    if Path(target)==release:
        events.append({"action":"rename","path":rel(target)})
        if mode=="kill-rename": os.kill(os.getpid(),signal.SIGKILL)
    return result
def link(source,target,*args,**kwargs):
    result=real_link(source,target,*args,**kwargs)
    if Path(target)==provenance:
        events.append({"action":"provenance","path":rel(target)})
        if mode=="kill-link": os.kill(os.getpid(),signal.SIGKILL)
    return result
os.fsync,os.rename,os.link=sync,rename,link
result,error=None,None
try:
    if mode=="readback": result=m.validate_existing(release,release_root,commit,digest)
    else: result=m.stage(archive,release_root,commit,digest)
except Exception as exc: error=str(exc)
print(json.dumps({"result":result,"error":error,"events":events,"release":release.exists(),
    "provenance":provenance.exists(),"temporary":[item.name for item in release_root.glob(".staging-*")]}))
`;
  const run = (mode: string) => spawnSync("python3", ["-c", probe, resolve("scripts/release-stage.py"), root, mode, COMMIT], { encoding: "utf8" });
  const observe = (mode: string): Result => {
    const process = run(mode);
    expect(process.status, process.stderr).toBe(0);
    return JSON.parse(process.stdout);
  };
  return { root, releaseRoot, run, observe };
}

function index(events: Event[], predicate: (event: Event) => boolean) {
  const result = events.findIndex(predicate);
  expect(result, JSON.stringify(events)).not.toBe(-1);
  return result;
}

describe("verified staged payload durability", () => {
  it("extracts the verified compressed snapshot without rewinding it", () => {
    const f = fixture();
    const staged = f.observe("sequential");
    expect(staged.error).toBeNull();
    expect(staged.result).toBe(`staged ${COMMIT}`);
    expect(staged.release).toBe(true);
    expect(staged.provenance).toBe(true);
  });

  it("extracts only the verified snapshot if the source archive is mutated after hashing", () => {
    const f = fixture();
    const staged = f.observe("snapshot-mutated");
    expect(staged.error).toBeNull();
    expect(staged.result).toBe(`staged ${COMMIT}`);
    expect(staged.release).toBe(true);
    expect(staged.provenance).toBe(true);
  });

  it.each([
    ["late-unsafe", /unsafe archive path/],
    ["late-duplicate", /duplicate archive member/],
    ["late-hardlink", /hardlink target must precede link/],
    ["late-symlink", /symlink escaped release root/],
    ["late-unlisted", /release file is not in the manifest/],
    ["late-device", /unsupported archive member/],
    ["manifest-mismatch", /release file hash or size mismatch/],
    ["wrong-digest", /archive SHA-256 does not match/],
  ] as const)("refuses %s without publishing or retaining a partial staging tree", (mode, expected) => {
    const f = fixture();
    const staged = f.observe(mode);
    expect(staged.error).toMatch(expected);
    expect(staged.release).toBe(false);
    expect(staged.provenance).toBe(false);
    expect(staged.temporary).toEqual([]);
  });

  it("syncs immutable payload and nested directory names before publication and provenance before the root barrier", () => {
    const f = fixture();
    const staged = f.observe("stage");
    expect(staged.error).toBeNull();
    expect(staged.result).toBe(`staged ${COMMIT}`);
    const e = staged.events;
    const rename = index(e, x => x.action === "rename");
    const link = index(e, x => x.action === "provenance");
    for (const name of ["manifest.json", "package-lock.json", "bin/runtime.js", "bin/alias"]) {
      const synced = index(e, x => x.action === "sync" && x.path.endsWith("/" + name));
      expect(synced).toBeLessThan(rename);
      expect(e[synced].mode).toBe(name.startsWith("bin/") ? 0o555 : 0o444);
    }
    const bin = index(e, x => x.action === "sync" && x.path.endsWith("/bin") && x.directory);
    expect(bin).toBeGreaterThan(index(e, x => x.action === "sync" && x.path.endsWith("/bin/runtime.js")));
    expect(bin).toBeLessThan(rename);
    const empty = index(e, x => x.action === "sync" && x.path.endsWith("/empty") && x.directory);
    expect(empty).toBeLessThan(rename);
    const temp = index(e, x => x.action === "sync" && x.directory && /\/\.staging-[^/]+$/.test(x.path));
    expect(temp).toBeGreaterThan(bin);
    expect(temp).toBeGreaterThan(empty);
    expect(temp).toBeLessThan(rename);
    expect(e.some(x => x.action === "sync" && x.path.endsWith("/bin/link"))).toBe(false);
    const receipt = index(e, x => x.action === "sync" && x.path.includes(".provenance-"));
    expect(e[receipt].mode).toBe(0o444);
    expect(receipt).toBeLessThan(link);
    expect(link).toBeGreaterThan(rename);
    const root = index(e, x => x.action === "sync" && x.path === "fresh/releases");
    expect(root).toBeGreaterThan(link);
    expect(index(e, x => x.action === "sync" && x.path === "fresh")).toBeGreaterThan(root);
    expect(staged.temporary).toEqual([]);
  });

  it("re-verifies and syncs an existing staged payload/provenance but leaves ordinary prior readback read-only", () => {
    const f = fixture();
    expect(f.observe("stage").result).toBe(`staged ${COMMIT}`);
    const reused = f.observe("stage");
    expect(reused.result).toBe(`already staged ${COMMIT}`);
    expect(reused.events.some(x => x.action === "rename" || x.action === "provenance")).toBe(false);
    expect(index(reused.events, x => x.action === "sync" && x.path.endsWith("/bin/runtime.js"))).toBeLessThan(
      index(reused.events, x => x.action === "sync" && x.path.endsWith(".staging-provenance.json")));
    expect(index(reused.events, x => x.action === "sync" && x.path === "fresh/releases")).toBeGreaterThan(
      index(reused.events, x => x.action === "sync" && x.path.endsWith(".staging-provenance.json")));
    const read = f.observe("readback");
    expect(read.result).toBe(`already staged ${COMMIT}`);
    expect(read.events).toEqual([]);
  });

  it.each(["payload-eio", "directory-eio"])("refuses %s before publication and removes only its temporary tree", mode => {
    const f = fixture();
    const result = f.observe(mode);
    expect(result.error).toMatch(/fixture durability error/);
    expect(result.release).toBe(false);
    expect(result.provenance).toBe(false);
    expect(result.temporary).toEqual([]);
  });

  it.each(["walk-eio", "verify-walk-eio"])("refuses skipped directory enumeration (%s) before publication", mode => {
    const f = fixture();
    const result = f.observe(mode);
    expect(result.error).toMatch(/fixture traversal error/);
    expect(result.release).toBe(false);
    expect(result.provenance).toBe(false);
    expect(result.temporary).toEqual([]);
  });

  it("refuses a skipped retained subtree during durable reuse without discarding it", () => {
    const f = fixture();
    expect(f.observe("stage").result).toBe(`staged ${COMMIT}`);
    const retained = join(f.releaseRoot, COMMIT);
    const before = statSync(retained);
    const result = f.observe("walk-eio");
    expect(result.error).toMatch(/fixture traversal error/);
    expect(result.release).toBe(true);
    expect(result.provenance).toBe(true);
    expect(result.temporary).toEqual([]);
    expect(statSync(retained).ino).toBe(before.ino);
    expect(statSync(retained).mode).toBe(before.mode);
    expect(f.observe("stage").result).toBe(`already staged ${COMMIT}`);
  });

  it("preserves a fail-closed incomplete release when provenance sync fails", () => {
    const f = fixture();
    const failed = f.observe("provenance-eio");
    expect(failed.error).toMatch(/fixture durability error/);
    expect(failed.release).toBe(true);
    expect(failed.provenance).toBe(false);
    expect(f.observe("stage").error).toMatch(/staging provenance is missing/);
  });

  it.each(["root-eio", "ancestor-eio"])("refuses a final %s but a later stage revalidates and syncs visible prior names", mode => {
    const f = fixture();
    const failed = f.observe(mode);
    expect(failed.error).toMatch(/fixture durability error/);
    expect(failed.release).toBe(true);
    expect(failed.provenance).toBe(true);
    const retried = f.observe("stage");
    expect(retried.result).toBe(`already staged ${COMMIT}`);
    expect(index(retried.events, x => x.action === "sync" && x.path.endsWith(".staging-provenance.json"))).toBeLessThan(
      index(retried.events, x => x.action === "sync" && x.path === "fresh/releases"));
  });

  it("does not chmod or discard a retained release when reuse cannot prove durability", () => {
    const f = fixture();
    expect(f.observe("stage").result).toBe(`staged ${COMMIT}`);
    const retained = join(f.releaseRoot, COMMIT);
    const before = statSync(retained);
    const failed = f.observe("payload-eio");
    expect(failed.error).toMatch(/fixture durability error/);
    expect(failed.release).toBe(true);
    expect(failed.provenance).toBe(true);
    expect(statSync(retained).ino).toBe(before.ino);
    expect(statSync(retained).mode).toBe(before.mode);
    chmodSync(retained, 0o755);
    expect(f.observe("stage").error).toMatch(/existing release is writable/);
    expect(statSync(retained).mode & 0o777).toBe(0o755);
  });

  it("fails closed after real process death between release rename and provenance publication", () => {
    const f = fixture();
    expect(f.run("kill-rename").signal).toBe("SIGKILL");
    expect(existsSync(join(f.releaseRoot, COMMIT))).toBe(true);
    expect(f.observe("stage").error).toMatch(/staging provenance is missing/);
  });

  it("revalidates and syncs when a real process dies after provenance link but before acknowledgement", () => {
    const f = fixture();
    expect(f.run("kill-link").signal).toBe("SIGKILL");
    const retried = f.observe("stage");
    expect(retried.result).toBe(`already staged ${COMMIT}`);
    expect(index(retried.events, x => x.action === "sync" && x.path.endsWith(".staging-provenance.json"))).toBeLessThan(
      index(retried.events, x => x.action === "sync" && x.path === "fresh/releases"));
  });
});
