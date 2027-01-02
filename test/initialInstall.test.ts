import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { projectUserSkillGlobal } from "../src/userSkills.js";

const installer = resolve(process.cwd(), "scripts/agent-bridge-install.py");
const skillManager = resolve(process.cwd(), "scripts/skill-manager.ts");
const tsx = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");

function runSkillManager(home: string, ...args: string[]): string {
  return execFileSync(process.execPath, [tsx, skillManager, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, SHARED_MEMORY_HOME: home },
  });
}

function probe(body: string): unknown {
  const source = `
import importlib.util, json, os, pathlib, sys, tempfile
path = pathlib.Path(${JSON.stringify(installer)})
spec = importlib.util.spec_from_file_location("agent_bridge_install_test", path)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
${body}
`;
  return JSON.parse(execFileSync("python3", ["-c", source], { encoding: "utf8" }));
}

function installerAdmissionProbe(scenario: string) {
  return probe(`
import fcntl, stat, subprocess
# The root installer intentionally rejects test overrides. These two CI
# harness variables are inherited by Vitest, not part of installation input.
os.environ.pop("AGENT_BRIDGE_TEST_SHARD", None)
os.environ.pop("AGENT_BRIDGE_TEST_REPORT", None)
scenario = ${JSON.stringify(scenario)}
with tempfile.TemporaryDirectory() as directory:
  root = pathlib.Path(directory)
  lock_parent = root / "run" / "lock"
  lock_parent.mkdir(parents=True)
  config_parent = root / "etc" / "agent-bridge"
  config_parent.parent.mkdir()
  if scenario != "fresh-absent-parent":
    config_parent.mkdir()
  module.DEPLOY_LOCK = lock_parent / "agent-bridge-deploy.lock"
  module.ROLLOUT_LOCK = lock_parent / "agent-bridge-rollout.lock"
  module.ROLLOUT_CONFIG = config_parent / "rollout.conf"
  locks = [module.DEPLOY_LOCK, module.ROLLOUT_LOCK]
  if scenario != "fresh-absent-parent":
    for path in locks:
      path.write_text("preserve inode")
      path.chmod(0o600)
  managed = config_parent / "rollout-transaction"
  if scenario in ("accepted", "malformed", "missing"):
    managed.mkdir()
    if scenario != "missing":
      (managed / "receipt.json").write_text(json.dumps({"version":1,"phase":"accepted","transactionId":"11111111-1111-1111-1111-111111111111","activeCommit":"a"*40,"acceptedAt":"2026-12-27T00:00:00.000Z"}) if scenario == "accepted" else "malformed")
  elif scenario == "dangling":
    managed.symlink_to(root / "absent")
  elif scenario == "unsafe-parent":
    config_parent.rmdir()
    config_parent.symlink_to(root / "elsewhere")
    (root / "elsewhere").mkdir()
  victim = root / "unrelated"
  victim.write_text("keep these bytes")
  victim.chmod(0o600)
  if scenario.startswith(("symlink-", "hardlink-")):
    target = locks[0 if scenario.endswith("deploy") else 1]
    target.unlink()
    target.symlink_to(victim) if scenario.startswith("symlink-") else os.link(victim, target)
  holder = None
  if scenario == "busy-deploy":
    # No rollout inode may be created while the earlier wrapper lock is busy.
    locks[1].unlink()
  if scenario.startswith("busy-"):
    target = locks[0 if scenario.endswith("deploy") else 1]
    holder = subprocess.Popen([sys.executable, "-c",
      "import fcntl,os,sys; fd=os.open(sys.argv[1],os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX);print('LOCKED',flush=True);sys.stdin.read()", str(target)],
      stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    assert holder.stdout.readline().strip() == "LOCKED"
  def lock_states():
    code = """
import fcntl, os, sys
for path in sys.argv[1:]:
  try:
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
  except OSError:
    print("absent"); continue
  try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print("free")
  except BlockingIOError:
    print("held")
  finally:
    os.close(fd)
"""
    return subprocess.check_output([sys.executable, "-c", code, *map(str, locks)], text=True).splitlines()
  reached, inherited = [], []
  def validate_host(*args):
    reached.extend(lock_states())
    code = """
import glob, json, os, sys
seen = []
for path in glob.glob("/proc/self/fd/*"):
  try: target = os.readlink(path)
  except OSError: continue
  if target in sys.argv[1:]: seen.append(target)
print(json.dumps(seen))
"""
    inherited.extend(json.loads(subprocess.check_output([sys.executable, "-c", code, *map(str, locks)], text=True)))
    raise RuntimeError("fixture host validation boundary")
  module.validate_host = validate_host
  # Exercise the real CLI control flow in-process. Simulate only the first
  # root check; lock ownership observations use this isolated actual UID.
  uid = os.geteuid()
  actual_geteuid = os.geteuid
  root_check = iter([0])
  os.geteuid = lambda: next(root_check, uid)
  try:
    module.main(["--release",str(root / "archive"),"--runtime-user","fixture","--node-bin",str(root / "node")])
  except Exception as error:
    failure = str(error)
  finally:
    os.geteuid = actual_geteuid
    if holder:
      holder.stdin.close()
      holder.wait(timeout=5)
  after = lock_states()
  print(json.dumps({"reached":reached,"inherited":inherited,"failure":failure,"after":after,"victim":victim.read_text(),
      "parentExists":config_parent.exists(),"lockContents":[p.read_text() if p.exists() else None for p in locks]}))
`) as { reached: string[]; inherited: string[]; failure: string; after: string[]; victim: string; parentExists: boolean; lockContents: (string|null)[] };
}

