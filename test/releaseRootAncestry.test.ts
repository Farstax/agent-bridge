import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => {
  // Baseline may actually publish the fixture as immutable; clean only our
  // fixture, not a host release.
  execFileSync("find", [root, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
  rmSync(root, { recursive: true, force: true });
}));
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bridge-release-ancestry-"));
  roots.push(root);
  return root;
}
const probe = String.raw`
import hashlib, importlib.util, io, json, os, struct, sys, tarfile, tempfile
from pathlib import Path
kind, operation, path, umask, acl = sys.argv[1:]
spec = importlib.util.spec_from_file_location("helper", "scripts/release-" + kind + ".py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
target = Path(path)
if acl == "1":
    # Linux POSIX default ACL on the *trusted* parent. The access ACL/mode
    # stays private; mkdir inherits a permissive ACL unless its requested
    # mode explicitly limits it, independently of the process umask.
    payload = struct.pack("<I", 2) + b"".join(
        struct.pack("<HHI", tag, 7, uid) for tag, uid in
        ((1, 0xffffffff), (2, os.getuid()+1), (4, 0xffffffff), (16, 0xffffffff), (32, 0xffffffff)))
    os.setxattr(target.parent.parent, "system.posix_acl_default", payload)
os.umask(int(umask, 8))
result, error = None, None
try:
    if operation == "validate":
        result = str(module.validate_release_root(target))
    elif operation == "existing":
        result = module.validate_existing(target / ("1" * 40), target, "1" * 40, "2" * 64)
    elif operation == "stage":
        # Actual valid release artifact from outside the requested root.
        payload = b"lock\n"
        sha = hashlib.sha256(payload).hexdigest()
        manifest = json.dumps({"schema_version":1,"commit":"1"*40,"tree":"2"*40,
            "files":[{"path":"package-lock.json","sha256":sha,"size":len(payload)}],
            "package_lock_sha256":sha}).encode()
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp) / "release.tar.gz"
            with tarfile.open(archive, "w:gz") as bundle:
                for name, data in (("manifest.json", manifest), ("package-lock.json", payload)):
                    info=tarfile.TarInfo(name);info.size=len(data);info.mode=0o644
                    bundle.addfile(info,io.BytesIO(data))
            result = module.stage(archive,target,"1"*40,hashlib.sha256(archive.read_bytes()).hexdigest())
    else:
        raise AssertionError("unknown operation")
except Exception as exc:
    error = str(exc)
inherited_acl = acl == "1" and os.getxattr(target.parent, "system.posix_acl_default") == payload
print(json.dumps({"result": result, "error": error, "inheritedAcl": inherited_acl}))
`;
function observe(kind: "stage" | "activate", path: string, options: { umask?: string; acl?: boolean; operation?: "validate" | "existing" | "stage" } = {}) {
  return JSON.parse(execFileSync("python3", ["-c", probe, kind, options.operation ?? "validate", path, options.umask ?? "077", options.acl ? "1" : "0"], {
    cwd: resolve("."),
    env: { ...process.env, AGENT_BRIDGE_RELEASE_STAGE_TEST: "1", AGENT_BRIDGE_RELEASE_ACTIVATE_TEST: "1", PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
  })) as { result: string | null; error: string | null; inheritedAcl: boolean };
}
const mode = (path: string) => statSync(path).mode & 0o777;

describe("release root trusted ancestry", () => {
  it("refuses a writable parent before making any missing release directory", () => {
    const root = fixture();
    const parent = join(root, "unsafe");
    mkdirSync(parent); chmodSync(parent, 0o777);
    const missing = join(parent, "new", "releases");
    expect(observe("stage", missing, { operation: "stage" }).error ?? "").toMatch(/trusted|writable/);
    expect(existsSync(join(parent, "new"))).toBe(false);
    expect(mode(parent)).toBe(0o777);
  });

  it("refuses stage readback and activation when a secure leaf has a writable ancestor", () => {
    const root = fixture();
    const parent = join(root, "unsafe");
    mkdirSync(parent); chmodSync(parent, 0o777);
    const leaf = join(parent, "releases");
    mkdirSync(leaf, { mode: 0o755 });
    expect(observe("stage", leaf).error ?? "").toMatch(/trusted|writable/);
    expect(observe("stage", leaf, { operation: "existing" }).error ?? "").toMatch(/trusted|writable/);
    expect(observe("activate", leaf).error ?? "").toMatch(/trusted|writable/);
    expect(mode(parent)).toBe(0o777);
    expect(mode(leaf)).toBe(0o755);
  });

  it("refuses a symlink ancestor before staging and activation without modifying its target", () => {
    const root = fixture();
    const target = join(root, "target");
    mkdirSync(target);
    const alias = join(root, "alias");
    symlinkSync(target, alias);
    expect(observe("stage", join(alias, "new", "releases")).error ?? "").toMatch(/symlink|directory/);
    expect(existsSync(join(target, "new"))).toBe(false);
    mkdirSync(join(target, "releases"));
    expect(observe("activate", join(alias, "releases")).error ?? "").toMatch(/symlink|directory/);
    expect(existsSync(join(target, "releases"))).toBe(true);
  });

  it("does not repair an existing unsafe release root", () => {
    const root = fixture();
    const leaf = join(root, "releases");
    mkdirSync(leaf); chmodSync(leaf, 0o777);
    expect(observe("stage", leaf).error ?? "").toMatch(/trusted|writable/);
    expect(observe("activate", leaf).error ?? "").toMatch(/trusted|writable/);
    expect(mode(leaf)).toBe(0o777);
  });

  it.each(["000", "077"])("creates runtime-traversable safe intermediate and final roots with umask %s", umask => {
    const root = fixture();
    const intermediate = join(root, "new");
    const leaf = join(intermediate, "releases");
    expect(observe("stage", leaf, { umask }).error).toBeNull();
    expect(mode(intermediate)).toBe(0o755);
    expect(mode(leaf)).toBe(0o755);
    expect(observe("activate", leaf).result).toBe(leaf);
    // A later verification must not chmod an existing valid directory.
    chmodSync(leaf, 0o750);
    expect(observe("stage", leaf).result).toBe(leaf);
    expect(mode(leaf)).toBe(0o750);
  });

  it("limits inherited permissive default ACLs on both newly created directories", () => {
    const root = fixture();
    const intermediate = join(root, "new");
    const leaf = join(intermediate, "releases");
    const staged = observe("stage", leaf, { umask: "077", acl: true });
    expect(staged.error).toBeNull();
    expect(staged.inheritedAcl).toBe(true);
    expect(mode(intermediate)).toBe(0o755);
    expect(mode(leaf)).toBe(0o755);
    expect(observe("activate", leaf).result).toBe(leaf);
  });
});