describe("exact-release initial installer", () => {
  it.each(["accepted", "malformed", "missing", "dangling", "unsafe-parent"])(
    "refuses %s managed/unsafe configuration before initial host validation", scenario => {
      const result = installerAdmissionProbe(scenario);
      expect(result.reached).toEqual([]);
      expect(result.failure).toMatch(/managed rollout receipt requires transaction owner|unsafe rollout receipt parent/);
      expect(result.after).toEqual(["free", "free"]);
      expect(result.lockContents).toEqual(["preserve inode", "preserve inode"]);
    },
  );

  it.each(["busy-deploy", "busy-rollout"])("refuses %s before any initial install effect and releases other locks", scenario => {
    const result = installerAdmissionProbe(scenario);
    expect(result.reached).toEqual([]);
    expect(result.failure).toMatch(/installation or rollout is already active/);
    expect(result.after).toEqual(["free", scenario === "busy-deploy" ? "absent" : "free"]);
    expect(result.lockContents).toEqual(["preserve inode", scenario === "busy-deploy" ? null : "preserve inode"]);
  });

  it.each(["symlink-deploy", "symlink-rollout", "hardlink-deploy", "hardlink-rollout"])(
    "refuses unsafe %s without truncating target or reaching host validation", scenario => {
      const result = installerAdmissionProbe(scenario);
      expect(result.reached).toEqual([]);
      expect(result.failure).toMatch(/unsafe installation lock/);
      expect(result.victim).toBe("keep these bytes");
    },
  );

  it.each(["fresh-absent-parent", "legacy-parent"])("holds both existing lock descriptions before %s host validation", scenario => {
    const result = installerAdmissionProbe(scenario);
    expect(result.reached).toEqual(["held", "held"]);
    expect(result.inherited).toEqual([]);
    expect(result.failure).toBe("fixture host validation boundary");
    expect(result.after).toEqual(["free", "free"]);
    if (scenario === "fresh-absent-parent") {
      expect(result.parentExists).toBe(false);
      expect(result.lockContents).toEqual(["", ""]);
    } else expect(result.lockContents).toEqual(["preserve inode", "preserve inode"]);
  });

  it("loads release helpers without writing bytecode into the immutable release (#1100)", () => {
    const result = probe(`
import shutil
with tempfile.TemporaryDirectory() as directory:
  helper = pathlib.Path(directory) / "scripts" / "release-activate.py"
  helper.parent.mkdir()
  helper.write_text("VALUE = 1\\n")
  sys.dont_write_bytecode = False
  loaded = module.load_module("agent_bridge_install_bytecode_probe", helper)
  print(json.dumps({"value": loaded.VALUE, "entries": sorted(p.name for p in helper.parent.iterdir())}))
`) as { value: number; entries: string[] };
    expect(result.value).toBe(1);
    expect(result.entries).toEqual(["release-activate.py"]);
  });

  it("prepares host components before the first activation (#1100)", () => {
    const source = readFileSync(installer, "utf8");
    const prepare = source.indexOf("activate.prepare_release_host_components(release_root, staged, activated_commit)");
    expect(prepare).toBeGreaterThan(0);
    expect(prepare).toBeLessThan(source.indexOf("activate.activate(release_root, current, activated_commit)"));
    // Component installers need the rollout's runtime account and the admitted node.
    const environment = source.slice(source.lastIndexOf("activate.validate_release(staged", prepare), prepare);
    expect(source).toContain('validate_runtime_temp_root(Path("/run"), account)');
    // The snapshot is passed to the nonroot component boundary, never through root PATH.
    expect(source).not.toContain("node_bin.parent");
    expect(source).toContain('copy_node_binary(node_bin, node_dir / "node")');
    expect(source).toContain("component_installer_environment(node_dir, args.runtime_user, os.environ)");
    expect(environment).toContain("with component_environment_context(component_environment):");
  });

  it("keeps the runtime Node snapshot outside privileged component PATH", () => {
    const result = probe(`
import pathlib, shutil, tempfile
with tempfile.TemporaryDirectory() as directory:
  root = pathlib.Path(directory)
  node_dir = root / "node-tools"; node_dir.mkdir()
  malicious = root / "caller-tools"; malicious.mkdir()
  (malicious / "curl").write_text("#!/bin/sh\\nexit 99\\n")
  (malicious / "curl").chmod(0o755)
  os.environ["PATH"] = str(malicious)
  environment = module.component_installer_environment(node_dir, "agentbridge")
  path = environment["PATH"]
  curl = shutil.which("curl", path=path)
  print(json.dumps({"path": path, "curl": curl, "malicious": str(malicious / "curl"), "node_dir":str(node_dir)}))
`) as { path: string; curl: string; malicious: string; node_dir: string };
    expect(result.curl).not.toBe(result.malicious);
    expect(result.path).not.toContain("caller-tools");
    expect(result.path).not.toContain(result.node_dir);
  });

  it("validates the runtime-accessible root temporary directory and snapshots Node", () => {
    const result = probe(`
import pathlib, pwd, tempfile
account = pwd.getpwuid(os.getuid())
safe = module.validate_runtime_temp_root(pathlib.Path("/run"), account)
try:
  module.validate_runtime_temp_root(pathlib.Path("/tmp"), account)
except RuntimeError as error:
  unsafe = str(error)
else:
  unsafe = "accepted"
with tempfile.TemporaryDirectory() as directory:
  source = pathlib.Path(directory) / "node"
  source.write_bytes(b"validated-node-image")
  source.chmod(0o755)
  copy_dir = pathlib.Path(directory) / "copy"
  copy_dir.mkdir()
  snapshot = module.copy_node_binary(source, copy_dir / "node")
  source.write_bytes(b"replaced-after-validation")
  copied = snapshot.read_bytes().decode()
print(json.dumps({"safe": str(safe), "unsafe": unsafe, "is_symlink": snapshot.is_symlink(), "copied": copied}))
`) as { safe: string; unsafe: string; is_symlink: boolean; copied: string };
    expect(result.safe).toBe("/run");
    expect(result.unsafe).toContain("unsafe runtime temporary directory");
    expect(result.is_symlink).toBe(false);
    expect(result.copied).toBe("validated-node-image");
  });

  it("does not execute the mutable Node pathname during host validation", () => {
    const result = probe(`
import pathlib, pwd, types
account = next(user for user in pwd.getpwall() if user.pw_uid > 0 and module.USERNAME.fullmatch(user.pw_name))
with tempfile.TemporaryDirectory() as directory:
  node = pathlib.Path(directory) / "node"
  node.write_text("#!/bin/sh\\nexit 0\\n")
  node.chmod(0o755)
  calls = []
  module.subprocess.run = lambda command, **kwargs: (calls.append(command), types.SimpleNamespace(returncode=0, stdout=""))[1]
  module.validate_host(account.pw_name, node)
  print(json.dumps({"calls": calls, "node": str(node)}))
`) as { calls: string[][]; node: string };
    expect(result.calls.flat().join(" ")).not.toContain(result.node);
  });

  it("refuses an account resolving to UID zero before host runtime checks", () => {
    const result = probe(`
import types, pathlib
module.pwd.getpwnam = lambda name: types.SimpleNamespace(pw_uid=0)
calls=[]
module.subprocess.run = lambda *args, **kwargs: calls.append(args)
try:
  module.validate_host("fixture-user", pathlib.Path("/usr/bin/true"))
except RuntimeError as error:
  print(json.dumps({"reason":str(error),"calls":len(calls)}))
else:
  raise AssertionError("unexpected account admission")
`) as {reason:string;calls:number};
    expect(result.reason).toContain("non-root account");
    expect(result.calls).toBe(0);
  });

  it("does not require prlimit for host validation", () => {
    const result = probe(`
import pathlib, pwd, types
account = next(user for user in pwd.getpwall() if user.pw_uid > 0 and module.USERNAME.fullmatch(user.pw_name))
with tempfile.TemporaryDirectory() as directory:
  node = pathlib.Path(directory) / "node"
  node.write_text("#!/bin/sh\\nexit 0\\n")
  node.chmod(0o755)
  original_is_file = pathlib.Path.is_file
  original_access = module.os.access
  pathlib.Path.is_file = lambda self: False if str(self) == "/usr/bin/prlimit" else original_is_file(self)
  module.os.access = lambda path, mode: False if str(path) == "/usr/bin/prlimit" else original_access(path, mode)
  module.subprocess.run = lambda *args, **kwargs: types.SimpleNamespace(returncode=0, stdout="")
  validated = module.validate_host(account.pw_name, node)
  print(json.dumps({"uid": validated.pw_uid}))
`) as { uid: number };
    expect(result.uid).toBeGreaterThan(0);
  });

  it("blocks caller shell and Node loader environment from component installers", () => {
    const result = probe(`
import pathlib, subprocess, tempfile
with tempfile.TemporaryDirectory() as directory:
  root = pathlib.Path(directory)
  node_dir = root / "node-tools"; node_dir.mkdir()
  os.symlink(${JSON.stringify(process.execPath)}, node_dir / "node")
  marker = root / "executed"
  bash_env = root / "bash-env"
  bash_env.write_text("touch " + str(marker) + "\\n")
  preload = root / "preload.cjs"
  preload.write_text("require('fs').writeFileSync(" + json.dumps(str(marker)) + ", 'node')")
  source = {"PATH": "/caller/tools", "BASH_ENV": str(bash_env), "NODE_OPTIONS": "--require=" + str(preload),
            "LD_PRELOAD": str(root / "library.so"), "AGENT_BRIDGE_RUNTIME_USER": "agentbridge"}
  environment = module.component_installer_environment(node_dir, "agentbridge", source)
  run = subprocess.run(["/bin/bash", "-c", "true"], env=environment, check=False)
  print(json.dumps({"status": run.returncode, "marker": marker.exists(), "path": environment["PATH"],
                    "user": environment["AGENT_BRIDGE_RUNTIME_USER"], "keys": sorted(environment)}))
`) as { status: number; marker: boolean; path: string; user: string; keys: string[] };
    expect(result.status).toBe(0);
    expect(result.marker).toBe(false);
    expect(result.path).toContain("/usr/bin");
    expect(result.path).not.toContain("/caller/tools");
    expect(result.user).toBe("agentbridge");
    expect(result.keys).not.toContain("BASH_ENV");
    expect(result.keys).not.toContain("NODE_OPTIONS");
    expect(result.keys).not.toContain("LD_PRELOAD");
  });

  it("stages the archive once with the bootstrap helper and writes no inspection copy (#1100)", () => {
    const result = probe(`
import hashlib, io, tarfile
stage_path = pathlib.Path(${JSON.stringify(resolve(process.cwd(), "scripts/release-stage.py"))})
spec2 = importlib.util.spec_from_file_location("stage_test", stage_path)
stage = importlib.util.module_from_spec(spec2)
spec2.loader.exec_module(stage)
os.environ["AGENT_BRIDGE_RELEASE_STAGE_TEST"] = "1"
commit, tree = "1" * 40, "2" * 40
def build(directory, evidence_commit):
  files = {"package-lock.json": b"lock\\n", "runtime.js": b"runtime\\n",
           "qualification-evidence.json": json.dumps({"commit": evidence_commit, "tree": tree}).encode()}
  entries = [{"path": k, "sha256": hashlib.sha256(v).hexdigest(), "size": len(v)} for k, v in sorted(files.items())]
  files["manifest.json"] = json.dumps({"schema_version": 1, "commit": commit, "tree": tree, "files": entries,
                                       "package_lock_sha256": hashlib.sha256(b"lock\\n").hexdigest()}).encode()
  archive = pathlib.Path(directory) / f"{evidence_commit}.tar.gz"
  with tarfile.open(archive, "w:gz") as bundle:
    for name, data in files.items():
      info = tarfile.TarInfo(name); info.size = len(data); info.mode = 0o644
      bundle.addfile(info, io.BytesIO(data))
  return archive
extractions = []
real_extract = stage.extract_archive
stage.extract_archive = lambda archive, destination: (extractions.append(str(destination)), real_extract(archive, destination))[1]
out = {}
import contextlib
with tempfile.TemporaryDirectory() as directory, contextlib.redirect_stdout(io.StringIO()):
  root = pathlib.Path(directory) / "releases"
  manifest, sha, staged = module.stage_and_inspect(build(directory, commit), stage, root)
  out["staged"] = staged.name
  out["extractions"] = len(extractions)
  out["inside_release_root"] = all(pathlib.Path(p).parent == root for p in extractions)
  out["entries"] = sorted(p.name for p in root.iterdir())
  bad_root = pathlib.Path(directory) / "bad"
  try:
    module.stage_and_inspect(build(directory, "3" * 40), stage, bad_root)
  except RuntimeError as error:
    out["mismatch"] = str(error)
  out["bad_root_created"] = bad_root.exists()
sys.stdout.write(json.dumps(out))
`) as Record<string, unknown>;

    expect(result.staged).toBe("1".repeat(40));
    expect(result.extractions).toBe(1);
    expect(result.inside_release_root).toBe(true);
    expect(result.entries).toContain("1".repeat(40));
    expect((result.entries as string[]).filter((name) => name.startsWith(".staging-"))).toEqual([]);
    expect(result.mismatch).toMatch(/qualification evidence does not match/);
    expect(result.bad_root_created).toBe(false);
  });

  it("makes shared configuration traversable by the runtime account without broadening file access", () => {
    const result = probe(`
calls = []
module.os.chown = lambda path, uid, gid: calls.append([str(path), uid, gid])
with tempfile.TemporaryDirectory() as directory:
  config = pathlib.Path(directory) / "etc" / "agent-bridge"
  account = type("Account", (), {"pw_uid": 1001, "pw_gid": 1001})()
  module.ensure_config_directory(config, account)
  print(json.dumps({"mode": oct(config.stat().st_mode & 0o777), "calls": calls}))
`) as { mode: string; calls: string[][] };

    expect(result.mode).toBe("0o750");
    expect(result.calls).toEqual([[expect.stringContaining("/etc/agent-bridge"), 0, 1001]]);
  });

  it("provisions only the existing outward worker and interactive database with explicit outward-only install", () => {
    const result = probe(`
import pwd
module.os.chown = lambda *args: None
with tempfile.TemporaryDirectory() as directory:
  root = pathlib.Path(directory)
  module.DEFAULTS_DIR = root / "defaults"
  module.SYSTEMD_DIR = root / "units"
  module.ROLLOUT_CONFIG = root / "config" / "rollout.conf"
  module.HELPERS = tuple((src, root / "helpers" / dest.name, key) for src,dest,key in module.HELPERS)
  args = module.parse_args(["--release", "archive", "--runtime-user", "fixture", "--node-bin", "/usr/bin/node", "--outward-only"])
  env = {"CODEX_MODEL_PREFERENCE": "test-model", "AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS": "2"}
  services = module.selected_services(env, args.outward_only)
  units, databases = module.configure_host(pathlib.Path.cwd(), pwd.getpwuid(os.getuid()), pathlib.Path("/usr/bin/node"),
      services, env, root / "releases", root / "state", root / "backups", root / "logs", "test")
  files = {path.name: path.read_text() for path in module.DEFAULTS_DIR.iterdir() if path.is_file()}
  print(json.dumps({"files": files, "units": units, "databases": [str(path.relative_to(root / "state")) for path in databases],
      "config": module.ROLLOUT_CONFIG.read_text(), "fragments": sorted(path.name for path in module.SYSTEMD_DIR.iterdir())}))
`) as { files: Record<string, string>; units: string[]; databases: string[]; config: string; fragments: string[] };
    expect(result.units).toEqual(["agent-bridge-outward-capacity.service"]);
    expect(result.databases).toEqual(["interactive/bridge.sqlite"]);
    expect(result.files["agent-bridge-outward-capacity"]).toContain("CODEX_MODEL_PREFERENCE=test-model");
    expect(result.files["agent-bridge-shared"]).toContain("AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH=");
    expect(Object.values(result.files).join("\n")).not.toMatch(/(?:_TOKEN|_ALLOWED_USER_IDS?|_ACTOR_FILES)=/);
    expect(result.fragments).not.toContain("agent-bridge-interactive.service");
    expect(result.fragments).not.toContain("agent-bridge-desk-acp.socket");
    expect(result.fragments).not.toContain("agent-bridge-desk-acp@.service");
    expect(result.fragments).not.toContain("agent-bridge-desk.service");
    expect(result.config.match(/^unit=.*$/gm)).toEqual(["unit=agent-bridge-outward-capacity.service"]);
    expect(result.config.match(/^database=.*$/gm)).toHaveLength(1);
  });

  it.each(["TELEGRAM_BOT_TOKEN_INTERACTIVE", "DISCORD_APPLICATION_ID", "SLACK_APP_TOKEN_FILE", "TELEGRAM_ALLOWED_USER_IDS"])(
    "refuses partial or conflicting native configuration (%s) in outward-only mode", key => {
      const result = probe(`
try:
  module.selected_services({${JSON.stringify(key)}: "fixture"}, True)
except Exception as error:
  print(json.dumps(str(error)))
else:
  print(json.dumps("not refused"))
`);
      expect(result).toMatch(/outward-only.*messaging/i);
    },
  );

  it.each(["clean", "native fragment", "native loaded", "native active without fragment", "capacity fragment", "capacity loaded", "capacity active without fragment", "socket fragment", "socket template fragment", "socket active without fragment", "socket instance active without fragment", "http fragment", "http active without fragment", "http config"])("checks outward-only fresh writer absence (%s)", (kind) => {
    const result = probe(`
with tempfile.TemporaryDirectory() as directory:
  module.SYSTEMD_DIR = pathlib.Path(directory)
  module.DEFAULTS_DIR = pathlib.Path(directory)
  kind = ${JSON.stringify(kind)}
  unit = ("agent-bridge-desk-acp@.service" if kind.startswith("socket template") else
          "agent-bridge-desk-acp.socket" if kind.startswith("socket") else
          "agent-bridge-desk.service" if kind.startswith("http") else
          "agent-bridge-outward-capacity.service" if kind.startswith("capacity") else "agent-bridge-interactive.service")
  if kind.endswith(" fragment") and not kind.endswith("without fragment"):
    (module.SYSTEMD_DIR / unit).write_text("stale unit")
  if kind == "http config": (module.DEFAULTS_DIR / "agent-bridge-desk").write_text("stale")
  def fake_systemctl(*args):
    if args[0] == "list-units":
      name = ("agent-bridge-desk-acp@0-12-1000.service" if kind.startswith("socket instance") else unit)
      return type("Result", (), {"stdout": name+" loaded active running fixture" if kind.startswith(("socket","http")) and kind.endswith("active without fragment") else ""})()
    loaded = kind.endswith(" loaded") and args[1] == unit
    active = kind.endswith(" active without fragment") and args[1] == unit
    values = {"--property=LoadState": "loaded" if loaded else "not-found", "--property=ActiveState": "active" if active else "inactive"}
    return type("Result", (), {"stdout": "\\n".join(values[arg] for arg in args if arg in values)})()
  module.systemctl = fake_systemctl
  try:
    module.require_outward_only_fresh_host()
  except RuntimeError as error:
    print(json.dumps(str(error)))
  else:
    print(json.dumps("accepted"))
`);
    if (kind === "clean") expect(result).toBe("accepted");
    else expect(result).toMatch(/outward-only.*writers/);
  });

  it("still requires a service token without explicit outward-only selection", () => {
    expect(probe(`
try:
  module.selected_services({})
except Exception as error:
  print(json.dumps(str(error)))
else:
  print(json.dumps("not refused"))
`)).toMatch(/service token/);
  });

  it("generates one readable native allowlist without changing credential permissions", () => {
    const result = probe(`
import pwd
module.os.chown = lambda *args: None
with tempfile.TemporaryDirectory() as directory:
  root = pathlib.Path(directory)
  module.DEFAULTS_DIR = root / "defaults"
  module.SYSTEMD_DIR = root / "units"
  module.ROLLOUT_CONFIG = root / "config" / "rollout.conf"
  module.HELPERS = tuple((src, root / "helpers" / dest.name, key) for src,dest,key in module.HELPERS)
  env = {"TELEGRAM_BOT_TOKEN_INTERACTIVE": "private-telegram", "CODEX_MODEL_PREFERENCE": "test-model", "CODEX_EFFORT": "high", "TELEGRAM_ALLOWED_USER_IDS": "12345",
         "DISCORD_BOT_TOKEN": "private-discord", "DISCORD_APPLICATION_ID": "123456789012345678", "DISCORD_ALLOWED_USER_IDS": "23456"}
  module.configure_host(pathlib.Path.cwd(), pwd.getpwuid(os.getuid()), pathlib.Path("/usr/bin/node"),
      module.selected_services(env), env, root / "releases", root / "state", root / "backups", root / "logs", "test")
  files = {path.name: {"content": path.read_text(), "mode": oct(path.stat().st_mode & 0o777)}
           for path in module.DEFAULTS_DIR.iterdir() if path.is_file()}
  print(json.dumps({"files": files, "root": str(module.DEFAULTS_DIR),
                    "units": {path.name: path.read_text() for path in module.SYSTEMD_DIR.iterdir() if path.is_file()}}))
`) as { files: Record<string, {content: string; mode: string}>; root: string; units: Record<string, string> };
    expect(result.files["agent-bridge-native-actors"]).toEqual({
      content: expect.stringContaining("TELEGRAM_ALLOWED_USER_IDS=12345"), mode: "0o644",
    });
    expect(result.files["agent-bridge-native-actors"].content).toContain("DISCORD_ALLOWED_USER_IDS=23456");
    expect(result.files["agent-bridge-native-actors"].content).not.toContain("TOKEN");
    for (const [name, file] of Object.entries(result.files)) {
      if (name === "agent-bridge-native-actors") continue;
      expect(file.mode).toBe("0o600");
      expect(file.content).not.toMatch(/^(TELEGRAM|DISCORD|SLACK)_ALLOWED_USER_IDS?=/m);
    }
    expect(result.files["agent-bridge-shared"].content).not.toContain("_ACTOR_FILES=");
    expect(result.files["agent-bridge-outward-capacity"].content).not.toContain("_ACTOR_FILES=");
    expect(result.files["agent-bridge-outward-capacity"].content).toContain("CODEX_MODEL_PREFERENCE=test-model");
    expect(result.files["agent-bridge-outward-capacity"].content).toContain("CODEX_EFFORT=high");
    expect(result.files["agent-bridge-outward-capacity"].content).not.toContain("private-telegram");
    for (const [role, adapter] of [["interactive", "TELEGRAM"], ["discord-interactive", "DISCORD"]]) {
      const config = result.files["agent-bridge-" + role].content;
      expect(config.match(/^BRIDGE_[A-Z]+_ACTOR_FILES=.*$/gm)).toEqual([
        "BRIDGE_" + adapter + "_ACTOR_FILES=" + result.root + "/agent-bridge-native-actors",
      ]);
    }
    for (const unit of Object.values(result.units)) expect(unit).not.toContain("EnvironmentFile=-/etc/default/agent-bridge-native-actors");
  });

  it("installs the guarded sentinel recovery helper through the canonical helper cohort", () => {
    const result = probe(`
entry = next(entry for entry in module.HELPERS if entry[0] == "scripts/rollout-sentinel-clear.sh")
print(json.dumps({"source": entry[0], "destination": str(entry[1]), "identity": entry[2]}))
`) as { source: string; destination: string; identity: string };

    expect(result).toEqual({
      source: "scripts/rollout-sentinel-clear.sh",
      destination: "/usr/local/sbin/rollout-sentinel-clear",
      identity: "sentinel_clear",
    });
  });

  it("selects configured services and keeps their databases outside releases", () => {
    const result = probe(`
services = module.selected_services({
  "TELEGRAM_BOT_TOKEN_INTERACTIVE": "telegram-token",
  "DISCORD_BOT_TOKEN": "discord-token",
  "DISCORD_APPLICATION_ID": "application-id",
})
state = pathlib.Path("/var/lib/agent-bridge")
releases = pathlib.Path("/opt/agent-bridge/releases")
print(json.dumps({
  "units": [service[0] for service in services],
  "databases": [str(module.database_path(state, service)) for service in services],
  "inside": [module.database_path(state, service).is_relative_to(releases) for service in services],
}))
`) as { units: string[]; databases: string[]; inside: boolean[] };

    expect(result.units).toEqual([
      "agent-bridge-interactive.service",
      "agent-bridge-discord-interactive.service",
    ]);
    expect(result.databases).toEqual([
      "/var/lib/agent-bridge/interactive/bridge.sqlite",
      "/var/lib/agent-bridge/interactive/bridge.sqlite",
    ]);
    expect(result.inside).toEqual([false, false]);
  });

  it("keeps Sensors in shared configuration without creating a health service", () => {
    const result = probe(`
services = module.selected_services({
  "TELEGRAM_BOT_TOKEN_INTERACTIVE": "interactive-token",
  "AGENT_BRIDGE_SENSOR_CONFIG": "/etc/agent-bridge/sensors.json",
})
interactive = next(service for service in services if service[0] == "agent-bridge-interactive.service")
values = module.service_values(
  {"TELEGRAM_BOT_TOKEN_INTERACTIVE": "interactive-token", "AGENT_BRIDGE_SENSOR_CONFIG": "/etc/agent-bridge/sensors.json"},
  pathlib.Path("/etc/default/agent-bridge-interactive"),
  pathlib.Path("/custom-state/interactive/bridge.sqlite"),
  interactive[2],
)
print(json.dumps({"units": [service[0] for service in services], "values": values}))
`) as { units: string[]; values: Record<string, string> };

    expect(result.units).toEqual(["agent-bridge-interactive.service"]);
    expect(result.values.TELEGRAM_BOT_TOKEN_INTERACTIVE).toBe("interactive-token");
    expect(result.values.AGENT_BRIDGE_SENSOR_CONFIG).toBeUndefined();
    expect(result.units).not.toContain("agent-bridge-health.service");
    expect(result.values.HEALTH_DB_PATH).toBeUndefined();
  });

  it.each([false, true])("bootstraps every selected fresh database with its fixed database role (outward-only=%s)", (outwardOnly) => {
    const result = probe(`
calls = []
def fake_run(command, **kwargs):
  calls.append(command)
  return None
module.subprocess.run = fake_run
account = type("Account", (), {"pw_name": "agentbridge"})()
services = module.selected_services({} if ${outwardOnly ? "True" : "False"} else {
  "TELEGRAM_BOT_TOKEN_INTERACTIVE": "interactive-token",
  "DISCORD_BOT_TOKEN": "discord-token",
  "DISCORD_APPLICATION_ID": "application-id",
}, ${outwardOnly ? "True" : "False"})
paths = list(dict.fromkeys(module.database_path(pathlib.Path("/var/lib/agent-bridge"), service) for service in services))
with tempfile.TemporaryDirectory() as directory:
  release = pathlib.Path(directory) / "release"
  (release / "node_modules/tsx/dist").mkdir(parents=True)
  (release / "scripts").mkdir()
  (release / "node_modules/tsx/dist/cli.mjs").write_text("runtime")
  (release / "scripts/rollout-db.ts").write_text("bootstrap")
  module.bootstrap_databases(release, pathlib.Path("/usr/bin/node"), account, services, paths, pathlib.Path("/var/lib/agent-bridge"))
print(json.dumps({"calls": calls}))
`) as { calls: string[][] };

    expect(result.calls).toEqual([
      [
        "/usr/sbin/runuser", "--user", "agentbridge", "--", "/usr/bin/node",
        expect.stringMatching(/\/release\/node_modules\/tsx\/dist\/cli\.mjs$/), expect.stringMatching(/\/release\/scripts\/rollout-db\.ts$/), "bootstrap",
        "--db", "/var/lib/agent-bridge/interactive/bridge.sqlite", "--role", "interactive",
        "--confirm-new-role", "/var/lib/agent-bridge/interactive/bridge.sqlite",
      ],
    ]);
  });

  it("refuses an initial install over an existing persistent database", () => {
    const result = probe(`
with tempfile.TemporaryDirectory() as directory:
  state = pathlib.Path(directory)
  service = module.selected_services({"TELEGRAM_BOT_TOKEN_INTERACTIVE": "token"})[0]
  target = module.database_path(state, service)
  target.parent.mkdir(parents=True)
  target.write_text("existing-state", encoding="utf-8")
  try:
    module.require_fresh_database_targets(state, [service])
  except Exception as error:
    print(json.dumps({"error": str(error), "contents": target.read_text(encoding="utf-8")}))
`) as { error: string; contents: string };

    expect(result.error).toContain("persistent database targets already exist");
    expect(result.contents).toBe("existing-state");
  });

  it("rejects whitespace around the autonomy database path before configuration is written", () => {
    const result = probe(`
with tempfile.TemporaryDirectory() as directory:
  state = pathlib.Path(directory)
  service = module.selected_services({"TELEGRAM_BOT_TOKEN_INTERACTIVE": "token"})[0]
  autonomy = state / "company-autonomy" / "bridge.sqlite"
  try:
    module.require_fresh_database_targets(
      state,
      [service],
      {"AGENT_BRIDGE_AUTONOMY_DB_PATH": f" {autonomy} "},
    )
  except Exception as error:
    print(json.dumps({
      "error": str(error),
      "config_written": (state / "agent-bridge-shared").exists(),
    }))
  else:
    print(json.dumps({
      "error": "no error",
      "config_written": (state / "agent-bridge-shared").exists(),
    }))
`) as { error: string; config_written: boolean };

    expect(result.error).toContain("AGENT_BRIDGE_AUTONOMY_DB_PATH must be a canonical absolute path");
    expect(result.config_written).toBe(false);
  });

  it("installs and verifies default shared skills from the immutable release in the runtime user's real home", () => {
    const result = probe(`
calls = []
def fake_run(command, **kwargs):
  calls.append(command)
  return None
module.subprocess.run = fake_run
account = type("Account", (), {"pw_name": "agentbridge", "pw_dir": "/home/agentbridge"})()
with tempfile.TemporaryDirectory() as directory:
  release = pathlib.Path(directory) / "release"
  (release / "node_modules/tsx/dist").mkdir(parents=True)
  (release / "scripts").mkdir()
  (release / "node_modules/tsx/dist/cli.mjs").write_text("runtime")
  (release / "scripts/skill-manager.ts").write_text("manager")
  module.install_shared_skills(release, pathlib.Path("/usr/bin/node"), account, {})
print(json.dumps({"calls": calls}))
`) as { calls: string[][] };

    const defaults = [
      "red-green-refactor-tdd",
      "requirements-to-acceptance",
      "release-readiness-review",
      "systematic-debugging",
      "delivery-directives",
      "git-sandbox",
      "cli-auth-telegram",
      "autonomous-work",
      "scheduled-routines",
      "sensors",
      "engineering-retro",
      "workstream-delegation",
    ];
    expect(result.calls).toHaveLength(defaults.length * 2 + 1);
    expect(result.calls.at(-1)).toEqual(expect.arrayContaining(["uninstall", "advisor"]));
    for (const [index, skill] of defaults.entries()) {
      const install = result.calls[index];
      const verify = result.calls[index + defaults.length];
      expect(install).toEqual(expect.arrayContaining([
        "/usr/sbin/runuser", "--user", "agentbridge", "--", "env",
        "HOME=/home/agentbridge", "SHARED_MEMORY_HOME=/home/agentbridge",
        "/usr/bin/node", expect.stringMatching(/\/release\/node_modules\/tsx\/dist\/cli\.mjs$/),
        expect.stringMatching(/\/release\/scripts\/skill-manager\.ts$/),
        "install", skill, "--force", "--keep-user-owned", "--link-mode", "symlink",
      ]));
      expect(verify).toEqual(expect.arrayContaining([
        "verify", skill, "--keep-user-owned",
      ]));
    }
  });

  it("does not mistake the bundled UX catalogue for a completed exact-release skill installation", () => {
    const home = mkdtempSync(join(tmpdir(), "agent-bridge-initial-skills-"));
    try {
      const defaults = probe(`print(json.dumps(list(module.DEFAULT_AGENT_BRIDGE_SKILLS)))`) as string[];
      expect(defaults).not.toContain("risk-based-test-strategy");
      expect(existsSync(join(home, ".agents/skills"))).toBe(false);
      const result = probe(`
runtime_home = pathlib.Path(${JSON.stringify(home)})
node_bin = pathlib.Path(${JSON.stringify(process.execPath)})
catalogue = pathlib.Path("/opt/agent-bridge-ux/skills")
real_run = module.subprocess.run
real_exists = pathlib.Path.exists
commands = []
def catalogue_exists(path):
  if path == catalogue:
    return True
  return real_exists(path)
def run_as_runtime_user(command, **kwargs):
  commands.append(command)
  node_index = command.index(str(node_bin))
  child_env = os.environ.copy()
  for entry in command[5:node_index]:
    key, value = entry.split("=", 1)
    child_env[key] = value
  return real_run(command[node_index:], check=kwargs.get("check", True), capture_output=True, text=True, env=child_env)
pathlib.Path.exists = catalogue_exists
module.subprocess.run = run_as_runtime_user
account = type("Account", (), {"pw_name": "agentbridge", "pw_dir": str(runtime_home)})()
try:
  module.install_shared_skills(pathlib.Path.cwd(), node_bin, account, {})
finally:
  pathlib.Path.exists = real_exists
  module.subprocess.run = real_run
print(json.dumps({"commands": len(commands)}))
`) as { commands: number };

      expect(result.commands).toBe(defaults.length * 2 + 1);
      const lockfile = JSON.parse(readFileSync(join(home, ".agents/.skill-lock.json"), "utf8"));
      for (const skill of defaults) {
        const shared = join(home, ".agents/skills", skill);
        expect(existsSync(join(shared, "SKILL.md"))).toBe(true);
        expect(lockfile.skills[skill]).toMatchObject({ linkMode: "symlink", ownership: "bundled" });
        for (const native of [".codex/skills", ".gemini/antigravity-cli/skills", ".claude/skills"]) {
          const projection = join(home, native, skill);
          expect(lstatSync(projection).isSymbolicLink()).toBe(true);
          expect(resolve(dirname(projection), readlinkSync(projection))).toBe(shared);
        }
        expect(runSkillManager(home, "verify", skill)).toContain("Skill verification passed");
      }
      expect(existsSync(join(home, ".agents/skills"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps an edited user-owned skill when installers encounter a bundled name", () => {
    const home = mkdtempSync(join(tmpdir(), "agent-bridge-skill-collision-"));
    try {
      const name = "workstream-delegation";
      const shared = join(home, ".agents/skills", name);
      const skillFile = join(shared, "SKILL.md");
      const lockfile = join(home, ".agents/.skill-lock.json");
      mkdirSync(shared, { recursive: true });
      const original = `---\nname: ${name}\ndescription: Local instructions\n---\n`;
      writeFileSync(skillFile, original);
      projectUserSkillGlobal(name, { homeDir: home, repoRoot: join(home, "previous-release") });
      const registered = readFileSync(lockfile, "utf8");
      const edited = original + "\nLocal edits.\n";
      writeFileSync(skillFile, edited);

      runSkillManager(home, "install", name, "--force", "--keep-user-owned");
      runSkillManager(home, "verify", name, "--keep-user-owned");
      const reconciliation = JSON.parse(runSkillManager(home, "reconcile-bundled"));
      expect(reconciliation.userOwned).toContain(name);
      expect(readFileSync(skillFile, "utf8")).toBe(edited);
      expect(readFileSync(lockfile, "utf8")).toBe(registered);
      const projection = join(home, ".codex/skills", name);
      expect(resolve(dirname(projection), readlinkSync(projection))).toBe(shared);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("propagates a shared-skill manager failure so exact-release installation fails", () => {
    const result = probe(`
def fail_run(command, **kwargs):
  raise module.subprocess.CalledProcessError(1, command)
module.subprocess.run = fail_run
account = type("Account", (), {"pw_name": "agentbridge", "pw_dir": "/home/agentbridge"})()
with tempfile.TemporaryDirectory() as directory:
  release = pathlib.Path(directory) / "release"
  (release / "node_modules/tsx/dist").mkdir(parents=True)
  (release / "scripts").mkdir()
  (release / "node_modules/tsx/dist/cli.mjs").write_text("runtime")
  (release / "scripts/skill-manager.ts").write_text("manager")
  try:
    module.install_shared_skills(release, pathlib.Path("/usr/bin/node"), account, {})
  except Exception as error:
    print(json.dumps({"error": type(error).__name__}))

`) as { error: string };

    expect(result.error).toBe("CalledProcessError");
  });

  it("propagates a shared-skill verification failure so exact-release installation fails", () => {
    const result = probe(`
def fail_verify(command, **kwargs):
  if "verify" in command:
    raise module.subprocess.CalledProcessError(1, command)
module.subprocess.run = fail_verify
account = type("Account", (), {"pw_name": "agentbridge", "pw_dir": "/home/agentbridge"})()
with tempfile.TemporaryDirectory() as directory:
  release = pathlib.Path(directory) / "release"
  (release / "node_modules/tsx/dist").mkdir(parents=True)
  (release / "scripts").mkdir()
  (release / "node_modules/tsx/dist/cli.mjs").write_text("runtime")
  (release / "scripts/skill-manager.ts").write_text("manager")
  try:
    module.install_shared_skills(release, pathlib.Path("/usr/bin/node"), account, {})
  except Exception as error:
    print(json.dumps({"error": type(error).__name__}))
`) as { error: string };

    expect(result.error).toBe("CalledProcessError");
  });

  it("renders the fixed rollout inventory with helper identities", () => {
    const result = probe(`
with tempfile.TemporaryDirectory() as directory:
  root = pathlib.Path(directory)
  helpers = {}
  for name in ("rollout", "activate", "authorization", "acceptance", "stage", "restore"):
    path = root / name
    path.write_text(name, encoding="utf-8")
    helpers[name] = path
  rendered = module.render_rollout_config(
    pathlib.Path("/opt/agent-bridge/releases"), "production-agent-bridge", "agentbridge",
    pathlib.Path("/usr/bin/node"), ["agent-bridge-interactive.service"],
    [pathlib.Path("/var/lib/agent-bridge/interactive/bridge.sqlite")], helpers,
  )
  print(json.dumps({"rendered": rendered}))
`) as { rendered: string };

    expect(result.rendered).toContain("current_pointer=/opt/agent-bridge/releases/current");
    expect(result.rendered).toContain("unit=agent-bridge-interactive.service");
    expect(result.rendered).toContain("log_dir=/var/lib/agent-bridge-rollouts\n");
    expect(result.rendered).toContain("database=/var/lib/agent-bridge/interactive/bridge.sqlite");
    expect(result.rendered).toMatch(/rollout_helper_sha256=[0-9a-f]{64}/);
  });

  it("accepts timer files without a service user placeholder", () => {
    const result = probe(`
print(json.dumps({
  "timer": module.render_systemd_file("agent-bridge-tmp-cleanup.timer", "[Timer]\\n", "agentbridge"),
  "service": module.render_systemd_file("agent-bridge-interactive.service", "User=BRIDGE_USER\\n", "agentbridge"),
}))
`) as { timer: string; service: string };

    expect(result.timer).toBe("[Timer]\n");
    expect(result.service).toBe("User=agentbridge\n");
  });

  it("reports a clean failure message on stderr when run as non-root", () => {
    let stderr = "";
    let status = 0;
    try {
      execFileSync("python3", [
        installer,
        "--release", "/nonexistent/release.tar.gz",
        "--runtime-user", "agentbridge",
        "--node-bin", "/usr/bin/node",
      ], { encoding: "utf8" });
    } catch (error) {
      const failure = error as { status?: number; stderr?: string };
      status = failure.status ?? 0;
      stderr = failure.stderr ?? "";
    }

    expect(status).toBe(1);
    expect(stderr).toContain("agent-bridge-install: agent-bridge-install must run as root");
    expect(stderr).not.toContain("NameError");
  });

  it("requires a Discord application id", () => {
    const result = probe(`
try:
  module.selected_services({"DISCORD_BOT_TOKEN": "discord-token"})
except Exception as error:
  print(json.dumps({"error": str(error)}))
`) as { error: string };

    expect(result.error).toBe("DISCORD_APPLICATION_ID is required with DISCORD_BOT_TOKEN");
  });
});


describe("optional Slack immutable first-install (#1003)", () => {
  it("selects Slack without Telegram, using the interactive DB role", () => {
    const result = probe(`
services = module.selected_services({
  "SLACK_BOT_TOKEN_FILE": "/private/slack/bot",
  "SLACK_APP_TOKEN_FILE": "/private/slack/app",
  "SLACK_ALLOWED_USER_IDS": "U123456789",
})
service = services[0]
values = module.service_values({
  "SLACK_BOT_TOKEN_FILE": "/private/slack/bot",
  "SLACK_APP_TOKEN_FILE": "/private/slack/app",
  "SLACK_ALLOWED_USER_IDS": "U123456789",
}, pathlib.Path("/etc/default/agent-bridge-slack-interactive"), pathlib.Path("/state/slack-interactive/bridge.sqlite"), service[2])
print(json.dumps({"units": [s[0] for s in services], "role": module.DATABASE_ROLES[service[3]], "values": values}))
`) as { units: string[]; role: string; values: Record<string, string> };
    expect(result.units).toEqual(["agent-bridge-slack-interactive.service"]);
    expect(result.role).toBe("interactive");
    expect(result.values.SLACK_BOT_TOKEN_FILE).toBe("/private/slack/bot");
    expect(result.values.SLACK_APP_TOKEN_FILE).toBe("/private/slack/app");
    expect(result.values.BRIDGE_EXECUTION_MODE).toBe("safe");
    expect(result.values.SLACK_BOT_TOKEN).toBeUndefined();
    expect(result.values.SLACK_APP_TOKEN).toBeUndefined();
  });

  it("rejects a half-configured Slack install and environment tokens", () => {
    const result = probe(`
failures = []
for env in (
 {"SLACK_BOT_TOKEN_FILE": "/private/bot"},
 {"SLACK_BOT_TOKEN_FILE": "/private/bot", "SLACK_APP_TOKEN_FILE": "/private/app"},
 {"SLACK_BOT_TOKEN": "xoxb-unsafe"},
):
  try:
    module.selected_services(env)
  except Exception as error:
    failures.append(str(error))
print(json.dumps(failures))
`) as string[];
    expect(result).toHaveLength(3);
    expect(result[0]).toContain("both token FILE");
    expect(result[1]).toContain("both token FILE");
    expect(result[2]).toContain("not env tokens");
  });

  it("rejects token files not owned and restricted to the runtime account", () => {
    const result = probe(`
with tempfile.TemporaryDirectory() as directory:
  root = pathlib.Path(directory)
  bot = root / "bot"
  app = root / "app"
  bot.write_text("xoxb-test")
  app.write_text("xapp-test")
  bot.chmod(0o644)
  app.chmod(0o600)
  account = type("Account", (), {"pw_uid": os.getuid(), "pw_gid": os.getgid()})()
  env = {"SLACK_BOT_TOKEN_FILE": str(bot), "SLACK_APP_TOKEN_FILE": str(app), "SLACK_ALLOWED_USER_IDS": "U123456"}
  try:
    module.validate_slack_credentials(env, account, root / "release")
  except Exception as error:
    print(json.dumps(str(error)))
`) as string;
    expect(result).toContain("owner-only");
  });
});
