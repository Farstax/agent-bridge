import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, openSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { afterEach } from "vitest";
import { openDb } from "../src/db.js";
import { cleanupRoots, createFixture, helperPath, useLegacyBotInventory } from "./support/rolloutFixture";

const DEPLOYER = "scripts/agent-bridge-deploy.py";
const COMMIT = "1".repeat(40);
const TREE = "2".repeat(40);

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

afterEach(cleanupRoots);

function makeRelease(commit = COMMIT, includeRolloutHelpers = false, priorApi4 = false, compiled: Record<string, string> = {}, hostComponent = ""): { archive: string; approval: string; root: string; releaseSha: string } {
  const root = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-release-"));
  const payload = Buffer.from("runtime\n");
  const lock = Buffer.from("lock\n");
  const qualification = Buffer.from(JSON.stringify({ commit, tree: TREE, checks: ["test", "typecheck", "architecture-lint"] }) + "\n");
  writeFileSync(join(root, "runtime.js"), payload);
  writeFileSync(join(root, "package-lock.json"), lock);
  const helpers = includeRolloutHelpers ? [
    "scripts/rollout-agent-bridge.sh", "scripts/release-activate.py",
    "scripts/rollout-restore.py", "scripts/rollout-authorization.py", "scripts/rollout-acceptance.py",
  ] : [];
  if (helpers.length) {
    helpers.push("scripts/rollout-db.ts", "scripts/rollout-db-impl.ts", "scripts/idle-maintenance.ts", "node_modules/tsx/dist/cli.mjs", "scripts/reap-tmp-artifacts.sh", "systemd/agent-bridge-tmp-cleanup.service", "systemd/agent-bridge-tmp-cleanup.timer", "scripts/install-outward-capacity.sh");
    for (const path of helpers) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      copyFileSync(path, join(root, path));
      if (priorApi4 && path === "scripts/rollout-agent-bridge.sh") {
        const target=join(root,path); writeFileSync(target,readFileSync(target,"utf8").replace("AGENT_BRIDGE_ROLLOUT_TRANSACTION_API=5","AGENT_BRIDGE_ROLLOUT_TRANSACTION_API=4"));
      }
    }
    const hostComponents = hostComponent ? [{ id: "voice-stt", installer: "scripts/fixture-component.sh", phase_protocol: 1 }] : [];
    if (hostComponent) {
      writeFileSync(join(root, "scripts/fixture-component.sh"), hostComponent, { mode: 0o755 });
      helpers.push("scripts/fixture-component.sh");
    }
    writeFileSync(join(root, "package.json"), JSON.stringify({ agentBridge: { hostComponents } }));
    helpers.push("package.json");
  }
  for (const [path, source] of Object.entries(compiled)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(source, join(root, path));
    helpers.push(path);
  }
  const manifest = {
    schema_version: 1,
    commit,
    tree: TREE,
    files: [
      { path: "package-lock.json", sha256: sha256(lock), size: lock.length },
      { path: "qualification-evidence.json", sha256: sha256(qualification), size: qualification.length },
      { path: "runtime.js", sha256: sha256(payload), size: payload.length },
      ...helpers.map((path) => ({ path, sha256: sha256(readFileSync(join(root, path))), size: readFileSync(join(root, path)).length })),
    ],
    package_lock_sha256: sha256(lock),
    ...(includeRolloutHelpers ? { host_components: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).agentBridge.hostComponents, build_strategy: "compiled" } : {}),
  };
  writeFileSync(join(root, "manifest.json"), `${JSON.stringify(manifest)}\n`);
  writeFileSync(join(root, "qualification-evidence.json"), qualification);
  const archive = join(root, `agent-bridge-${commit}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "-C", root, "manifest.json", "package-lock.json", "qualification-evidence.json", "runtime.js", ...helpers]);
  const approval = join(root, "production-approval.json");
  const releaseSha = sha256(readFileSync(archive));
  writeFileSync(approval, `${JSON.stringify({
    environment: "production-content-crawler",
    target_commit: commit,
    release_sha256: releaseSha,
    approval_reference: "issue-183-simplified",
    expires_at: "2099-07-28T23:59:59Z",
  })}\n`);
  chmodSync(approval, 0o600);
  return { archive, approval, root, releaseSha };
}

function makeOwnerRequest(root: string, commit = COMMIT, repository = "Farstax/agent-bridge", owner = "Farstax"): string {
  const request = join(root, "owner-deployment-request.json");
  writeFileSync(request, `${JSON.stringify({
    repository,
    owner,
    authenticated: true,
    reference: "owner-deploy-239",
    requested_at: "2026-07-30T12:00:00Z",
    expires_at: "2099-07-28T13:00:00Z",
    target_commit: commit,
  })}\n`);
  chmodSync(request, 0o600);
  return request;
}

describe("single-input deployer contract", () => {
  it.each(["accepted", "pending", "missing", "symlink"] as const)("refuses legacy staging and handoff when managed receipt ownership is %s", (state) => {
    const release = makeRelease();
    const root = mkdtempSync(join(tmpdir(), "bridge-managed-legacy-owner-"));
    try {
      const releaseRoot = join(root, "releases");
      const configRoot = join(root, "etc");
      const config = join(configRoot, "rollout.conf");
      const receiptDirectory = join(configRoot, "rollout-transaction");
      const handoffRoot = join(root, "handoffs");
      mkdirSync(releaseRoot); mkdirSync(configRoot);
      writeFileSync(config, "", { mode: 0o600 });
      if (state === "symlink") symlinkSync(join(root, "missing-target"), receiptDirectory);
      else {
        mkdirSync(receiptDirectory);
        if (state !== "missing") writeFileSync(join(receiptDirectory, "receipt.json"), JSON.stringify({ phase: state === "accepted" ? "accepted" : "switching" }));
      }
      const env = { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1",
        AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot, AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG: config,
        AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_ROOT: handoffRoot };
      for (const extra of [[], ["--handoff"]]) {
        const result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--approval", release.approval, ...extra], { encoding: "utf8", env });
        expect(result.status, result.stdout + result.stderr).not.toBe(0);
        expect(result.stderr).toContain("managed rollout receipt requires transaction owner");
        expect(existsSync(join(releaseRoot, COMMIT))).toBe(false);
        expect(existsSync(handoffRoot)).toBe(false);
      }
    } finally {
      // A baseline success stages immutable bytes; make only our test tree
      // removable so cleanup cannot mask the actual failed assertion.
      const staged = join(root, "releases", COMMIT);
      if (existsSync(staged)) execFileSync("chmod", ["-R", "u+w", staged]);
      rmSync(root, { recursive: true, force: true }); rmSync(release.root, { recursive: true, force: true });
    }
  });

  it.each(["missing-root","missing-current","malformed-target","external-target","wrong-manifest","duplicate-root","duplicate-current","valid"])("requires the existing current release before upgrade or handoff (%s)", (state) => {
    const release=makeRelease();
    const root=mkdtempSync(join(tmpdir(),"bridge-current-preflight-"));
    try {
      const releaseRoot=join(root,"releases"), current=join(releaseRoot,"current"), prior="b".repeat(40);
      const authorizationRoot=join(root,"authorization"), handoffRoot=join(root,"handoffs"), config=join(root,"rollout.conf");
      mkdirSync(authorizationRoot);
      if(state!=="missing-root") mkdirSync(releaseRoot);
      if(state!=="missing-root" && state!=="missing-current") {
        const previous=join(releaseRoot,prior);
        mkdirSync(previous);
        writeFileSync(join(previous,"manifest.json"),JSON.stringify({schema_version:1,commit:state==="wrong-manifest"?"c".repeat(40):prior}));
        chmodSync(join(previous,"manifest.json"),0o444); chmodSync(previous,0o555);
        if(state==="malformed-target") symlinkSync("not-a-release",current);
        else if(state==="external-target") symlinkSync(previous,current);
        else symlinkSync(prior,current);
      }
      const duplicate=state==="duplicate-root"?`release_root=${releaseRoot}\n`:state==="duplicate-current"?`current_pointer=${current}\n`:state==="valid"?"unit=one\nunit=two\ndatabase=/fixture/one\ndatabase=/fixture/two\n":"";
      writeFileSync(config,`release_root=${releaseRoot}\ncurrent_pointer=${current}\nactivation_helper_sha256=${sha256(readFileSync("scripts/release-activate.py"))}\n`+duplicate,{mode:0o600});
      const request=makeOwnerRequest(release.root);
      const env={...process.env,AGENT_BRIDGE_DEPLOY_TEST:"1",AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT:releaseRoot,
        AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG:config,AGENT_BRIDGE_DEPLOY_TEST_LOCK_FILE:join(root,"lock"),
        AGENT_BRIDGE_DEPLOY_TEST_AUTHORIZATION_DIR:authorizationRoot,AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_ROOT:handoffRoot};
      if(state==="valid") {
        const result=spawnSync("python3",[DEPLOYER,"--release",release.archive,"--owner-request",request],{encoding:"utf8",env});
        expect(result.status,result.stdout+result.stderr).toBe(0);
        expect(existsSync(join(releaseRoot,COMMIT,"runtime.js"))).toBe(true);
      } else {
        const installed=join(root,"installed"), helper=join(installed,"usr/local/libexec/agent-bridge-release-activate");
        mkdirSync(dirname(helper),{recursive:true}); copyFileSync("scripts/release-activate.py",helper);
        const helperBefore=readFileSync(helper);
        const invalidEnv={...env,AGENT_BRIDGE_DEPLOY_TEST_HELPER_ROOT:installed};
        if(state==="missing-current") {
          const validation=spawnSync("python3",[DEPLOYER,"--release",release.archive,"--validate-only"],{encoding:"utf8",env:invalidEnv});
          expect(validation.status,validation.stdout+validation.stderr).toBe(0);
        }
        for(const extra of [[],["--handoff"]]) {
          const result=spawnSync("python3",[DEPLOYER,"--release",release.archive,"--owner-request",request,...extra],{encoding:"utf8",env:invalidEnv});
          expect(result.status,result.stdout+result.stderr).not.toBe(0);
          expect(result.stderr).toContain("upgrade requires an existing verified current release");
          expect(existsSync(join(releaseRoot,COMMIT))).toBe(false);
          expect(existsSync(handoffRoot)).toBe(false);
          expect(readdirSync(authorizationRoot)).toEqual([]);
          expect(readFileSync(helper)).toEqual(helperBefore);
        }
        if(state==="missing-root") expect(existsSync(releaseRoot)).toBe(false);
      }
    } finally {
      if(existsSync(root)) execFileSync("chmod",["-R","u+w",root]);
      rmSync(root,{recursive:true,force:true});rmSync(release.root,{recursive:true,force:true});
    }
  });

  it("proves actual inherited exclusive rollout lock ownership without acquiring it", () => {
    const root=mkdtempSync(join(tmpdir(),"rollout-inherited-proof-"));
    const files=["deploy","rollout","shared","free"].map(name=>join(root,name));
    const fds:number[]=[];
    try {
      for(const file of files) fds.push(openSync(file,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600));
      for(const index of [0,1,2]) {
        const mode=index===2?"--shared":"--exclusive";
        const result=spawnSync("/usr/bin/flock",[mode,"--nonblock","3"],{stdio:["ignore","ignore","ignore",fds[index]]});
        expect(result.status).toBe(0);
      }
      fds.push(openSync(files[0],constants.O_RDWR));
      const program=String.raw`
import importlib.util,sys,os,pathlib
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
m.DEPLOY_LOCK=pathlib.Path(sys.argv[2]);m.ROLLOUT_LOCK=pathlib.Path(sys.argv[3])
pair=((m.DEPLOY_LOCK,3),(m.ROLLOUT_LOCK,4));parent=m.DEPLOY_LOCK.parent
m.require_rollout_lock_identity(parent,pair,os.getuid())
for fd in (3,4): m.require_held_flock(fd)
def refused(action):
    try: action()
    except m.RolloutReceiptError: pass
    else: raise AssertionError("unverified inherited lock accepted")
for fd in (5,6,7): refused(lambda:m.require_held_flock(fd))
refused(lambda:m.require_rollout_lock_identity(parent,((m.DEPLOY_LOCK,4),(m.ROLLOUT_LOCK,3)),os.getuid()))
read=pathlib.Path.read_text
try:
    def missing(path,*args,**kwargs):
        if str(path)=="/proc/self/fdinfo/3": raise FileNotFoundError()
        return read(path,*args,**kwargs)
    pathlib.Path.read_text=missing
    refused(lambda:m.require_held_flock(3))
finally: pathlib.Path.read_text=read
print("verified inherited exclusive OFDs")
`;
      const result=spawnSync("/bin/bash",["-c",'exec /usr/bin/python3 -I -c "$1" "$2" "$3" "$4"',"bash",program,resolve(DEPLOYER),files[0],files[1]],{
        stdio:["ignore","pipe","pipe",...fds],encoding:"utf8",timeout:5000});
      expect(result.status,result.stdout+result.stderr).toBe(0);
      expect(result.stdout).toContain("verified inherited exclusive OFDs");
    } finally {
      for(const fd of fds) closeSync(fd);
      rmSync(root,{recursive:true,force:true});
    }
  });

  it("refuses any legacy rollout sentinel including a dangling alias", () => {
    const root=mkdtempSync(join(tmpdir(),"rollout-sentinel-proof-"));
    const program=String.raw`
import importlib.util,sys,pathlib
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
path=pathlib.Path(sys.argv[2])/".rollout-in-progress"
m.require_sentinel_absent(path)
def refused():
    try: m.require_sentinel_absent(path)
    except m.RolloutReceiptError: pass
    else: raise AssertionError("legacy sentinel admitted")
path.write_text("pending"); refused(); path.unlink()
path.symlink_to(path.parent/"absent"); refused(); path.unlink()
m.require_sentinel_absent(path)
# A missing, aliased or writable parent proves nothing about the sentinel.
root=path.parent
state=root/"state"; path=state/path.name
refused()
(root/"real").mkdir(mode=0o700); state.symlink_to(root/"real"); refused(); state.unlink()
state.mkdir(mode=0o700); m.require_sentinel_absent(path)
state.chmod(0o770); refused(); state.chmod(0o700)
# The parent is renamed away between opening it and looking for the sentinel.
real_stat=m.os.stat
def swapped(name,*args,**kwargs):
    if name==path.name: state.rename(root/"moved"); (root/"moved"/name).write_text("pending")
    return real_stat(name,*args,**kwargs)
m.os.stat=swapped
try: refused()
finally: m.os.stat=real_stat
state.mkdir(mode=0o700); (root/"moved"/path.name).unlink()
def vanished(name,*args,**kwargs):
    if name==path.name: state.rmdir()
    return real_stat(name,*args,**kwargs)
m.os.stat=vanished
try: refused()
finally: m.os.stat=real_stat
`;
    try {
      const result=spawnSync("/usr/bin/python3",["-I","-c",program,resolve(DEPLOYER),root],{encoding:"utf8",timeout:5000});
      expect(result.status,result.stdout+result.stderr).toBe(0);
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  it("accepts an explicit empty inherited provider lock only at the opt-in scalar read", () => {
    const root=mkdtempSync(join(tmpdir(),"desk-inherited-scalar-"));
    const source=join(root,"shared");
    const run=(key:string,optional:string)=>spawnSync("/usr/bin/bash",["-c",
      'set -Eeuo pipefail; source "$1"; read_env_key "$2" "$3" "fallback" "$4"; printf "[%s]" "$resolved_env_value"',
      "bash",resolve("scripts/rollout-agent-bridge.sh"),source,key,optional],{encoding:"utf8"});
    try {
      writeFileSync(source,"BRIDGE_PROVIDER_LOCK=\nDB_PATH=\n");
      expect(run("BRIDGE_PROVIDER_LOCK","allow-empty").status).toBe(0);
      expect(run("BRIDGE_PROVIDER_LOCK","allow-empty").stdout).toBe("[]");
      expect(run("DB_PATH","").status).not.toBe(0);
      expect(run("DB_PATH","allow-empty").status).not.toBe(0);
      expect(run("BRIDGE_PROVIDER_LOCK","").status).not.toBe(0);
      writeFileSync(source,"BRIDGE_PROVIDER_LOCK=invalid lock\n");
      expect(run("BRIDGE_PROVIDER_LOCK","allow-empty").status).not.toBe(0);
      writeFileSync(source,"BRIDGE_PROVIDER_LOCK=claude\n");
      expect(run("BRIDGE_PROVIDER_LOCK","allow-empty").stdout).toBe("[claude]");
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  it("requires the private single initialize answer to match exact installed identity and capabilities", () => {
    const root=mkdtempSync(join(tmpdir(),"private-initialize-proof-"));
    const program=String.raw`
import importlib.util,sys,json
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
identity={"tag":"release-2026.12.27-1","version":"2026.12.27-1","commit":"a"*40}
bridge={"releaseIdentity":identity,"workstreams":1,"workstreamEvents":1,"historyPages":1,"artifacts":1,"deferredCapacity":1}
result={"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"agent-bridge"},
    "agentCapabilities":{"loadSession":True,"_meta":{"agent-bridge":bridge}}}}
def wire(value): return (json.dumps(value)+"\n").encode()
m.validate_private_initialize_response(wire(result),identity,True)
def refused(data,expected=identity,capacity=True):
    try: m.validate_private_initialize_response(data,expected,capacity)
    except RuntimeError: pass
    else: raise AssertionError("invalid initialize readback admitted")
refused(wire(result)+wire(result)); refused(wire(result),dict(identity,commit="b"*40))
refused(wire(dict(result,id=2))); refused(wire(result),capacity=False)
bridge.pop("workstreamEvents"); refused(wire(result))
refused(b"not JSON\n"); refused(b"x"*16385)
print("exact private initialize response verified")
`;
    try {
      const result=spawnSync("/usr/bin/python3",["-I","-B","-c",program,resolve(DEPLOYER)],{encoding:"utf8",timeout:5000});
      expect(result.status,result.stdout+result.stderr).toBe(0);
      expect(result.stdout).toContain("exact private initialize response verified");
    } finally { rmSync(root,{recursive:true,force:true}); }
  });

  it("requires the pinned existing outer lock for first API5 adoption and preserves old and already-managed paths", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-adoption-guard-"));
    const candidate = makeRelease(COMMIT, true), old = makeRelease("a".repeat(40), true, true), missing = makeRelease("b".repeat(40));
    const program = String.raw`
import importlib.util,sys,os,fcntl,json,hashlib
from pathlib import Path
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
root=Path(sys.argv[2]); candidate=Path(sys.argv[3]); commit=sys.argv[4]; sha=sys.argv[5]; old=Path(sys.argv[6]); oldsha=sys.argv[7]; missing=Path(sys.argv[8]); missingsha=sys.argv[9]
m.RELEASE_STAGE_HELPER=Path("scripts/release-stage.py").resolve()
m.ROLLOUT_CONFIG=root/"rollout.conf"; m.ROLLOUT_CONFIG.write_text("environment=fixture\n")
# Actual absence and partial/dangling marker readback. Substitute only
# private root locations/trust for this unprivileged fixture.
m.PROTECTED_APPLIANCE_ROOT=root/"appliance"; m.PROTECTED_CONTROL_UNIT=root/"control.service"
original_trust=m.validate_root_directory
def fixture_trust(path):
    assert path.is_dir() and not path.is_symlink()
m.validate_root_directory=fixture_trust
assert not m.integrated_protected_owner_present()
m.PROTECTED_APPLIANCE_ROOT.mkdir()
manifest=m.PROTECTED_APPLIANCE_ROOT/"PLATFORM-APPLIANCE-MANIFEST.json"
manifest.symlink_to(root/"absent-target")
assert m.integrated_protected_owner_present(); manifest.unlink()
workspace=m.ROLLOUT_CONFIG.parent/"workspace.env"; workspace.write_text("malformed")
assert m.integrated_protected_owner_present(); workspace.unlink()
for name in ("agent-bridge.env","appliance-credential"):
    marker=m.ROLLOUT_CONFIG.parent/name; marker.symlink_to(root/"missing")
    assert m.integrated_protected_owner_present(); marker.unlink()
m.PROTECTED_CONTROL_UNIT.write_text("partial")
assert m.integrated_protected_owner_present(); m.PROTECTED_CONTROL_UNIT.unlink()
assert not m.integrated_protected_owner_present()
m.validate_root_directory=original_trust
state={"managed":False,"prior":False,"capable":False,"integrated":True}; acquired=[]
m.managed_rollout_owner_present=lambda _:state["managed"]
m.integrated_protected_owner_present=lambda:state["integrated"]
m.retained_prior_supports_managed_transaction=lambda:state["prior"]
def platform_guard():
    fd=os.open(root/"outer.lock",os.O_CREAT|os.O_RDWR,0o600)
    fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); acquired.append(fd); return fd
m.load_pinned_protected_desk_projection=lambda:("1"*64,{"protectedRootTransferApiVersion":1},
    {"acquire_installed_protected_adoption_guard":platform_guard} if state["capable"] else {})
with m.first_adoption_guard(candidate,commit,sha) as fd: assert fd is None
assert acquired==[]
state["prior"]=True; state["integrated"]=False
with m.first_adoption_guard(candidate,commit,sha) as fd: assert fd is None
state["integrated"]=True
with m.first_adoption_guard(old,"a"*40,oldsha) as fd: assert fd is None
try:
    with m.first_adoption_guard(missing,"b"*40,missingsha): raise AssertionError("missing candidate source admitted as older")
except m.RolloutReceiptError as error: assert "candidate rollout helper identity unverified" in str(error)
assert acquired==[]
try:
    with m.first_adoption_guard(candidate,commit,sha): raise AssertionError("missing Platform adoption proof admitted")
except m.RolloutReceiptError as error: assert "managed adoption blocked" in str(error)
state["capable"]=True
with m.first_adoption_guard(candidate,commit,sha) as fd:
    assert fd==acquired[-1]; m.require_held_flock(fd)
    competing=os.open(root/"outer.lock",os.O_RDWR)
    try:
        try: fcntl.flock(competing,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: pass
        else: raise AssertionError("outer lock was not retained")
    finally: os.close(competing)
try: os.fstat(fd)
except OSError: pass
else: raise AssertionError("outer guard was not released")
state["managed"]=True; state["capable"]=False
with m.first_adoption_guard(candidate,commit,sha) as fd: assert fd is None
assert len(acquired)==1
# Exact prior file bytes, not a marker or layout-only assertion.
release=root/"prior"; helper=release/"scripts/rollout-agent-bridge.sh"; helper.parent.mkdir(parents=True)
data=Path("scripts/rollout-agent-bridge.sh").read_bytes()
helper.write_bytes(data); helper.chmod(0o555)
(release/"manifest.json").write_text(json.dumps({"schema_version":1,"commit":commit,
    "files":[{"path":"scripts/rollout-agent-bridge.sh","size":len(data),"sha256":hashlib.sha256(data).hexdigest()}]}))
(release/"manifest.json").chmod(0o444)
assert m.retained_transaction_header(release,commit,os.geteuid()).startswith(m.MANAGED_TRANSACTION_HEADER)
helper.chmod(0o755); helper.write_bytes(data.replace(b"TRANSACTION_API=5",b"TRANSACTION_API=4",1)); helper.chmod(0o555)
try: m.retained_transaction_header(release,commit,os.geteuid())
except m.RolloutReceiptError as error: assert "identity mismatch" in str(error)
else: raise AssertionError("corrupt prior API header silently selected legacy")
# Direct legacy entry cannot bypass eligible managed handoff. Use the
# actual verified archive stream, substituting only root owner readback.
@m.contextmanager
def fixture_legacy_lock(production): yield
m.exclusive_deployment_lock=fixture_legacy_lock
m.require_existing_upgrade_current=lambda _:None
m._run_deployment=lambda *_:"legacy fixture"
os.environ.pop("AGENT_BRIDGE_DEPLOY_TEST",None)
state["prior"]=False
assert m.run_deployment(candidate,None)=="legacy fixture"
state["prior"]=True; state["integrated"]=False
assert m.run_deployment(candidate,None)=="legacy fixture"
state["integrated"]=True
assert m.run_deployment(old,None)=="legacy fixture"
try: m.run_deployment(candidate,None)
except RuntimeError as error: assert "existing --handoff" in str(error)
else: raise AssertionError("eligible direct invocation bypassed managed handoff")
print("verified source header and retained outer guard")
`;
    try {
      const result = spawnSync("/usr/bin/python3", ["-I","-B","-c",program,resolve(DEPLOYER),root,
        candidate.archive,COMMIT,candidate.releaseSha,old.archive,old.releaseSha,missing.archive,missing.releaseSha], { encoding:"utf8",timeout:15_000 });
      expect(result.status,result.stdout+result.stderr).toBe(0);
      expect(result.stdout).toContain("verified source header and retained outer guard");
    } finally {
      rmSync(root,{recursive:true,force:true}); rmSync(candidate.root,{recursive:true,force:true}); rmSync(old.root,{recursive:true,force:true}); rmSync(missing.root,{recursive:true,force:true});
    }
  }, 20_000);

  it("executes current staging source bytes even when a timestamp-valid pyc exists", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-stage-loader-"));
    const probe = String.raw`
import importlib.util, os, sys, py_compile, hashlib
from pathlib import Path
spec=importlib.util.spec_from_file_location("agent_bridge_deploy",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
source=Path(sys.argv[2])/"stage.py"
source.write_bytes(b"marker = 'old'\n")
py_compile.compile(str(source),doraise=True,invalidation_mode=py_compile.PycInvalidationMode.TIMESTAMP)
info=source.stat()
source.write_bytes(b"marker = 'new'\n")
os.utime(source,ns=(info.st_atime_ns,info.st_mtime_ns))
assert m.staging_module(source).marker=="new","loader executed stale pyc"
assert m.staging_module(source,hashlib.sha256(source.read_bytes()).hexdigest()).marker=="new"
try: m.staging_module(source,hashlib.sha256(b"marker = 'old'\n").hexdigest())
except RuntimeError as error: assert "pin mismatch" in str(error)
else: raise AssertionError("loader executed source not matching the required pin")
`;
    try {
      const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER), root], { encoding: "utf8" });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("retains both owner locks through a surviving real staging subprocess after the parent is killed", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-stage-lock-owner-"));
    const release = makeRelease();
    const probe = String.raw`
import importlib.util, os, sys, subprocess, time
from pathlib import Path
spec=importlib.util.spec_from_file_location("agent_bridge_deploy",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root=Path(sys.argv[2]); archive=Path(sys.argv[3]); commit=sys.argv[4]
locks=[root/"agent-bridge-deploy.lock",root/"agent-bridge-rollout.lock"]
release_root=root/"releases"; release_root.mkdir()
entered=root/"stage-entered"; resume=root/"stage-resume"
helper=root/"release-stage.py"
source=Path("scripts/release-stage.py").read_text()
gate=f"""
    import time
    Path({str(entered)!r}).write_text(str(os.getpid()))
    deadline=time.monotonic()+8
    while not Path({str(resume)!r}).exists():
        if time.monotonic()>deadline: raise RuntimeError("fixture stage wait timed out")
        time.sleep(0.02)
"""
helper.write_text(source.replace('if __name__ == "__main__":','if __name__ == "__main__":'+gate,1))
owner_code=r"""
import importlib.util, sys
from pathlib import Path
spec=importlib.util.spec_from_file_location("agent_bridge_deploy",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
archive,release_root,helper,deploy,rollout=map(Path,sys.argv[2:])
commit,sha,_=m.validate_archive(archive,None,m.datetime.now(m.timezone.utc),False,stage_helper=helper)
with m._deployment_lock_descriptor(deploy,False) as deploy_fd:
    with m._deployment_lock_descriptor(rollout,False) as rollout_fd:
        m.stage_verified_archive(archive,commit,sha,release_root,helper,False,lock_fds=(deploy_fd,rollout_fd))
"""
owner=subprocess.Popen([sys.executable,"-c",owner_code,sys.argv[1],str(archive),str(release_root),str(helper),*[str(path) for path in locks]],stdout=subprocess.DEVNULL)
def wait_for(predicate,what):
    deadline=time.monotonic()+6
    while not predicate():
        if time.monotonic()>deadline: raise AssertionError(what)
        time.sleep(0.02)
try:
    wait_for(entered.exists,"actual stage child did not start")
    owner.kill(); owner.wait(timeout=5)
    for path in locks:
        try:
            with m._deployment_lock_descriptor(path,False,blocking=False): pass
        except BlockingIOError: pass
        else: raise AssertionError("surviving stage child lost owner lock: "+path.name)
finally:
    if owner.poll() is None: owner.kill(); owner.wait(timeout=5)
    resume.touch()
    wait_for(lambda:(release_root/f".{commit}.staging-provenance.json").is_file(),"actual stage child did not finish")
    def both_unlocked():
        try:
            with m._deployment_lock_descriptor(locks[0],False,blocking=False):
                with m._deployment_lock_descriptor(locks[1],False,blocking=False): return True
        except BlockingIOError: return False
    wait_for(both_unlocked,"stage child did not release owner locks")
print("real stage child retained both owner locks")
`;
    try {
      const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER), root, release.archive, COMMIT], {
        encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_RELEASE_STAGE_TEST: "1", PYTHONDONTWRITEBYTECODE: "1" },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("real stage child retained both owner locks");
    } finally {
      const staged = join(root, "releases", COMMIT);
      if (existsSync(staged)) execFileSync("chmod", ["-R", "u+w", staged]);
      rmSync(root, { recursive: true, force: true }); rmSync(release.root, { recursive: true, force: true });
    }
  }, 20_000);

  it("reproves actual readable guest DB provenance under the inherited guest lock", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-guest-provenance-"));
    const identity = "1735d547-5246-4a5d-9415-464ce59674d9";
    const databases: string[] = [];
    try {
      mkdirSync(join(root, "db"));
      for (const [name, role] of [["interactive", "interactive"], ["worker", "shared"], ["health", "health"]] as const) {
        const path = join(root, "db", name + ".sqlite");
        const db = openDb(path, { databaseRole: role });
        try {
          db.setSetting("agent_bridge_installation_id", identity);
          db.setSetting("agent_bridge_database_provenance", JSON.stringify({ schemaVersion: 1, source: "fresh-install", role, path, installationId: identity }));
          db.raw.pragma("wal_checkpoint(TRUNCATE)");
        } finally { db.close(); }
        databases.push(path);
      }
      const hashes = databases.map(path => sha256(readFileSync(path)));
      // Disposable compiled source fixture, not an installed release image.
      const release = join(root, "release");
      mkdirSync(join(release, "dist"), { recursive: true });
      writeFileSync(join(release, "package.json"), JSON.stringify({ type: "module" }));
      symlinkSync(resolve("node_modules"), join(release, "node_modules"));
      execFileSync("./node_modules/.bin/esbuild", ["src/db.ts", "--bundle", "--platform=node", "--format=esm", "--packages=external", `--outfile=${join(release, "dist/db.js")}`]);
      chmodSync(join(release, "dist/db.js"), 0o444);
      const probe = String.raw`
import fcntl,importlib.util,os,pathlib,sys,stat
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
root=pathlib.Path(sys.argv[2]); release=pathlib.Path(sys.argv[3]); node=str(pathlib.Path(sys.argv[4]).resolve()); identity=sys.argv[5]; dbs=sys.argv[6:]
m.GUEST_BRIDGE_ENV=root/"bridge.env";m.GUEST_BRIDGE_ENV.write_text("fixture\n");m.GUEST_BRIDGE_ENV.chmod(0o600)
m.GUEST_ROLLOUT_LOCK=root/".agent-bridge-release-transaction.lock";m.GUEST_DB_ROOT=root/"db"
bin=root/"bin";bin.mkdir();runuser=bin/"runuser";runuser.write_text('#!/bin/sh\nshift 3\nexec "$@"\n');runuser.chmod(0o700)
os.environ["AGENT_BRIDGE_ROLLOUT_TEST_ROOT"]=str(root)
roles=[]
for index,(path,role) in enumerate(zip(dbs,("interactive","shared","health"))):
    st=os.stat(path); parent=os.stat(os.path.dirname(path))
    roles.append({"databaseIndex":index,"role":role,"path":path,"mode":stat.S_IMODE(st.st_mode),"databaseUid":st.st_uid,"databaseGid":st.st_gid,
                  "parentDevice":parent.st_dev,"parentInode":parent.st_ino,"parentMode":stat.S_IMODE(parent.st_mode),"parentUid":parent.st_uid,"parentGid":parent.st_gid})
unit="agent-bridge-outward-capacity.service"
profile={"config":m.GUEST_BRIDGE_ENV,"installationIdentity":identity,"units":[unit],"databases":dbs,
         "values":{"runtime_user":"agentbridge","node_bin":node}}
inventory={"roles":roles,"resolvingUnits":{dbs[0]:[unit],dbs[1]:[],dbs[2]:[]},"primaryByUnit":{unit:dbs[0]},"autonomyByUnit":{},"auxiliaryUnits":[]}
fd=os.open(m.GUEST_ROLLOUT_LOCK,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600);fcntl.flock(fd,fcntl.LOCK_EX)
try:
    owner=m.RolloutReceiptStore(profile,((m.GUEST_ROLLOUT_LOCK,fd),))
    m.verify_guest_readable_database_provenance(owner,release,inventory)
    entry=release/"dist/db.js"; entry.chmod(0o644)
    try: m.verify_guest_readable_database_provenance(owner,release,inventory)
    except m.RolloutReceiptError: pass
    else: raise AssertionError("writable compiled guest proof admitted")
    finally: entry.chmod(0o444)
    profile["installationIdentity"]="193b3e91-3707-4960-96ed-2ec251b6343f"
    try: m.verify_guest_readable_database_provenance(owner,release,inventory)
    except m.RolloutReceiptError: pass
    else: raise AssertionError("wrong host UUID admitted")
    assert owner.read() is None
finally: os.close(fd)
`;
      const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER), root, release, process.execPath, identity, ...databases], { encoding: "utf8" });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain(identity);
      expect(databases.map(path => sha256(readFileSync(path)))).toEqual(hashes);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("binds private guest Desk readiness without a fabricated Platform artifact or raw host UUID", () => {
    const probe = String.raw`
import hashlib,importlib.util,pathlib,sys
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
identity="1735d547-5246-4a5d-9415-464ce59674d9"
current=pathlib.Path("/opt/agent-bridge/releases/current")
db="/var/lib/agent-bridge/interactive.sqlite"; capacity="agent-bridge-outward-capacity.service"
profile={"config":pathlib.Path("/etc/agent-bridge/bridge.env"),"current":current,"databases":[db],
         "values":{"node_bin":"/opt/node/bin/node"},"installationIdentity":identity}
binding={"projectionSha256":"a"*64,"installationIdentitySha256":hashlib.sha256(identity.encode()).hexdigest(),
    "uid":1000,"gid":1000,"environment":{"BRIDGE_PROJECT_DIR":"/apps","BRIDGE_ACP_WORKSPACE_ROOT":"/apps",
    "DB_PATH":db,"NODE_BIN":"/opt/node/bin/node","BRIDGE_CURRENT_RELEASE_DIR":str(current),
    "INTERACTIVE_CLI_CHAIN":"codex,claude","INTERACTIVE_DEFAULT_CLI":"codex","BRIDGE_EXECUTION_MODE":"trusted"}}
inventory={"primaryByUnit":{capacity:db}}
assert m.validate_protected_desk_binding(binding,profile,inventory)==binding
def denied(value,chosen=profile):
    try: m.validate_protected_desk_binding(value,chosen,inventory)
    except m.RolloutReceiptError: pass
    else: raise AssertionError("unverified guest readiness binding admitted")
denied(dict(binding,platformArtifact="b"*64))
denied(dict(binding,installationIdentitySha256="b"*64))
denied(binding,dict(profile,installationIdentity="193b3e91-3707-4960-96ed-2ec251b6343f"))
denied(dict(binding,environment=dict(binding["environment"],AGENT_BRIDGE_INSTALLATION_ID=identity)))
denied(dict(binding,environment=dict(binding["environment"],DB_PATH="/unknown.sqlite")))
denied(dict(binding,environment=dict(binding["environment"],BRIDGE_PROJECT_DIR="/other")))
denied(dict(binding,environment=dict(binding["environment"],BRIDGE_EXECUTION_MODE="safe")))
denied(binding,dict(profile,config=pathlib.Path("/etc/agent-bridge/rollout.conf")))
`;
    const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER)], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("binds inactive known guest databases without inventing resolving units", () => {
    const probe = String.raw`
import importlib.util,pathlib,sys
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
m.GUEST_BRIDGE_ENV=pathlib.Path("/etc/agent-bridge/bridge.env")
m.GUEST_DB_ROOT=pathlib.Path("/var/lib/agent-bridge")
interactive,worker,health=map(str,[m.GUEST_DB_ROOT/name for name in ("interactive.sqlite","worker.sqlite","health.sqlite")])
capacity="agent-bridge-outward-capacity.service"
profile={"config":m.GUEST_BRIDGE_ENV,"units":[capacity],"databases":[interactive,worker,health]}
inventory={"roles":[{"path":interactive,"role":"interactive"},{"path":worker,"role":"shared"},{"path":health,"role":"health"}],
    "primaryByUnit":{capacity:interactive},"autonomyByUnit":{},"resolvingUnits":{interactive:[capacity],worker:[],health:[]},"auxiliaryUnits":[]}
m.validate_managed_associations(inventory,profile)
def denied(value,chosen):
    try: m.validate_managed_associations(value,chosen)
    except m.RolloutReceiptError: pass
    else: raise AssertionError("unbound database association admitted")
denied(inventory,dict(profile,config=pathlib.Path("/etc/agent-bridge/rollout.conf")))
denied(dict(inventory,roles=[inventory["roles"][0],dict(inventory["roles"][1],role="interactive"),inventory["roles"][2]]),profile)
denied(dict(inventory,roles=[inventory["roles"][0],dict(inventory["roles"][1],path="/unknown.sqlite"),inventory["roles"][2]],
    resolvingUnits={interactive:[capacity],"/unknown.sqlite":[],health:[]}),profile)
denied(dict(inventory,primaryByUnit={capacity:worker},resolvingUnits={interactive:[],worker:[capacity],health:[]}),profile)
`;
    const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER)], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("uses the existing single guest lock for the shared receipt owner", () => {
    const probe = String.raw`
import fcntl, importlib.util, os, pathlib, subprocess, sys, tempfile, uuid
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with tempfile.TemporaryDirectory(prefix="bridge-guest-lock-") as temp:
    root=pathlib.Path(temp)
    etc=root/"etc/agent-bridge"; etc.mkdir(parents=True,mode=0o700)
    opt=root/"opt"; opt.mkdir()
    # Fixture replaces fixed canonical paths, not a runtime override.
    m.GUEST_BRIDGE_ENV=etc/"bridge.env"
    m.GUEST_ROLLOUT_LOCK=opt/".agent-bridge-release-transaction.lock"
    m.GUEST_BRIDGE_ENV.write_text("DB_PATH=/var/lib/agent-bridge/interactive.sqlite\n")
    m.GUEST_BRIDGE_ENV.chmod(0o600)
    lock=os.open(m.GUEST_ROLLOUT_LOCK,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
    other=os.open(m.GUEST_ROLLOUT_LOCK,os.O_RDWR|os.O_NOFOLLOW)
    try:
        # Exactly the existing shell owner: flock subprocess acquires
        # same inherited open file description, then exits.
        subprocess.run(["/usr/bin/flock","-x",str(lock)],pass_fds=(lock,),check=True)
        profile={"config":m.GUEST_BRIDGE_ENV}
        owner=m.RolloutReceiptStore(profile,((m.GUEST_ROLLOUT_LOCK,lock),))
        assert owner.read() is None
        # Existing Bash ABI carries two descriptor slots only for close
        # before runuser; guest duplicates one actual held OFD, not locks.
        fake_runuser=root/"runuser"
        fake_runuser.write_text("#!/bin/sh\nshift 3\nexec \"$@\"\n")
        fake_runuser.chmod(0o700)
        with m.managed_runtime_lock_fds(owner) as fds:
            assert len(fds)==2 and fds[0]!=fds[1]
            assert os.fstat(fds[0]).st_ino==os.fstat(fds[1]).st_ino
            for fd in fds: m.require_held_flock(fd)
            program="import os,sys; assert all(not os.path.exists('/proc/self/fd/'+fd) for fd in sys.argv[1:])"
            command=["/usr/bin/bash","-c",'source "$1"; managed_deploy_fd="$2"; managed_rollout_fd="$3"; runuser_cmd="$4"; runtime_user=agentbridge; shift 4; run_as_runtime "$@"',
                     "bash",str(pathlib.Path(sys.argv[1]).with_name("rollout-agent-bridge.sh")),*map(str,fds),
                     str(fake_runuser),sys.executable,"-c",program,*map(str,fds)]
            subprocess.run(command,pass_fds=fds,check=True)
            duplicate=fds[1]
        try: os.fstat(duplicate)
        except OSError: pass
        else: raise AssertionError("duplicate guest descriptor leaked")
        m.require_held_flock(lock)
        wrong=m.RolloutReceiptStore(profile,((m.GUEST_ROLLOUT_LOCK,other),))
        try: wrong.read()
        except m.RolloutReceiptError: pass
        else: raise AssertionError("same inode but no inherited held OFD was accepted")
        wrong=m.RolloutReceiptStore({"config":etc/"rollout.conf"},((m.GUEST_ROLLOUT_LOCK,lock),))
        try: wrong.read()
        except m.RolloutReceiptError: pass
        else: raise AssertionError("guest lock granted protected receipt authority")
        receipt={"version":1,"transactionId":str(uuid.uuid4()),"phase":"draining","previousCommit":"a"*40,
          "candidateCommit":"b"*40,"artifactSha256":"c"*64,"roles":[{"databaseIndex":0,"role":"interactive"}],
          "precontainmentManifestSha256":"d"*64,"backupManifestSha256":None,"activeCommit":None,"acceptedAt":None,"outcome":None}
        assert owner._publish(receipt,first=True)==receipt
        assert owner.read()==receipt
        # A live consequential child inherits the same OFD; closing the
        # parent's handle must not release it for the next guest worker.
        child=subprocess.Popen([sys.executable,"-c","import sys;sys.stdin.read()"],stdin=subprocess.PIPE,pass_fds=(lock,))
        os.close(lock);lock=-1
        try:
            try: fcntl.flock(other,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError: pass
            else: raise AssertionError("guest lock released before child exit")
        finally:
            child.stdin.close();assert child.wait(timeout=5)==0
        fcntl.flock(other,fcntl.LOCK_EX|fcntl.LOCK_NB)
        assert wrong.profile["config"]!=m.GUEST_BRIDGE_ENV
        successor=m.RolloutReceiptStore(profile,((m.GUEST_ROLLOUT_LOCK,other),))
        assert successor.read()==receipt
    finally:
        if lock>=0: os.close(lock)
        os.close(other)
`;
    const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER)], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it.each(["success", "failed-migration", "abandon", "candidate-start", "candidate-smoke-failure", "candidate-start-signalled", "candidate-activation-failure", "controller-success", "controller-early-recovery", "controller-accepted-write-uncertain"])("binds the private receipt and actual offline database cohort (%s)", (scenario) => {
    const release = makeRelease(COMMIT, true);
    const candidate = makeRelease("a".repeat(40), true);
    const systemdFixture = createFixture();
    useLegacyBotInventory(systemdFixture);
    const root = mkdtempSync(join(systemdFixture.root, "bridge-owner-foundation-"));
    const idleBundle = join(systemdFixture.root, "idle-maintenance-bundled.mjs");
    execFileSync("./node_modules/.bin/esbuild", [resolve("scripts/idle-maintenance.ts"), "--bundle", "--platform=node", "--format=esm", "--packages=external", `--outfile=${idleBundle}`]);
    if (scenario.startsWith("controller-")) {
      // An admitted managed prior already has its own current schema.
      const primary = openDb(systemdFixture.dbPaths[3], { databaseRole: "interactive" });
      try { primary.setSetting("rollout-controller-fixture", "retained"); } finally { primary.close(); }
      openDb(systemdFixture.dbPaths[0], { databaseRole: "interactive" }).close();
    }
    if (scenario === "abandon") {
      const primary = openDb(systemdFixture.dbPaths[3], { databaseRole: "interactive" });
      try {
        const identity = { surfaceIdentity: "acp:outward", chatKey: "draining" };
        primary.insertRun("fixture-draining", identity, "claude");
        primary.enqueueMsg(identity.surfaceIdentity, identity.chatKey, { prompt: "retained queue", chatId: "draining", chatType: "acp" });
        primary.setSetting("run-continuation:v1:drain-fixture", JSON.stringify({
          version: 1, id: "drain-fixture", originRunId: "fixture-draining", ...identity, provider: "claude",
          reason: "retained wake", requestedAt: "2026-12-27T05:00:00.000Z", dueAt: "2026-12-27T06:00:00.000Z",
          expiresAt: "2026-12-27T08:00:00.000Z", state: "pending", delivery: { chatId: "draining", chatType: "acp" },
        }));
      } finally { primary.close(); }
      openDb(systemdFixture.dbPaths[0], { databaseRole: "interactive" }).close();
    }
    const probe = String.raw`
import importlib.util, os, sys, json, stat, shutil, hashlib, subprocess
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root=Path(sys.argv[2]); archive=Path(sys.argv[3]); previous=sys.argv[4]; archive_sha=sys.argv[5]
candidate=Path(sys.argv[6]); candidate_sha=sys.argv[7]; systemd_root=Path(sys.argv[8]); scenario=sys.argv[12]
os.environ["AGENT_BRIDGE_ROLLOUT_TEST_ROOT"]=str(systemd_root)
# Route only the exact idle status command through the actual bundled CLI
# (the legacy fake manager retains its existing acquire/release fixtures).
runuser=systemd_root/"bin/runuser"; source=runuser.read_text()
needle='if [ "${"$"}{1:-}" = -- ]; then shift; fi'
replacement=needle+'\nif [[ "${"$"}{2:-}" == */tsx/dist/cli.mjs && "${"$"}{3:-}" == */scripts/idle-maintenance.ts && "${"$"}{4:-}" == status ]]; then exec "$1" "'+str(systemd_root/"idle-maintenance-bundled.mjs")+'" "${"$"}{@:4}"; fi'
assert needle in source; runuser.write_text(source.replace(needle,replacement,1))

# The fixture uses the caller's own UID in place of installed root ownership.
# Real files, prior-stage verification, hashes, locks and receipt operations.
def fixture_private_file(path, executable):
    info=path.lstat()
    assert stat.S_ISREG(info.st_mode) and info.st_uid==os.geteuid() and not info.st_mode&0o022
    assert not executable or info.st_mode&0o111
m.validate_private_file=fixture_private_file
etc=root/"etc"; etc.mkdir(mode=0o700)
releases=root/"releases"; releases.mkdir()
backup=root/"backup"; backup.mkdir(mode=0o700)
logs=root/"logs"; logs.mkdir(mode=0o700)
data=root/"data"; data.mkdir(mode=0o750)
locks=systemd_root/"run/lock"; locks.mkdir(parents=True,exist_ok=True)
m.DEPLOY_LOCK=locks/"agent-bridge-deploy.lock"; m.ROLLOUT_LOCK=locks/"agent-bridge-rollout.lock"
m.ROLLOUT_CONFIG=etc/"rollout.conf"
m.RELEASE_STAGE_HELPER=root/"release-stage"
shutil.copy2("scripts/release-stage.py",m.RELEASE_STAGE_HELPER); m.RELEASE_STAGE_HELPER.chmod(0o700)
stage=m.staging_module(m.RELEASE_STAGE_HELPER)
stage.stage(archive,releases,previous,archive_sha,archive.stat().st_size)
(releases/"current").symlink_to(previous)
m.HELPER_REFRESH_MAP=tuple((relative,str(root/Path(installed).name),pin) for relative,installed,pin in m.HELPER_REFRESH_MAP)
for relative,installed,pin in m.HELPER_REFRESH_MAP:
    shutil.copy2(releases/previous/relative,installed); Path(installed).chmod(0o700)
dbs=[Path(sys.argv[9]),Path(sys.argv[10])]
units=["agent-bridge-bot.service","agent-bridge-outward-capacity.service"]
defaults=systemd_root/"etc/default"
(defaults/"agent-bridge-release").write_text(f"BRIDGE_CURRENT_RELEASE_DIR={releases/'current'}\n")
(defaults/"agent-bridge-bot").write_text(f"DB_PATH={dbs[0]}\nAGENT_BRIDGE_AUTONOMY_DB_PATH={dbs[1]}\n")
(defaults/"agent-bridge-outward-capacity").write_text(f"DB_PATH={dbs[0]}\n")
values={"release_root":str(releases),"current_pointer":str(releases/"current"),
        "environment":"fixture","runtime_user":"agentbridge","node_bin":str(Path(sys.argv[11]).resolve()),
        "backup_dir":str(backup),"log_dir":str(logs),"release_stage_sha256":m.digest(m.RELEASE_STAGE_HELPER)}
values.update({pin:m.digest(Path(installed)) for _,installed,pin in m.HELPER_REFRESH_MAP})
def write_config():
    m.ROLLOUT_CONFIG.write_text("".join(f"{key}={value}\n" for key,value in values.items())+
        "".join(f"unit={unit}\n" for unit in units)+"".join(f"database={db}\n" for db in dbs))
    m.ROLLOUT_CONFIG.chmod(0o600)
write_config()
def denied(operation,message):
    try: operation()
    except (RuntimeError, OSError, ValueError) as error:
        assert message in str(error),(str(error),message)
    else: raise AssertionError("expected refusal: "+message)
profile=m.read_transaction_profile(m.ROLLOUT_CONFIG)
def fixture_desk_binding(owner, release, inventory):
    assert release==releases/candidate_commit,"protected Desk binding must use the verified candidate scalar owner"
    return {"projectionSha256":"1"*64,"platformArtifact":"2"*64,"uid":os.getuid(),"gid":os.getgid(),
        "environment":{"BRIDGE_PROJECT_DIR":str(data),"BRIDGE_ACP_WORKSPACE_ROOT":str(data),"DB_PATH":str(dbs[0]),
          "NODE_BIN":owner.profile["values"]["node_bin"],"BRIDGE_CURRENT_RELEASE_DIR":str(releases/"current"),
          "AGENT_BRIDGE_INSTALLATION_ID":"fixture-installation","INTERACTIVE_CLI_CHAIN":"codex,claude","INTERACTIVE_DEFAULT_CLI":"codex"}}
m.read_protected_desk_binding=fixture_desk_binding
original_runtime=values["runtime_user"]; values["runtime_user"]="root"; write_config()
denied(lambda:m.read_transaction_profile(m.ROLLOUT_CONFIG),"managed runtime account must exist and be nonroot")
values["runtime_user"]=original_runtime; write_config()
original_units=units[:]
for forbidden in ("agent-bridge-platform.service","agent-bridge-control-plane.service","agent-bridge-unrelated.service","agent-bridge-tmp-cleanup.service"):
    units[:]=[forbidden]; write_config()
    denied(lambda:m.read_transaction_profile(m.ROLLOUT_CONFIG),"invalid fixed rollout units")
units[:]=original_units; write_config()
for legacy_key in ("project_dir","legacy_database"):
    values[legacy_key]=str(root); write_config()
    denied(lambda:m.read_transaction_profile(m.ROLLOUT_CONFIG),"unsupported or duplicate fixed rollout configuration")
    del values[legacy_key]; write_config()
assert m.read_transaction_profile(m.ROLLOUT_CONFIG)==profile
assert m.verify_prior_helper_cohort(profile,previous)==archive_sha
# A valid pin to the old staging implementation does not prove durable
# artifact publication. Installed stage bootstrap must precede activation.
old_stage=m.RELEASE_STAGE_HELPER.read_bytes(); old_stage_pin=values["release_stage_sha256"]
m.RELEASE_STAGE_HELPER.write_bytes(old_stage.replace(b"DURABLE_STAGING_SUPPORTED = True",b"DURABLE_STAGING_SUPPORTED = False"))
values["release_stage_sha256"]=m.digest(m.RELEASE_STAGE_HELPER); write_config()
denied(lambda:m.verify_prior_helper_cohort(m.read_transaction_profile(m.ROLLOUT_CONFIG),previous),"durable staging")
m.RELEASE_STAGE_HELPER.write_bytes(old_stage); values["release_stage_sha256"]=old_stage_pin; write_config()
relative,installed,pin=m.HELPER_REFRESH_MAP[0]
helper=Path(installed); original=helper.read_bytes(); old_pin=values[pin]
helper.write_bytes(original+b"\n# mixed helper")
denied(lambda:m.verify_prior_helper_cohort(profile,previous),"previous release helper cohort mismatch")
# Even internally consistent installed pin + config cannot replace the
# exact retained previous artifact's manifest-bound helper.
values[pin]=m.digest(helper); write_config()
mixed=m.read_transaction_profile(m.ROLLOUT_CONFIG)
denied(lambda:m.verify_prior_helper_cohort(mixed,previous),"previous release helper cohort mismatch")
helper.write_bytes(original); values[pin]=old_pin; write_config()
profile=m.read_transaction_profile(m.ROLLOUT_CONFIG)
roles=[]
for index,db in enumerate(dbs):
    info,parent=db.stat(),db.parent.stat()
    roles.append({"databaseIndex":index,"role":"interactive","path":str(db),
        "mode":stat.S_IMODE(info.st_mode),"databaseUid":info.st_uid,"databaseGid":info.st_gid,
        "parentDevice":parent.st_dev,"parentInode":parent.st_ino,"parentMode":stat.S_IMODE(parent.st_mode),
        "parentUid":parent.st_uid,"parentGid":parent.st_gid})
with m._deployment_lock_descriptor(m.DEPLOY_LOCK,False) as deploy_fd:
    with m._deployment_lock_descriptor(m.ROLLOUT_LOCK,False,blocking=False) as rollout_fd:
        owner=m.RolloutReceiptStore(profile,((m.DEPLOY_LOCK,deploy_fd),(m.ROLLOUT_LOCK,rollout_fd)))
        wrong=m.RolloutReceiptStore(profile,((m.ROLLOUT_LOCK,rollout_fd),(m.DEPLOY_LOCK,deploy_fd)))
        denied(wrong.read,"both exact rollout locks required")
        assert owner.read() is None
        # Actual existing archive-stream validation, staging and the shared
        # shell readback; no receipt, pointer, DB or helper effects.
        candidate_commit,candidate_digest,_=m.validate_archive(candidate,None,m.datetime.now(m.timezone.utc),False,stage_helper=m.RELEASE_STAGE_HELPER)
        assert candidate_commit=="a"*40 and candidate_digest==candidate_sha
        # A pre-floor shell is never sourced (it would execute top-level).
        old_release=root/"pre-floor"; old_scripts=old_release/"scripts"; old_scripts.mkdir(parents=True)
        old_helper=old_scripts/"rollout-agent-bridge.sh"
        old_helper.write_text(f"#!/usr/bin/env bash\ntouch {root/'unsafe-source-effect'}\n")
        old_helper.chmod(0o555); old_scripts.chmod(0o555); old_release.chmod(0o555)
        try:
            denied(lambda:m.managed_inventory_source(old_release),"compatibility floor")
            assert not (root/"unsafe-source-effect").exists()
            old_helper.chmod(0o755)
            old_helper.write_text("#!/usr/bin/env bash\n# AGENT_BRIDGE_ROLLOUT_INVENTORY_API=1\n")
            old_helper.chmod(0o555)
            assert m.managed_inventory_source(old_release)==old_helper
            denied(lambda:m.managed_containment_source(old_release),"managed transaction compatibility floor")
            old_helper.chmod(0o755)
            old_helper.write_text("#!/usr/bin/env bash\n# AGENT_BRIDGE_ROLLOUT_INVENTORY_API=1\n# AGENT_BRIDGE_ROLLOUT_TRANSACTION_API=1\n")
            old_helper.chmod(0o555)
            denied(lambda:m.managed_containment_source(old_release),"managed transaction compatibility floor")
        finally:
            old_release.chmod(0o755); old_scripts.chmod(0o755); old_helper.chmod(0o755)
        os.environ["FAKE_ENVIRONMENT_FILES_MODE"]="extra"
        denied(lambda:m.prepare_managed_transaction(owner,candidate,candidate_commit,candidate_digest),"effective inventory readback refused")
        del os.environ["FAKE_ENVIRONMENT_FILES_MODE"]
        assert owner.read() is None and os.readlink(releases/"current")==previous
        # Existing prior prepared receipt is a real compatibility floor, not
        # permission to repair/commit the active component cohort online.
        calls=[]; original_run=m.subprocess.run
        def observe(argv,*args,**kwargs):
            if len(argv)>1 and str(argv[1]).endswith("release-activate.py"): calls.append((argv,kwargs.get("pass_fds")))
            return original_run(argv,*args,**kwargs)
        m.subprocess.run=observe
        os.environ["AGENT_BRIDGE_RELEASE_ACTIVATE_TEST"]="1"
        denied(lambda:m.prepare_managed_transaction(owner,candidate,candidate_commit,candidate_digest),"prior host component preparation")
        assert not any("--prepare-host-components" in argv for argv,_ in calls)
        prepared_root=releases/".host-components-prepared"; prepared_root.mkdir(mode=0o700)
        prior_prepared=prepared_root/(previous+".json")
        prior_prepared.write_text(json.dumps({"schema_version":1,"commit":"c"*40,"components":[]})); prior_prepared.chmod(0o400)
        denied(lambda:m.prepare_managed_transaction(owner,candidate,candidate_commit,candidate_digest),"prior host component preparation")
        prior_prepared.chmod(0o600); prior_prepared.write_text(json.dumps({"schema_version":1,"commit":previous,"components":[]})); prior_prepared.chmod(0o400)
        calls.clear()
        capacity_calls=[]; actual_capacity=m.admit_managed_capacity
        def observe_capacity(*args):
            capacity_calls.append((args[-1],len(calls)))
            return actual_capacity(*args)
        m.admit_managed_capacity=observe_capacity
        prepared=m.prepare_managed_transaction(owner,candidate,candidate_commit,candidate_digest)
        assert capacity_calls==[("host",0),("final",2)]
        assert len(calls)==2 and "--check-active-host-components" in calls[0][0]
        assert "--prepare-host-components" in calls[1][0] and calls[1][0][-2]==candidate_commit
        assert all(fds==(deploy_fd,rollout_fd) for _,fds in calls)
        calls.clear()
        def final_shortfall(*args):
            if args[-1]!="final": return actual_capacity(*args)
            os.environ["AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES"]="1"
            try: return actual_capacity(*args)
            finally: del os.environ["AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES"]
        m.admit_managed_capacity=final_shortfall
        try: m.prepare_managed_transaction(owner,candidate,candidate_commit,candidate_digest)
        except m.DeploymentDeferred as error: assert error.reason=="disk_headroom_insufficient"
        else: raise AssertionError("managed preparation accepted final capacity shortfall")
        assert len(calls)==2 and "--prepare-host-components" in calls[1][0]
        assert owner.read() is None and os.readlink(releases/"current")==previous
        m.subprocess.run=original_run; m.admit_managed_capacity=actual_capacity
        # Legacy implicit auxiliary capacity must not become an unbound
        # stop target for the managed private inventory.
        implicit=systemd_root/"systemd/agent-bridge-outward-capacity.service"
        existed=implicit.exists()
        if not existed: implicit.write_text("# Managed by Agent Bridge outward-capacity host component\n")
        bot_profile=dict(profile,units=[units[0]])
        bot_owner=m.RolloutReceiptStore(bot_profile,((m.DEPLOY_LOCK,deploy_fd),(m.ROLLOUT_LOCK,rollout_fd)))
        try:
            denied(lambda:m.read_managed_inventory(bot_owner,releases/previous,releases/candidate_commit),"effective inventory readback refused")
        finally:
            if not existed: implicit.unlink()
        assert prepared["previousCommit"]==previous and prepared["roles"]==roles
        bad_node=root/"bad-node"; leaked=root/"bad-node-runtime"
        bad_node.write_text("#!/usr/bin/bash\nif [[ $1 == -p && $2 == process.versions.node ]]; then echo 24.22.0; exit 0; fi\ntouch "+str(leaked)+"\nexit 99\n"); bad_node.chmod(0o700)
        good_node=values["node_bin"]; values["node_bin"]=str(bad_node); write_config()
        bad_owner=m.RolloutReceiptStore(m.read_transaction_profile(m.ROLLOUT_CONFIG),((m.DEPLOY_LOCK,deploy_fd),(m.ROLLOUT_LOCK,rollout_fd)))
        action_log=systemd_root/"actions.log"; before_probe=action_log.read_text()
        denied(lambda:m.read_managed_db_preflight(bad_owner,releases/candidate_commit,prepared),"configured Node security floor")
        new_actions=action_log.read_text()[len(before_probe):].splitlines()
        assert new_actions==[f"runuser:--user {values['runtime_user']} -- /usr/bin/env -i PATH=/usr/bin:/bin {bad_node} -p process.versions.node"],new_actions
        assert not leaked.exists() and owner.read() is None
        values["node_bin"]=good_node; write_config()
        assert prepared["resolvingUnits"]=={str(dbs[0]):units,str(dbs[1]):[units[0]]}
        assert prepared["primaryByUnit"]=={unit:str(dbs[0]) for unit in units}
        assert prepared["autonomyByUnit"]=={units[0]:str(dbs[1])}
        assert prepared["auxiliaryUnits"]==[]
        assert prepared["preflight"]["inspect"]["mode"]=="inspect"
        assert [row["path"] for row in prepared["preflight"]["inspect"]["databases"]]==[str(db) for db in dbs]
        assert prepared["preflight"]["growth"]=={str(db):("none" if scenario=="abandon" or scenario.startswith("controller-") else "copy") for db in dbs}
        assert prepared["preflight"]["hostCapacity"]==""
        assert "database_backup=" in prepared["preflight"]["finalCapacity"]
        assert ("migration_growth=" in prepared["preflight"]["finalCapacity"])==(scenario!="abandon" and not scenario.startswith("controller-"))
        # Zero declared components in this fixture. Final capacity is a
        # distinct boundary; a proven shortfall is safe deferral before drain.
        os.environ["AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES"]="1"
        try:
            m.admit_managed_capacity(owner,releases/previous,releases/candidate_commit,prepared["preflight"]["growth"],"final")
        except m.DeploymentDeferred as error: assert error.reason=="disk_headroom_insufficient"
        else: raise AssertionError("unadmitted final capacity did not defer")
        del os.environ["AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES"]
        final=m.admit_managed_capacity(owner,releases/previous,releases/candidate_commit,prepared["preflight"]["growth"],"final")
        assert "database_backup=" in final and ("migration_growth=" in final)==(scenario!="abandon" and not scenario.startswith("controller-"))
        assert owner.read() is None
        private_actions=(systemd_root/"actions.log").read_text()
        assert " inspect --evidence -" in private_actions and " growth --evidence -" in private_actions
        assert owner.read() is None and os.readlink(releases/"current")==previous
        assert (releases/candidate_commit/"manifest.json").is_file()
        assert m.digest(m.ROLLOUT_CONFIG)==profile["configSha256"] and helper.read_bytes()==original
        assert "systemctl:stop" not in (systemd_root/"actions.log").read_text()
        import copy
        invalid=copy.deepcopy(prepared); invalid["roles"].reverse()
        denied(lambda:owner.begin(previous,candidate_commit,candidate_digest,invalid),"physical rollout inventory differs")
        invalid=copy.deepcopy(prepared); invalid["primaryByUnit"][units[0]]=str(dbs[1])
        denied(lambda:owner.begin(previous,candidate_commit,candidate_digest,invalid),"managed database associations")
        denied(lambda:owner.begin(previous,candidate_commit,"b"*64,prepared),"managed prepared artifact identity changed")
        assert owner.read() is None
        sentinel=logs/".rollout-in-progress"; sentinel.touch()
        denied(lambda:owner.begin(previous,candidate_commit,candidate_digest,prepared),"legacy rollout sentinel")
        sentinel.unlink()
        import sqlite3
        conn=sqlite3.connect(str(dbs[0]))
        conn.execute("insert into settings values (?,?)",("agent-bridge:idle-maintenance:v1","malformed-marker")); conn.commit(); conn.close()
        denied(lambda:owner.begin(previous,candidate_commit,candidate_digest,prepared),"legacy idle fence")
        conn=sqlite3.connect(str(dbs[0]))
        assert conn.execute("select value from settings where key='agent-bridge:idle-maintenance:v1'").fetchone()==("malformed-marker",)
        conn.execute("delete from settings where key='agent-bridge:idle-maintenance:v1'"); conn.commit(); conn.close()
        assert owner.read() is None
        if scenario.startswith("controller-"):
            # Actual fixture manager has the same already-converged actor and
            # cleanup units. Only root-owned real private launch is substituted.
            target_prepared=prepared_root/(candidate_commit+".json")
            target_prepared.write_text(json.dumps({"schema_version":1,"commit":candidate_commit,"components":[]})); target_prepared.chmod(0o400)
            systemd_dir=systemd_root/"etc/systemd/system"
            for unit in ("agent-bridge-tmp-cleanup.service","agent-bridge-tmp-cleanup.timer"):
                (systemd_dir/unit).write_text((releases/candidate_commit/"systemd"/unit).read_text().replace("BRIDGE_USER",values["runtime_user"]))
            (systemd_root/"cleanup-timer-enabled").touch(); (systemd_root/"cleanup-timer-active").touch()
            (systemd_root/"systemd/agent-bridge-outward-capacity.service").write_text("# fixture installed capacity unit")
            for unit in units:
                cgroup=systemd_root/"sys/fs/cgroup/agent-bridge-test"/unit
                cgroup.mkdir(parents=True,exist_ok=True); (cgroup/"cgroup.procs").touch()
            (systemd_root/"active-units").write_text(chr(10).join(units)+chr(10))
            observed=[]
            def fixture_probe(current_owner):
                r=current_owner.read()
                assert r["phase"]!="accepted"
                actual=os.readlink(releases/"current")
                observed.append((r["phase"],actual,r["backupManifestSha256"]))
            m.verify_managed_protected_desk=fixture_probe
            if scenario in ("controller-early-recovery","controller-accepted-write-uncertain"):
                # Real interruption boundary: durable closed receipt and
                # actual initial service/SQLite containment, no backup yet.
                owner.begin(previous,candidate_commit,candidate_digest,prepared)
                m.contain_managed_transaction(owner)
                assert owner.read()["phase"]=="contained"
                expected="rolled_back"; active=previous
                denied(lambda:m.require_managed_handoff_target(owner,"9"*40,candidate_digest),"another managed transaction")
                # Invoke the complete existing accepted detached-worker body.
                # Only root ownership/unit identity and lock acquisition are
                # substituted here: this real isolated owner already holds
                # both descriptors, and the real hosted unit has its own test.
                m.HANDOFF_ROOT=root/"handoffs"; m.HANDOFF_ROOT.mkdir(mode=0o700)
                identity=m.handoff_identity(candidate_commit,candidate_digest)
                handoff=m.HANDOFF_ROOT/identity; handoff.mkdir(mode=0o700)
                archive=handoff/"release.tar.gz"; shutil.copyfile(candidate,archive); archive.chmod(0o600)
                m.update_handoff_result(handoff,"accepted",candidate_commit,candidate_digest)
                actual_secure=m.secure_file
                m.secure_file=lambda path,production:actual_secure(path,False)
                actual_archive=m.secure_handoff_archive
                m.secure_handoff_archive=lambda path,sha,production:actual_archive(path,sha,False)
                unit=m.handoff_unit(candidate_commit,candidate_digest)
                os.environ[m.DEPLOY_UNIT_ENV]=unit
                os.environ.pop("AGENT_BRIDGE_DEPLOY_TEST",None)
                m.current_cgroup_has_unit=lambda _unit:False
                before=(handoff/"result.json").read_bytes()
                denied(lambda:m.finish_handoff_worker(identity,archive,None,None),"no exact unit authority")
                assert (handoff/"result.json").read_bytes()==before
                m.current_cgroup_has_unit=lambda claimed:claimed==unit
                @m.contextmanager
                def same_fixture_owner(production,adoption_fd=None):
                    assert production and adoption_fd is None
                    owner._require_lock()
                    yield owner
                m.handoff_deployment_lock=same_fixture_owner
                @m.contextmanager
                def fixture_existing_adoption(*_):
                    yield None
                m.first_adoption_guard=fixture_existing_adoption
                # An exact pending retry reuses the durable handoff with no
                # new authorization or staging-capacity charge.
                original_directory=m.secure_handoff_directory
                m.secure_handoff_directory=lambda path,production,create=True:original_directory(path,False,create)
                m.handoff_unit_is_active=lambda *_:False
                original_run=m.subprocess.run
                def observed_launch(argv,*args,**kwargs):
                    if argv[:2]==["/usr/bin/systemctl","list-units"]:
                        return subprocess.CompletedProcess(argv,0,stdout="")
                    if argv[0]==m.SYSTEMD_RUN:
                        assert str(archive) in argv and "--approval" not in argv and "--owner-request" not in argv
                        return subprocess.CompletedProcess(argv,0)
                    return original_run(argv,*args,**kwargs)
                m.subprocess.run=observed_launch
                original_staging=m.admit_staging
                m.admit_staging=lambda *_a,**_kw:(_ for _ in ()).throw(AssertionError("new staging charge during recovery"))
                try:
                    before_archive=archive.stat().st_ino
                    assert " pending" in m.accept_handoff(candidate,root/"unused-approval",None)
                    assert archive.stat().st_ino==before_archive
                finally:
                    m.subprocess.run=original_run
                    m.admit_staging=original_staging
                m._run_deployment=lambda *_a,**_kw:(_ for _ in ()).throw(AssertionError("legacy refresh during managed recovery"))
                if scenario=="controller-accepted-write-uncertain":
                    original_publish=owner._publish
                    terminal_stops=[]
                    def publish_then_fail(value,first=False):
                        result=original_publish(value,first)
                        if value["phase"]=="accepted":
                            terminal_stops.append((systemd_root/"stop-count").read_bytes())
                            raise OSError("fixture terminal durability uncertainty")
                        return result
                    owner._publish=publish_then_fail
                    denied(lambda:m.finish_handoff_worker(identity,archive,None,None),"fixture terminal durability uncertainty")
                    assert terminal_stops==[(systemd_root/"stop-count").read_bytes()]
                else:
                    denied(lambda:m.finish_handoff_worker(identity,archive,None,None),"managed deployment rolled back")
                assert json.loads((handoff/"result.json").read_bytes())["status"]=="failed" and archive.is_file()
                outcome="rolled_back"
            else:
                expected="deployed"; active=candidate_commit
                outcome=m.execute_managed_transaction(owner,candidate,candidate_commit,candidate_digest)
            assert outcome==expected,(outcome,expected)
            assert " prune --evidence " not in (systemd_root/"actions.log").read_text()
            terminal=owner.read()
            assert terminal["phase"]=="accepted" and terminal["activeCommit"]==active and terminal["outcome"]==expected
            assert len(observed)==1 and observed[0][1]==active
            assert (observed[0][2] is None)==(expected=="rolled_back")
            assert owner.recovery() is None
            assert os.readlink(releases/"current")==active
            assert all(stat.S_IMODE(db.stat().st_mode)==roles[index]["mode"] for index,db in enumerate(dbs))
            conn=sqlite3.connect(str(dbs[0]))
            try: assert conn.execute("select value from settings where key='rollout-controller-fixture'").fetchone()==("retained",)
            finally: conn.close()
            # An accepted generation is never restored on replay, even
            # after its private evidence is deliberately pruned.
            private=owner.private_directory/(terminal["transactionId"]+".json")
            private.unlink()
            m.recover_managed_transaction(owner)
            assert owner.read()==terminal
            if expected=="deployed":
                assert m.execute_managed_transaction(owner,candidate,candidate_commit,candidate_digest)=="no_op"
                assert owner.read()==terminal and len(observed)==1
            print("actual managed controller composition verified:",outcome)
            print("fixed prior cohort, private receipt and inherited lock verified")
            raise SystemExit(0)
        receipt=owner.begin(previous,candidate_commit,candidate_digest,prepared)
        assert receipt["phase"]=="draining"
        denied(lambda:m.prepare_managed_transaction(owner,candidate,candidate_commit,candidate_digest),"interrupted rollout must recover")
        assert receipt["roles"]==[{"databaseIndex":0,"role":"interactive"},{"databaseIndex":1,"role":"interactive"}]
        assert owner.path.stat().st_mode&0o777==0o644
        manifest=owner.private_manifest()
        assert manifest["previousArtifactSha256"]==archive_sha and manifest["units"]==units
        assert manifest["primaryByUnit"]==prepared["primaryByUnit"] and manifest["autonomyByUnit"]==prepared["autonomyByUnit"]
        assert manifest["protectedDeskRuntime"]==prepared["protectedDeskRuntime"]
        assert hashlib.sha256(owner.path.read_bytes()).hexdigest()==owner.read_with_fingerprint()[1]
        assert manifest["resolvingUnits"]==prepared["resolvingUnits"] and manifest["auxiliaryUnits"]==[]
        assert manifest["handoffId"]==m.handoff_identity(candidate_commit,candidate_digest)
        assert manifest["ownerUnit"]==m.handoff_unit(candidate_commit,candidate_digest)
        assert manifest["artifactDir"]==str(logs/("transaction-"+receipt["transactionId"]))
        assert manifest["modeRecord"]==str(Path(manifest["artifactDir"])/"sqlite-fence-modes.json")
        assert manifest["backupManifest"]==str(Path(manifest["artifactDir"])/"backup-manifest.tsv")
        assert manifest["backupSet"]==str(backup/("transaction-"+receipt["transactionId"]))
        if scenario=="abandon":
            # Only a proven untouched old cohort can reopen.
            # Candidate helper is used for the prior component readback. A
            # drifted staged tree cannot authorize reopening old admission.
            payload=releases/candidate_commit/"runtime.js"; payload_bytes=payload.read_bytes(); payload_mode=stat.S_IMODE(payload.stat().st_mode)
            payload.chmod(payload_mode|0o200); payload.write_bytes(payload_bytes+b"drift"); payload.chmod(payload_mode)
            try:
                denied(lambda:m.abandon_untouched_drain(owner,receipt),"release file hash or size mismatch")
                assert owner.read()["phase"]=="draining" and not Path(manifest["artifactDir"]).exists()
            finally:
                payload.chmod(payload_mode|0o200); payload.write_bytes(payload_bytes); payload.chmod(payload_mode)
            provenance=stage.provenance_path(releases,candidate_commit); provenance_bytes=provenance.read_bytes(); provenance_mode=stat.S_IMODE(provenance.stat().st_mode)
            changed_provenance=json.loads(provenance_bytes); changed_provenance["archive_sha256"]="0"*64
            provenance.chmod(provenance_mode|0o200); provenance.write_text(json.dumps(changed_provenance)); provenance.chmod(provenance_mode)
            try:
                denied(lambda:m.abandon_untouched_drain(owner,receipt),"staging provenance identity does not match")
                assert owner.read()["phase"]=="draining"
            finally:
                provenance.chmod(provenance_mode|0o200); provenance.write_bytes(provenance_bytes); provenance.chmod(provenance_mode)
            (systemd_root/"active-units").write_text(chr(10).join(units)+chr(10))
            m.abandon_untouched_drain(owner,receipt)
            assert owner.read()["phase"]=="accepted" and owner.read()["activeCommit"]==previous
            assert owner.read()["outcome"]=="rolled_back" and owner.read()["backupManifestSha256"] is None
            assert not Path(manifest["artifactDir"]).exists()
            assert "systemctl:stop" not in (systemd_root/"actions.log").read_text()
            # A synthetic auxiliary projection at the authoritative inventory
            # seam only: this protected-bot fixture does not claim standalone
            # remote MCP enrollment. Real private receipt, metadata and
            # existing manager health checks still drive the abort owner.
            aux={"unit":"agent-bridge-remote-mcp.service","parent":units[0],"enabled":True}
            aux_inventory={**prepared,"auxiliaryUnits":[aux]}
            original_inventory=m.read_managed_inventory
            def with_aux(*args,**kwargs):
                return {**original_inventory(*args,**kwargs),"auxiliaryUnits":[aux]}
            m.read_managed_inventory=with_aux
            aux_receipt=owner.begin(previous,candidate_commit,candidate_digest,aux_inventory)
            try:
                action_log=systemd_root/"actions.log"; old_actions=action_log.read_text()
                denied(lambda:m.abandon_untouched_drain(owner,aux_receipt),"previous readiness unverified")
                assert owner.read()["phase"]=="draining"
                assert "systemctl:is-active --quiet "+aux["unit"] in action_log.read_text()[len(old_actions):]
                (systemd_root/"active-units").write_text(chr(10).join([*units,aux["unit"]])+chr(10))
                m.abandon_untouched_drain(owner,aux_receipt)
                assert owner.read()["phase"]=="accepted"
            finally:
                m.read_managed_inventory=original_inventory
                (systemd_root/"active-units").write_text(chr(10).join(units)+chr(10))
            receipt=owner.begin(previous,candidate_commit,candidate_digest,prepared)
            attempted=Path(owner.private_manifest()["artifactDir"]); attempted.mkdir(mode=0o700)
            denied(lambda:m.abandon_untouched_drain(owner,receipt),"may have attempted containment")
            assert owner.read()["phase"]=="draining"
            print("fixed prior cohort, private receipt and inherited lock verified")
            raise SystemExit(0)
        private=owner.private_directory/(receipt["transactionId"]+".json")
        assert private.stat().st_mode&0o777==0o600 and private.parent.stat().st_mode&0o777==0o700
        assert hashlib.sha256(private.read_bytes()).hexdigest()==receipt["precontainmentManifestSha256"]
        assert str(root) not in owner.path.read_text() and "fixture-installation" not in owner.path.read_text()
        original_private=private.read_bytes()
        verify=m.verify_prior_helper_cohort
        m.verify_prior_helper_cohort=lambda *_: (_ for _ in ()).throw(AssertionError("cohort read after private refusal"))
        private.write_bytes(b"{}")
        denied(owner.recovery,"private manifest digest mismatch")
        private.write_bytes(original_private)
        m.verify_prior_helper_cohort=verify
        assert owner.recovery()=="restart_old"
        helper.write_bytes(original+b"\n# legacy installed helper is no longer managed recovery authority")
        assert owner.recovery()=="restart_old"
        helper.write_bytes(original)
        prior_payload=releases/previous/relative
        prior_bytes=prior_payload.read_bytes(); prior_mode=stat.S_IMODE(prior_payload.stat().st_mode)
        prior_payload.chmod(prior_mode|0o200); prior_payload.write_bytes(prior_bytes+b"\n# wrong immutable pending source"); prior_payload.chmod(prior_mode)
        try: denied(owner.recovery,"release file hash or size mismatch")
        finally:
            prior_payload.chmod(prior_mode|0o200); prior_payload.write_bytes(prior_bytes); prior_payload.chmod(prior_mode)
        # Both physical DBs still exist, but the effective unit→DB mapping
        # changed after preparation. Must refuse before creating evidence or
        # stopping anything, not trust the old digest-bound mapping alone.
        bot_default=defaults/"agent-bridge-bot"; capacity_default=defaults/"agent-bridge-outward-capacity"
        old_bot=bot_default.read_bytes(); old_capacity=capacity_default.read_bytes()
        bot_default.write_text(f"DB_PATH={dbs[1]}\nAGENT_BRIDGE_AUTONOMY_DB_PATH={dbs[0]}\n")
        capacity_default.write_text(f"DB_PATH={dbs[1]}\n")
        denied(lambda:m.contain_managed_transaction(owner),"effective inventory changed")
        assert not Path(manifest["artifactDir"]).exists() and owner.read()["phase"]=="draining"
        assert "systemctl:stop" not in (systemd_root/"actions.log").read_text()
        bot_default.write_bytes(old_bot); capacity_default.write_bytes(old_capacity)
        # Real stop owner, fake systemd manager, actual SQLite mode/holder
        # scanner. Both root-owned descriptors stay with consequential child.
        for unit in units:
            cgroup=systemd_root/"sys/fs/cgroup/agent-bridge-test"/unit
            cgroup.mkdir(parents=True,exist_ok=True); (cgroup/"cgroup.procs").touch()
        (systemd_root/"active-units").write_text("\n".join(units)+"\n")
        holder=subprocess.Popen([sys.executable,"-c","import sys,time,sqlite3; db=sqlite3.connect(sys.argv[1]); db.execute('pragma journal_mode=wal'); db.execute('pragma wal_autocheckpoint=0'); db.execute('insert into settings values (?,?)',('rollout-fixture','retained-wal')); db.commit(); print('ready',flush=True); time.sleep(60)",str(dbs[0])],stdout=subprocess.PIPE)
        try:
            assert holder.stdout.readline()==b"ready\n"
            restore_owner=m.contain_managed_transaction(owner)
            assert holder.wait(timeout=5)!=0
        finally:
            if holder.poll() is None:
                holder.terminate(); holder.wait(timeout=5)
        assert owner.read()["phase"]=="contained"
        assert all(stat.S_IMODE(db.stat().st_mode)==0 for db in dbs)
        assert Path(manifest["modeRecord"]).is_file()
        assert json.loads((Path(manifest["artifactDir"])/"containment-evidence.json").read_text())["stopCommandSucceeded"]
        assert Path(str(dbs[0])+"-wal").stat().st_size>0
        # Actual checkpoint runtime must NOT receive either root lock FD.
        runuser=systemd_root/"bin/runuser"; runuser_source=runuser.read_text()
        lock_guard="for fd in /proc/$$/fd/*; do case $(readlink \"$fd\" 2>/dev/null || true) in "+str(m.DEPLOY_LOCK)+"|"+str(m.ROLLOUT_LOCK)+") exit 99;; esac; done"
        runuser.write_text(runuser_source.replace("set -euo pipefail","set -euo pipefail\n"+lock_guard,1))
        os.environ["FAKE_FAIL_PHASE"]="checkpoint"
        denied(lambda:m.checkpoint_managed_transaction(owner,restore_owner),"managed offline checkpoint unverified")
        assert owner.read()["phase"]=="contained" and not Path(manifest["backupSet"]).exists()
        assert (Path(manifest["artifactDir"])/"verify-after-checkpoint-sqlite-writers.json").is_file()
        del os.environ["FAKE_FAIL_PHASE"]
        # The normal backup owner runs the real checkpoint itself, after
        # checking private mode authority and before the first copy.
        mode_path=Path(manifest["modeRecord"]); original_modes=mode_path.read_bytes()
        wrong_modes=json.loads(original_modes); wrong_modes[str(dbs[0])]=0o400
        mode_path.write_text(json.dumps(wrong_modes))
        denied(lambda:m.backup_managed_transaction(owner,restore_owner),"precontainment modes changed")
        assert not Path(manifest["backupSet"]).exists() and owner.read()["phase"]=="contained"
        mode_path.write_bytes(original_modes)
        m.settle_interrupted_runs(owner,restore_owner)
        m.backup_managed_transaction(owner,restore_owner)
        assert all(not Path(str(db)+suffix).exists() for db in dbs for suffix in ("-wal","-shm"))
        assert owner.read()["phase"]=="backed_up"
        assert owner.read()["backupManifestSha256"]==m.digest(Path(manifest["backupManifest"]))
        assert all(stat.S_IMODE(db.stat().st_mode)==0 for db in dbs)
        restore_owner.validate_backup_set(manifest["backupManifest"],manifest["backupSet"],list(map(str,dbs)))
        import sqlite3
        copied=sqlite3.connect((Path(manifest["backupSet"])/("01-"+dbs[0].name)).as_uri()+"?mode=ro&immutable=1",uri=True)
        try: assert copied.execute("select value from settings where key='rollout-fixture'").fetchone()==("retained-wal",)
        finally: copied.close()
        if scenario.startswith("candidate-"):
            # Rootless fixture preparation does not publish a production
            # component receipt; provide the exact expected fixture only.
            target_prepared=prepared_root/(candidate_commit+".json")
            target_prepared.write_text(json.dumps({"schema_version":1,"commit":candidate_commit,"components":[]})); target_prepared.chmod(0o400)
            systemd_dir=systemd_root/"etc/systemd/system"
            for unit in ("agent-bridge-tmp-cleanup.service","agent-bridge-tmp-cleanup.timer"):
                path=systemd_dir/unit
                path.write_text((releases/candidate_commit/"systemd"/unit).read_text().replace("BRIDGE_USER",values["runtime_user"]))
            (systemd_root/"cleanup-timer-enabled").touch(); (systemd_root/"cleanup-timer-active").touch()
            (systemd_root/"systemd/agent-bridge-outward-capacity.service").write_text("# fixture installed capacity unit")
            actual_start_context=m.managed_candidate_start_context
            def observed_start_context(*args):
                result=actual_start_context(*args)
                if result.returncode: print("fixture startup refusal:",result.stderr,file=sys.stderr)
                return result
            m.managed_candidate_start_context=observed_start_context
            path=systemd_dir/"agent-bridge-tmp-cleanup.timer"; exact=path.read_bytes(); path.write_bytes(exact+bytes([10])+b"# drift")
            denied(lambda:m.migrate_and_start_managed_candidate(owner,restore_owner),"managed startup compatibility floor")
            assert owner.read()["phase"]=="backed_up" and os.readlink(releases/"current")==previous
            assert not (systemd_root/"started").exists() and all(stat.S_IMODE(db.stat().st_mode)==0 for db in dbs)
            path.write_bytes(exact)
            os.environ["FAKE_CLEANUP_NEEDS_RELOAD"]="1"
            denied(lambda:m.migrate_and_start_managed_candidate(owner,restore_owner),"managed startup compatibility floor")
            del os.environ["FAKE_CLEANUP_NEEDS_RELOAD"]
            assert owner.read()["phase"]=="backed_up" and os.readlink(releases/"current")==previous
            # Existing protected actor owner would migrate the shared source
            # to role-specific defaults. That requires the legacy floor; the
            # managed read-only check may not rewrite the authority.
            defaults=systemd_root/"etc/default"; shared=defaults/"agent-bridge-shared"; old_shared=shared.read_bytes()
            actors=defaults/"agent-bridge-native-actors"; actors.write_text("TELEGRAM_ALLOWED_USER_IDS=17"+chr(10)); actors.chmod(0o644)
            fragment=systemd_root/"systemd/agent-bridge-bot.service"
            before_fragment=fragment.read_bytes() if fragment.exists() else None
            fragment.write_text("EnvironmentFile=/etc/default/agent-bridge-bot"+chr(10)+"EnvironmentFile=-/etc/default/agent-bridge-native-actors"+chr(10))
            shared.write_bytes(old_shared+("BRIDGE_TELEGRAM_ACTOR_FILES="+str(actors)+chr(10)).encode())
            bound_shared=shared.read_bytes()
            denied(lambda:m.migrate_and_start_managed_candidate(owner,restore_owner),"managed startup compatibility floor")
            assert owner.read()["phase"]=="backed_up" and os.readlink(releases/"current")==previous
            assert shared.read_bytes()==bound_shared and not (Path(manifest["artifactDir"])/"native-actor-rollback").exists()
            shared.write_bytes(old_shared); actors.unlink()
            if before_fragment is None: fragment.unlink()
            else: fragment.write_bytes(before_fragment)
            if scenario=="candidate-activation-failure":
                # Invoke the real activation CLI with a deliberately unsafe
                # target at the exact call boundary. Its generic status1
                # cannot prove whether a component descendant still exists.
                actual_run=m.subprocess.run
                def fail_actual_activation(argv,*args,**kwargs):
                    if len(argv)>1 and str(argv[1]).endswith("release-activate.py") and "--expected-commit" in argv:
                        target=releases/candidate_commit
                        mode=stat.S_IMODE(target.stat().st_mode); target.chmod(mode|0o200)
                        try:
                            result=actual_run(argv,*args,**kwargs)
                            assert result.returncode==1
                            return result
                        finally: target.chmod(mode)
                    return actual_run(argv,*args,**kwargs)
                m.subprocess.run=fail_actual_activation
                prior_stops=(systemd_root/"stop-count").read_bytes()
                try: m.migrate_and_start_managed_candidate(owner,restore_owner)
                except SystemExit as error: assert "outcome uncertain; closed receipt retained" in str(error)
                else: raise AssertionError("generic activation failure did not terminate the owner")
                finally: m.subprocess.run=actual_run
                assert (systemd_root/"stop-count").read_bytes()==prior_stops
                assert owner.read()["phase"]=="switching" and os.readlink(releases/"current")==previous
                assert all(stat.S_IMODE(db.stat().st_mode)==0 for db in dbs)
                assert not (systemd_root/"started").exists()
            elif scenario=="candidate-smoke-failure":
                os.environ["FAKE_FAIL_PHASE"]="smoke"
                denied(lambda:m.migrate_and_start_managed_candidate(owner,restore_owner),"managed candidate startup unverified")
                del os.environ["FAKE_FAIL_PHASE"]
                assert all(stat.S_IMODE(db.stat().st_mode)==0 for db in dbs)
                assert not (systemd_root/"active-units").read_text().strip()
                assert (Path(manifest["artifactDir"])/"candidate-start-failure-containment-evidence.json").is_file()
            elif scenario=="candidate-start-signalled":
                os.environ["FAKE_FAIL_PHASE"]="interrupt-start"
                prior_stops=(systemd_root/"stop-count").read_bytes()
                try: m.migrate_and_start_managed_candidate(owner,restore_owner)
                except SystemExit as error: assert "outcome uncertain; closed receipt retained" in str(error)
                else: raise AssertionError("signalled startup did not terminate the owner")
                del os.environ["FAKE_FAIL_PHASE"]
                assert (systemd_root/"stop-count").read_bytes()==prior_stops
                assert set((systemd_root/"active-units").read_text().split())==set(units)
                assert not (Path(manifest["artifactDir"])/"candidate-start-failure-containment-evidence.json").exists()
            else:
                restart_boundary=m.migrate_and_start_managed_candidate(owner,restore_owner)
                assert restart_boundary.endswith("Z")
                assert all(stat.S_IMODE(db.stat().st_mode)==roles[index]["mode"] for index,db in enumerate(dbs))
                assert set((systemd_root/"active-units").read_text().split())==set(units)
                # Only root/systemd private launch is replaced in this rootless
                # fixture. Actual descriptor probe is independently covered by
                # the hosted ACP test; all other acceptance work is real.
                if scenario=="candidate-start":
                    normal_probe=m.verify_managed_protected_desk
                    observed=[]
                    def fixture_probe(current_owner):
                        assert current_owner.read()["phase"]=="verifying"
                        assert os.readlink(releases/"current")==candidate_commit
                        observed.append("initialize")
                    m.verify_managed_protected_desk=fixture_probe
                    try:
                        m.accept_managed_started(owner,restore_owner,restart_boundary)
                        assert observed==["initialize"]
                        assert owner.read()["phase"]=="accepted" and owner.read()["activeCommit"]==candidate_commit
                        assert json.loads((Path(manifest["artifactDir"])/"acceptance-evidence.json").read_text())["accepted"] is True
                        assert owner.recovery() is None
                    finally: m.verify_managed_protected_desk=normal_probe
                    print("real managed post-start database acceptance and terminal receipt verified")
                    print("fixed prior cohort, private receipt and inherited lock verified")
                    raise SystemExit(0)
            if scenario!="candidate-activation-failure":
                assert owner.read()["phase"]=="verifying"
                assert os.readlink(releases/"current")==candidate_commit
            assert owner.recovery()=="restore_backups"
            assert owner.read()["activeCommit"] is None
            denied(lambda:m.migrate_and_start_managed_candidate(owner,restore_owner),"complete backup")
            operations=("arm","reconcile","migrate","validate")
        elif scenario=="failed-migration":
            os.environ["FAKE_FAIL_PHASE"]="migrate"
            denied(lambda:m.migrate_managed_transaction(owner,restore_owner),"managed offline migrate unverified")
            del os.environ["FAKE_FAIL_PHASE"]
            assert owner.read()["phase"]=="switching" and owner.recovery()=="restore_backups"
            assert not (Path(manifest["artifactDir"])/"validation-evidence.json").exists()
            operations=("arm","reconcile","migrate")
        else:
            m.migrate_managed_transaction(owner,restore_owner)
            operations=("arm","reconcile","migrate","validate")
        if not scenario.startswith("candidate-"):
            assert owner.read()["phase"]=="switching" and os.readlink(releases/"current")==previous
        assert owner.read()["backupManifestSha256"]==m.digest(Path(manifest["backupManifest"]))
        assert not (Path(manifest["artifactDir"])/"acp-telemetry-retention-evidence.json").exists()
        assert " prune --evidence " not in (systemd_root/"actions.log").read_text()
        for operation in operations:
            assert (Path(manifest["artifactDir"])/("verify-after-"+operation+"-sqlite-writers.json")).is_file()
        if scenario=="failed-migration":
            # Actual subprocess signal/timeout at the shared stop owner
            # boundary. A real worker exits; continuing here is fixture-only.
            actual_run=m.subprocess.run
            for interruption in ("signal","timeout"):
                def interrupt_containment(argv,*args,**kwargs):
                    if len(argv)>2 and "managed_stop_and_contain" in str(argv[2]):
                        if interruption=="signal":
                            result=actual_run(["/usr/bin/bash","-c","kill -TERM $$"],*args,**kwargs)
                            assert result.returncode==-15
                            return result
                        return actual_run(["/usr/bin/python3","-c","import time; time.sleep(1)"],*args,**{**kwargs,"timeout":0.05})
                    return actual_run(argv,*args,**kwargs)
                m.subprocess.run=interrupt_containment
                prior_stops=int((systemd_root/"stop-count").read_text())
                try: m.restore_managed_transaction(owner)
                except SystemExit as error: assert "outcome uncertain; closed receipt retained" in str(error)
                else: raise AssertionError("interrupted containment did not exit the owner")
                finally: m.subprocess.run=actual_run
                assert int((systemd_root/"stop-count").read_text())==prior_stops
                assert owner.read()["phase"]=="switching" and os.readlink(releases/"current")==previous
                assert not (Path(manifest["artifactDir"])/"rollback-containment-evidence.json").exists()
            def refused_containment(argv,*args,**kwargs):
                if len(argv)>2 and "managed_stop_and_contain" in str(argv[2]):
                    return actual_run(["/usr/bin/bash","-c","exit 7"],*args,**kwargs)
                return actual_run(argv,*args,**kwargs)
            m.subprocess.run=refused_containment
            try: denied(lambda:m.restore_managed_transaction(owner),"managed service and SQLite containment unverified")
            finally: m.subprocess.run=actual_run
            assert owner.read()["phase"]=="switching"
            # Exercise real recovery containment and whole-set validator before
            # any descriptor replacement or prepared component rollback.
            manifest_path=Path(manifest["backupManifest"]); authentic=manifest_path.read_bytes()
            manifest_path.write_bytes(authentic+b"wrong receipt binding")
            denied(lambda:m.restore_managed_transaction(owner),"backup manifest SHA-256 mismatch")
            assert owner.read()["phase"]=="switching" and os.readlink(releases/"current")==previous
            assert (Path(manifest["artifactDir"])/"rollback-containment-evidence.json").is_file()
            assert not (Path(manifest["artifactDir"])/"rollback-restored-containment-evidence.json").exists()
            manifest_path.write_bytes(authentic)
            backup_path=Path(manifest["backupSet"])/("01-"+dbs[0].name)
            backup_bytes=backup_path.read_bytes()
            backup_path.write_bytes(b"x"+backup_bytes[1:])
            denied(lambda:m.restore_managed_transaction(owner),"backup size or SHA-256 mismatch")
            assert owner.read()["phase"]=="switching" and os.readlink(releases/"current")==previous
            assert all(stat.S_IMODE(db.stat().st_mode)==0 for db in dbs)
            backup_path.write_bytes(backup_bytes)
            # Actual process termination at the descriptor-shell boundary.
            # This fixture continues only after catching the owner exit to
            # assert state; a real fixed worker exits and its successor waits.
            actual_run=m.subprocess.run
            def signal_restore(argv,*args,**kwargs):
                if len(argv)>2 and "managed_restore_backup_rows" in str(argv[2]):
                    result=actual_run(["/usr/bin/bash","-c","kill -TERM $$"],*args,**kwargs)
                    assert result.returncode==-15
                    return result
                return actual_run(argv,*args,**kwargs)
            m.subprocess.run=signal_restore
            prior_stops=int((systemd_root/"stop-count").read_text())
            try: m.restore_managed_transaction(owner)
            except SystemExit as error: assert "outcome uncertain; closed receipt retained" in str(error)
            else: raise AssertionError("signalled restore did not terminate the owner")
            finally: m.subprocess.run=actual_run
            assert int((systemd_root/"stop-count").read_text())==prior_stops+1
            assert owner.read()["phase"]=="switching" and os.readlink(releases/"current")==previous
            assert not (Path(manifest["artifactDir"])/"rollback-restored-containment-evidence.json").exists()
            # Actual rootless descriptor operation predictably refuses its
            # root-only authority. Normal completed nonzero still recontains.
            denied(lambda:m.restore_managed_transaction(owner),"managed descriptor restore unverified")
            assert (Path(manifest["artifactDir"])/"rollback-restored-containment-evidence.json").is_file()
            assert all(stat.S_IMODE(db.stat().st_mode)==0 for db in dbs)
            # Actual private prior-component helper exits generic nonzero
            # on an invalid retained prepared receipt, with pointer untouched.
            prior_bytes=prior_prepared.read_bytes()
            prior_prepared.chmod(0o600); prior_prepared.write_text(json.dumps({"schema_version":1,"commit":"0"*40,"components":[]})); prior_prepared.chmod(0o400)
            try:
                try: m.rollback_managed_prepared_pointer(owner,owner.read(),releases/candidate_commit)
                except SystemExit as error: assert "outcome uncertain; closed receipt retained" in str(error)
                else: raise AssertionError("generic component failure did not terminate the owner")
                assert owner.read()["phase"]=="switching" and os.readlink(releases/"current")==previous
            finally:
                prior_prepared.chmod(0o600); prior_prepared.write_bytes(prior_bytes); prior_prepared.chmod(0o400)
        # Restore fixture modes through existing owner for temporary cleanup.
        restore=releases/candidate_commit/"scripts/rollout-restore.py"
        subprocess.run([str(restore),"--unfence",manifest["modeRecord"],*map(str,dbs)],check=True)
        assert all(stat.S_IMODE(db.stat().st_mode)==roles[index]["mode"] for index,db in enumerate(dbs))
        migrated=sqlite3.connect(dbs[0].as_uri()+"?mode=ro",uri=True)
        try:
            assert migrated.execute("pragma user_version").fetchone()[0]>0
            assert migrated.execute("select value from settings where key='rollout-fixture'").fetchone()==("retained-wal",)
        finally: migrated.close()
        if scenario=="success":
            # Kernel transitions only: actual service start/activation/acceptance
            # is not yet integrated or claimed by this offline fixture.
            owner.advance("verifying")
            owner.accept("a"*40); private.unlink()
            assert owner.recovery() is None
        elif scenario.startswith("candidate-") and scenario!="candidate-activation-failure":
            assert owner.read()["phase"]=="verifying" and private.exists()
        else:
            assert owner.read()["phase"]=="switching" and private.exists()
        child=subprocess.Popen([sys.executable,"-c","import sys; sys.stdin.read()"],stdin=subprocess.PIPE,
                               pass_fds=(rollout_fd,))
    # Closing both owner descriptions must not explicitly unlock a surviving
    # child that inherited the consequential rollout lock.
    try:
        try:
            with m._deployment_lock_descriptor(m.ROLLOUT_LOCK,False,blocking=False): pass
        except BlockingIOError: pass
        else: raise AssertionError("child's inherited lock was released")
    finally:
        child.stdin.close(); assert child.wait(timeout=5)==0
with m._deployment_lock_descriptor(m.ROLLOUT_LOCK,False,blocking=False): pass
print("fixed prior cohort, private receipt and inherited lock verified")
`;
    try {
      const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER), root, release.archive, COMMIT, release.releaseSha,
        candidate.archive, candidate.releaseSha, systemdFixture.root, systemdFixture.dbPaths[3], systemdFixture.dbPaths[0], process.execPath, scenario], {
        encoding: "utf8", timeout: 45_000, env: { ...process.env, AGENT_BRIDGE_RELEASE_STAGE_TEST: "1", PYTHONDONTWRITEBYTECODE: "1" },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("fixed prior cohort, private receipt and inherited lock verified");
    } finally {
      for (const commit of [COMMIT, "a".repeat(40)]) {
        const staged = join(root, "releases", commit);
        if (existsSync(staged)) execFileSync("chmod", ["-R", "u+w", staged]);
      }
      rmSync(root, { recursive: true, force: true }); rmSync(release.root, { recursive: true, force: true });
      rmSync(candidate.root, { recursive: true, force: true });
    }
  }, 50_000);

  it("materializes owner authorization and continues without a manual approval file", () => {
    const fixture = createFixture();
    const release = makeRelease(fixture.expectedCommit);
    const request = makeOwnerRequest(release.root, fixture.expectedCommit);
    const authorizationRoot = mkdtempSync(join(tmpdir(), "agent-bridge-owner-authorization-"));
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-owner-release-"));
    const result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", request], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_BRIDGE_DEPLOY_TEST: "1",
        AGENT_BRIDGE_DEPLOY_TEST_AUTHORIZATION_DIR: authorizationRoot,
        AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot,
        AGENT_BRIDGE_DEPLOY_TEST_RUNNER: helperPath,
        AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
      },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`deployed ${fixture.expectedCommit}`);
    const authorization = JSON.parse(readFileSync(join(authorizationRoot, `deployment-authorization-${fixture.expectedCommit}.json`), "utf8"));
    expect(authorization).toEqual(expect.objectContaining({
      environment: "production-content-crawler",
      target_commit: fixture.expectedCommit,
      release_sha256: release.releaseSha,
      approval_reference: "owner-deploy-239",
    }));
  }, 15_000);

  it("refuses owner authorization before writing it when staging admission fails", () => {
    const fixture = createFixture();
    const release = makeRelease(fixture.expectedCommit);
    const request = makeOwnerRequest(release.root, fixture.expectedCommit);
    const authorizationRoot = mkdtempSync(join(tmpdir(), "agent-bridge-owner-refusal-"));
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-owner-release-"));
    const result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", request], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_BRIDGE_DEPLOY_TEST: "1",
        AGENT_BRIDGE_DEPLOY_TEST_AUTHORIZATION_DIR: authorizationRoot,
        AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot,
        AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_BYTES: "268435456",
      },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/staging disk admission refused/);
    expect(readdirSync(authorizationRoot).filter((name) => name.startsWith("deployment-authorization-"))).toEqual([]);
    expect(readdirSync(releaseRoot).filter((name) => name !== ".agent-bridge-deploy.lock")).toEqual([]);
  });

  it("budgets the owner authorization inode before the later staging admission", () => {
    const fixture = makeRelease();
    const probe = String.raw`
import importlib.util, os, tempfile
from datetime import datetime, timezone
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
stage = module.staging_module(Path(${JSON.stringify(resolve("scripts/release-stage.py"))}))
archive = Path(${JSON.stringify(fixture.archive)})
commit, sha256, _ = module.validate_archive(archive, None, datetime.now(timezone.utc), False)
root = Path(tempfile.mkdtemp())
release_root = root / "releases"
authorization_root = root / "authorization"
authorization_root.mkdir()
footprint = module.VERIFIED_MANIFESTS[sha256]["_staging_footprint"]
block = max(os.statvfs(root).f_frsize, os.statvfs(root).f_bsize, module.STAGING_BLOCK_BYTES)
snapshot = -(-footprint[2] // block) * block + block
candidate = module.candidate_bytes(footprint[3], block) + 2 * block + 2 * block
without_authorization = module.DEFAULT_STAGING_SAFETY_RESERVE_BYTES + snapshot + candidate
os.environ["AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_BYTES"] = str(without_authorization)
try:
    module.admit_staging(archive, commit, sha256, release_root, False, authorization_directory=authorization_root)
except RuntimeError as error:
    print(error)
else:
    raise SystemExit("admission omitted owner authorization storage")
assert not (authorization_root / ("deployment-authorization-" + commit + ".json")).exists()
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("staging disk admission refused");
  });

  it("removes owned staging data when release extraction is interrupted with SIGTERM", async () => {
    const fixture = makeRelease();
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-stage-sigterm-"));
    const marker = join(releaseRoot, "extracting");
    const archiveSha = sha256(readFileSync(fixture.archive));
    const helper = resolve("scripts/release-stage.py");
    const script = String.raw`
import importlib.util, pathlib, sys, time, os
spec = importlib.util.spec_from_file_location("release_stage", ${JSON.stringify(helper)})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
original = module.extract_archive
def wait_before_extract(snapshot, destination):
    pathlib.Path(${JSON.stringify(marker)}).write_text("ready")
    time.sleep(30)
    original(snapshot, destination)
module.extract_archive = wait_before_extract
os.environ["AGENT_BRIDGE_RELEASE_STAGE_TEST"] = "1"
module.stage(pathlib.Path(${JSON.stringify(fixture.archive)}), pathlib.Path(${JSON.stringify(releaseRoot)}), ${JSON.stringify(COMMIT)}, ${JSON.stringify(archiveSha)})
`;
    try {
      const child = spawn("python3", ["-c", script], { stdio: "ignore" });
      const readyBy = Date.now() + 5000;
      while (!existsSync(marker) && Date.now() < readyBy) await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      expect(existsSync(marker)).toBe(true);
      child.kill("SIGTERM");
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
        child.once("close", (code, signal) => resolveExit({ code, signal }));
      });
      expect(exit.code).toBe(143);
      expect(readdirSync(releaseRoot)).toEqual(["extracting"]);
    } finally {
      rmSync(releaseRoot, { recursive: true, force: true });
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }, 10_000);

  it("accepts structurally valid repository audit metadata without an OSS owner allowlist", () => {
    const release = makeRelease();
    const request = makeOwnerRequest(release.root, COMMIT, "another-owner/another-repository", "another-owner");
    const result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", request, "--validate-only"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it("still rejects malformed repository metadata and mismatched target commits", () => {
    const release = makeRelease();
    const request = JSON.parse(readFileSync(makeOwnerRequest(release.root), "utf8"));
    request.repository = "not-a-repository";
    writeFileSync(join(release.root, "owner-deployment-request.json"), `${JSON.stringify(request)}\n`);
    let result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", join(release.root, "owner-deployment-request.json"), "--validate-only"], {
      encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/repository/i);
    request.repository = "Farstax/agent-bridge";
    request.owner = "someone-else";
    writeFileSync(join(release.root, "owner-deployment-request.json"), `${JSON.stringify(request)}\n`);
    result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", join(release.root, "owner-deployment-request.json"), "--validate-only"], {
      encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/repository and owner/i);
    request.owner = "Farstax";
    request.target_commit = "3".repeat(40);
    writeFileSync(join(release.root, "owner-deployment-request.json"), `${JSON.stringify(request)}\n`);
    result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", join(release.root, "owner-deployment-request.json"), "--validate-only"], {
      encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/target commit/i);
  });

  it("still rejects unauthenticated and expired owner requests", () => {
    const release = makeRelease();
    const request = JSON.parse(readFileSync(makeOwnerRequest(release.root), "utf8"));
    request.authenticated = false;
    writeFileSync(join(release.root, "owner-deployment-request.json"), `${JSON.stringify(request)}\n`);
    let result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", join(release.root, "owner-deployment-request.json"), "--validate-only"], {
      encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/authenticated/i);
    request.authenticated = true;
    request.expires_at = "2020-07-28T13:00:00Z";
    writeFileSync(join(release.root, "owner-deployment-request.json"), `${JSON.stringify(request)}\n`);
    result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", join(release.root, "owner-deployment-request.json"), "--validate-only"], {
      encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/expired/i);
    request.expires_at = "2099-07-28T13:00:00Z";
    request.requested_at = "2099-07-30T12:00:00Z";
    writeFileSync(join(release.root, "owner-deployment-request.json"), `${JSON.stringify(request)}\n`);
    result = spawnSync("python3", [DEPLOYER, "--release", release.archive, "--owner-request", join(release.root, "owner-deployment-request.json"), "--validate-only"], {
      encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/not yet valid/i);
  });

  it("validates one archive and minimal approval without an evidence file", () => {
    const fixture = makeRelease();
    const result = spawnSync("python3", [DEPLOYER, "--release", fixture.archive, "--approval", fixture.approval, "--validate-only"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1" },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`validated ${COMMIT}`);
    expect(result.stdout).not.toMatch(/evidence|bundle|validator/i);
  });

  it("validates by streaming the archive without writing an extracted copy (#1100)", () => {
    const fixture = makeRelease();
    const probe = String.raw`
import importlib.util, json, sys
from datetime import datetime, timezone
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
real = module.staging_module
def guarded(helper):
    stage = real(helper)
    stage.extract_archive = lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("validation extracted the archive"))
    return stage
module.staging_module = guarded
module.tempfile.TemporaryDirectory = lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("validation created a scratch directory"))
commit, sha, _ = module.validate_archive(Path(sys.argv[1]), None, datetime.now(timezone.utc), True)
print(commit)
`;
    const result = spawnSync("python3", ["-c", probe, fixture.archive], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout.trim()).toBe(COMMIT);
  });

  it.each([
    ["an undeclared file", (root: string) => writeFileSync(join(root, "extra.js"), "x"), ["extra.js"], /not in the manifest/],
    ["a modified payload", (root: string) => writeFileSync(join(root, "runtime.js"), "changed\n"), [], /hash or size mismatch/],
    ["an escaping symlink", (root: string) => symlinkSync("../../etc/passwd", join(root, "escape")), ["escape"], /escaped release root/],
    ["a traversal member", (_root: string) => undefined, ["../outside"], /unsafe archive path/],
  ])("refuses %s before staging without extraction", (_name, mutate, extra, pattern) => {
    const fixture = makeRelease();
    mutate(fixture.root);
    const archive = join(fixture.root, "bad.tar.gz");
    const members = ["manifest.json", "package-lock.json", "qualification-evidence.json", "runtime.js"];
    if (extra[0] === "../outside") {
      writeFileSync(join(fixture.root, "..", "outside"), "x");
      execFileSync("tar", ["-czf", archive, "-C", fixture.root, "-P", ...members, "../outside"]);
    } else {
      execFileSync("tar", ["-czf", archive, "-C", fixture.root, ...members, ...extra]);
    }
    const result = spawnSync("python3", [DEPLOYER, "--release", archive, "--validate-only"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(pattern);
  });

  it.each([
    ["a member below a symlinked directory", "symlink"],
    ["a member below a regular file", "file"],
    ["a file replacing an implied directory", "replace"],
  ])("refuses %s although every member is declared in the manifest", (_name, shape) => {
    const probe = String.raw`
import hashlib, importlib.util, io, json, sys, tarfile, tempfile
from datetime import datetime, timezone
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
shape = sys.argv[1]
lock = b"lock\n"
evidence = json.dumps({"commit": "${COMMIT}", "tree": "${TREE}"}).encode()
members = [("package-lock.json", "file", lock), ("qualification-evidence.json", "file", evidence), ("target/real", "file", b"real\n")]
if shape == "symlink":
    members += [("alias", "symlink", "target"), ("alias/real", "file", b"real\n")]
elif shape == "file":
    members += [("plain", "file", b"x"), ("plain/child", "file", b"y")]
else:
    members += [("tree/child", "file", b"y"), ("tree", "file", b"x")]
files = []
for name, kind, data in members:
    if kind == "symlink":
        files.append({"path": name, "type": "symlink", "target": data})
    else:
        files.append({"path": name, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
manifest = json.dumps({"schema_version": 1, "commit": "${COMMIT}", "tree": "${TREE}", "files": files,
                       "package_lock_sha256": hashlib.sha256(lock).hexdigest()}).encode()
directory = Path(tempfile.mkdtemp())
archive = directory / "release.tar.gz"
with tarfile.open(archive, "w:gz") as bundle:
    for name, kind, data in [("manifest.json", "file", manifest), *members]:
        info = tarfile.TarInfo(name)
        if kind == "symlink":
            info.type, info.linkname = tarfile.SYMTYPE, data
            bundle.addfile(info)
        else:
            info.size = len(data)
            bundle.addfile(info, io.BytesIO(data))
try:
    module.validate_archive(archive, None, datetime.now(timezone.utc), True)
except RuntimeError as error:
    print(error)
else:
    raise SystemExit("archive unexpectedly validated")
`;
    const result = spawnSync("python3", ["-c", probe, shape], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/below a non-directory|duplicate archive member/);
  });

  it("rejects a tampered archive and wrong commit/environment/SHA or expired approval", () => {
    const fixture = makeRelease();
    const approval = JSON.parse(readFileSync(fixture.approval, "utf8"));
    approval.target_commit = "3".repeat(40);
    writeFileSync(fixture.approval, `${JSON.stringify(approval)}\n`);
    const result = spawnSync("python3", [DEPLOYER, "--release", fixture.archive, "--approval", fixture.approval, "--validate-only"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/commit|approval/i);
  });

  it("rejects an archive whose bytes changed after approval", () => {
    const fixture = makeRelease();
    const tampered = join(fixture.root, "tampered.tar.gz");
    copyFileSync(fixture.archive, tampered);
    writeFileSync(tampered, Buffer.concat([readFileSync(tampered), Buffer.from("tampered")]));
    const result = spawnSync("python3", [DEPLOYER, "--release", tampered, "--approval", fixture.approval, "--validate-only"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/SHA-256|archive/i);
  });

  it("rejects legacy per-component identity fields in the approval", () => {
    const fixture = makeRelease();
    const approval = JSON.parse(readFileSync(fixture.approval, "utf8"));
    approval.rollout_helper_sha256 = "a".repeat(64);
    writeFileSync(fixture.approval, `${JSON.stringify(approval)}\n`);
    const result = spawnSync("python3", [DEPLOYER, "--release", fixture.archive, "--approval", fixture.approval, "--validate-only"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/approval/i);
  });

  it("rejects an approval environment that differs from the configured environment", () => {
    const fixture = makeRelease();
    const approval = JSON.parse(readFileSync(fixture.approval, "utf8"));
    approval.environment = "other-production";
    writeFileSync(fixture.approval, `${JSON.stringify(approval)}\n`);
    const result = spawnSync("python3", [DEPLOYER, "--release", fixture.archive, "--approval", fixture.approval, "--validate-only"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT: "production-content-crawler" },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/environment/i);
  });

  it("rejects test overrides before production code import when executed as root", () => {
    const canSudo = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" });
    if (canSudo.status !== 0) return;
    const result = spawnSync("sudo", ["-n", "env", "AGENT_BRIDGE_DEPLOY_TEST=1", "python3", DEPLOYER, "--release", "/missing-release", "--approval", "/missing-approval", "--validate-only"], {
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/test overrides are forbidden/i);
  });

  it("moves root production work into a transient systemd service before validation", () => {
    const probe = String.raw`
import contextlib
import importlib.util
import io
import json
import sys
import types
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.os.geteuid = lambda: 0
calls = []
def fake_run(command, check=False):
    calls.append(command)
    return types.SimpleNamespace(returncode=0)
module.subprocess.run = fake_run
sys.argv = ["agent-bridge-deploy", "--release", "relative-release.tar.gz", "--approval", "relative-approval.json"]
with contextlib.redirect_stdout(io.StringIO()):
    status = module.main()
print(json.dumps({"status": status, "command": calls[0]}))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.status).toBe(0);
    expect(observed.command[0]).toBe("/usr/bin/systemd-run");
    expect(observed.command).toEqual(expect.arrayContaining([
      "--system",
      "--collect",
      "--wait",
      "--quiet",
      "--service-type=exec",
      "--property=KillMode=control-group",
      "--internal-worker",
    ]));
    expect(observed.command[observed.command.indexOf("--release") + 1]).toBe(resolve("relative-release.tar.gz"));
    expect(observed.command[observed.command.indexOf("--approval") + 1]).toBe(resolve("relative-approval.json"));
  });

  it("forwards only a valid invocation-scoped rollout reserve into the transient worker", () => {
    const probe = String.raw`
import importlib.util
import json
import os
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
unit = "agent-bridge-deploy-42.service"
def command(value):
    if value is None:
        os.environ.pop("AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES", None)
    else:
        os.environ["AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES"] = value
    return module.detached_command("relative-release.tar.gz", None, None, unit)
print(json.dumps({"none": command(None), "zero": command("0"), "positive": command("20000000000")}))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8", env: { ...process.env, UNRELATED_DEPLOYER_ENV: "never-forward" } });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const observed = JSON.parse(result.stdout) as Record<string, string[]>;
    expect(observed.none).toContain("--setenv=AGENT_BRIDGE_DEPLOY_UNIT=agent-bridge-deploy-42.service");
    expect(observed.none).not.toContain("--setenv=AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES=0");
    expect(observed.none.join("\n")).not.toContain("UNRELATED_DEPLOYER_ENV");
    expect(observed.zero).toContain("--setenv=AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES=0");
    expect(observed.positive).toContain("--setenv=AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES=20000000000");
    expect(observed.positive).toContain("--setenv=AGENT_BRIDGE_DEPLOY_UNIT=agent-bridge-deploy-42.service");
  });

  it("rejects malformed rollout reserve overrides before launching a worker", () => {
    const probe = String.raw`
import importlib.util
import json
import os
import types
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.os.geteuid = lambda: 0
for value in ("-1", "1.5", " 1", "1 ", "1junk", "$(id)", ""):
    calls = []
    module.subprocess.run = lambda command, **kwargs: calls.append(command) or types.SimpleNamespace(returncode=0)
    os.environ["AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES"] = value
    try:
        module.launch_detached("relative-release.tar.gz", None, None)
    except RuntimeError as error:
        if "rollout safety reserve" not in str(error): raise
    else:
        raise AssertionError(value + " unexpectedly passed")
    if calls: raise AssertionError(value + " launched a worker")
print("ok")
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout.trim()).toContain("ok");
  });

  it("surfaces the underlying rollout journal when the transient deployment unit fails", () => {
    const probe = String.raw`
import contextlib
import importlib.util
import io
import json
import sys
import types
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.os.geteuid = lambda: 0
calls = []
def fake_run(command, check=False, **kwargs):
    calls.append(command)
    if command[0] == module.SYSTEMD_RUN:
        return types.SimpleNamespace(returncode=1)
    if command[0] == module.JOURNALCTL:
        return types.SimpleNamespace(returncode=0, stdout="rollout-agent-bridge: interrupted rollout sentinel already exists", stderr="")
    raise AssertionError(command)
module.subprocess.run = fake_run
sys.argv = ["agent-bridge-deploy", "--release", "relative-release.tar.gz", "--approval", "relative-approval.json"]
stdout = io.StringIO()
stderr = io.StringIO()
with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
    status = module.main()
print(json.dumps({"status": status, "stdout": stdout.getvalue(), "stderr": stderr.getvalue(), "calls": calls}))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.status).toBe(1);
    expect(observed.stderr).toContain("underlying rollout output");
    expect(observed.stderr).toContain("interrupted rollout sentinel already exists");
    expect(observed.stderr).toContain("retry with: /usr/bin/sudo /usr/local/sbin/agent-bridge-deploy --release");
    expect(observed.stderr).toContain("--approval");
    expect(observed.stderr).toContain(resolve("relative-release.tar.gz"));
    expect(observed.stderr).toContain(resolve("relative-approval.json"));
    expect(observed.calls[1]).toEqual([
      "/usr/bin/journalctl",
      "--unit",
      expect.stringMatching(/^agent-bridge-deploy-\d+\.service$/),
      "--no-pager",
      "--lines",
      "80",
    ]);
  });

  it("accepts the internal worker only in its assigned transient service cgroup", () => {
    const probe = String.raw`
import importlib.util
import json
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
unit = "agent-bridge-deploy-42.service"
print(json.dumps([
    module.current_cgroup_has_unit(unit, "0::/system.slice/agent-bridge-deploy-42.service\n"),
    module.current_cgroup_has_unit(unit, "0::/system.slice/agent-bridge-interactive.service\n"),
    module.current_cgroup_has_unit("other.service", "0::/system.slice/other.service\n"),
]))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([true, false, false]);
  });

  it("fails the configured runtime account sudo gate closed", () => {
    const probe = String.raw`
import importlib.util
from pathlib import Path
import tempfile
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as directory:
    config = Path(directory) / "rollout.conf"
    config.write_text("runtime_user=content-crawler\n", encoding="utf-8")
    module.subprocess.run = lambda *args, **kwargs: type("Result", (), {"returncode": 1, "stderr": "sudo: a password is required"})()
    try:
        module.verify_runtime_sudo(config)
    except RuntimeError as error:
        print(error)
    else:
        raise AssertionError("sudo gate unexpectedly passed")
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/passwordless sudo check failed/i);
  });

  it("fails the configured runtime account sudo gate closed on timeout", () => {
    const probe = String.raw`
import importlib.util
from pathlib import Path
import subprocess
import tempfile
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as directory:
    config = Path(directory) / "rollout.conf"
    config.write_text("runtime_user=content-crawler\n", encoding="utf-8")
    def timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(args[0], kwargs["timeout"])
    module.subprocess.run = timeout
    try:
        module.verify_runtime_sudo(config)
    except RuntimeError as error:
        print(error)
    else:
        raise AssertionError("sudo gate unexpectedly passed")
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/timed out/i);
  });

  it("checks passwordless sudo as the configured runtime user", () => {
    const probe = String.raw`
import importlib.util
import json
from pathlib import Path
import tempfile
import types
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as directory:
    config = Path(directory) / "rollout.conf"
    config.write_text("runtime_user=content-crawler\n", encoding="utf-8")
    calls = []
    def success(command, **kwargs):
        calls.append((command, kwargs))
        return types.SimpleNamespace(returncode=0, stderr="")
    module.subprocess.run = success
    module.verify_runtime_sudo(config)
    print(json.dumps({"command": calls[0][0], "timeout": calls[0][1]["timeout"]}))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      command: ["/usr/sbin/runuser", "--user", "content-crawler", "--", "/usr/bin/sudo", "-k", "-n", "true"],
      timeout: 5,
    });
  });

  it("rejects unsafe configured runtime usernames before invoking sudo", () => {
    const probe = String.raw`
import importlib.util
from pathlib import Path
import tempfile
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as directory:
    config = Path(directory) / "rollout.conf"
    config.write_text("runtime_user=content-crawler;id\n", encoding="utf-8")
    module.subprocess.run = lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("sudo invoked"))
    try:
        module.verify_runtime_sudo(config)
    except RuntimeError as error:
        print(error)
    else:
        raise AssertionError("unsafe username unexpectedly passed")
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/invalid runtime user/i);
  });

  it("stops production before archive staging when the sudo gate fails", () => {
    const probe = String.raw`
import contextlib
import importlib.util
from pathlib import Path
import tempfile
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.os.geteuid = lambda: 0
module.validate_private_file = lambda *args: None
module.validate_private_helper = lambda *args: None
module.configured_value = lambda config, name: "production-content-crawler" if name == "environment" else "/tmp/release-root"
module.verify_runtime_sudo = lambda config: (_ for _ in ()).throw(RuntimeError("passwordless sudo check failed"))
module.exclusive_deployment_lock = lambda production: contextlib.nullcontext()
module.require_existing_upgrade_current = lambda production: None
module.integrated_protected_owner_present = lambda: False
module.validate_archive = lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("archive staging reached"))
try:
    module.run_deployment(Path("release.tar.gz"), Path("approval.json"))
except RuntimeError as error:
    print(error)
else:
    raise AssertionError("deployment unexpectedly passed")
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toMatch(/passwordless sudo check failed/i);
  });

  it("uses the validated staging helper for the production staging invocation", () => {
    const probe = String.raw`
import importlib.util, sys
from pathlib import Path
spec=importlib.util.spec_from_file_location("agent_bridge_deploy",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
archive=Path("/fixture/archive.tar.gz"); release=Path("/fixture/releases")
commit="a"*40; artifact="b"*64; stage=m.RELEASE_STAGE_HELPER
calls=[]; validated=[]
# Only external privileged IO boundaries are stubbed. The real production
# _run_deployment must choose the same validated helper and call the shared
# stage owner; a test of stage_verified_archive alone could miss caller drift.
m.os.geteuid=lambda:0
for key in list(m.os.environ):
    if key.startswith(("AGENT_BRIDGE_DEPLOY_TEST","AGENT_BRIDGE_RELEASE_STAGE_TEST")):
        del m.os.environ[key]
m.os.environ.pop("AGENT_BRIDGE_DEPLOY_VALIDATE_ONLY",None)
m.validate_private_file=lambda path,executable: None
m.validate_private_helper=lambda path: validated.append(path)
m.verify_runtime_sudo=lambda config: None
m.configured_value=lambda config,key: {"environment":"fixture","release_root":str(release)}[key]
def validate(path,approval,now,production,environment,helper):
    assert path==archive and approval is None and production and environment=="fixture"
    assert helper==stage and helper in validated
    calls.append("validated")
    return commit,artifact,None
m.validate_archive=validate
def admission(*args):
    assert args==(archive,commit,artifact,release,True)
    calls.append("admitted")
def bound(helper,path,sha,production):
    assert (helper,path,sha,production)==(stage,archive,artifact,True)
    calls.append("bound")
    return ["--max-archive-bytes","123"]
def run(command,**options):
    if command[:2]==["/usr/bin/systemctl","list-units"]:
        assert calls==["validated"] and options["check"] and options["capture_output"]
        return m.subprocess.CompletedProcess(command,0,stdout="")
    assert calls==["validated","admitted","bound"]
    assert command==["/usr/bin/python3",str(stage),"--archive",str(archive),
        "--release-root",str(release),"--expected-commit",commit,"--archive-sha256",artifact,
        "--max-archive-bytes","123"]
    assert options=={"check":True,"env":None,"pass_fds":()}
    calls.append("stage")
m.admit_staging=admission; m.snapshot_limit_args=bound; m.subprocess.run=run
def refresh(root,config):
    assert root==release/commit and calls[-1]=="stage"
    calls.append("refresh")
m.refresh_privileged_helpers=refresh
class Worker:
    stdout=[]
    def __enter__(self): return self
    def __exit__(self,*_): pass
    def wait(self): return 0
def rollout(command,**options):
    assert command==["/usr/local/sbin/rollout-agent-bridge","--expected-commit",commit]
    assert options["env"]["AGENT_BRIDGE_DEPLOYER_MODE"]=="1"
    calls.append("rollout")
    return Worker()
m.subprocess.Popen=rollout
assert m._run_deployment(archive,None)==f"deployed {commit} {artifact}"
assert calls==["validated","admitted","bound","stage","refresh","rollout"]
print("verified production staging command")
`;
    const result = spawnSync("python3", ["-c", probe, resolve(DEPLOYER)], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("verified production staging command");
  });

  it("runs the one-command fixture deployment without an external evidence file", () => {
    const fixture = makeRelease();
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-stage-"));
    const result = spawnSync("python3", [DEPLOYER, "--release", fixture.archive, "--approval", fixture.approval], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`deployed ${COMMIT}`);
    expect(readFileSync(join(releaseRoot, COMMIT, "runtime.js"), "utf8")).toBe("runtime\n");
  });

  it("refuses staging before any candidate is written when one candidate plus the reserve does not fit (#1100)", () => {
    const fixture = makeRelease();
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-stage-"));
    const deploy = (available: number, reserve?: string) => spawnSync("python3", [DEPLOYER, "--release", fixture.archive, "--approval", fixture.approval], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_BRIDGE_DEPLOY_TEST: "1",
        AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot,
        AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_BYTES: String(available),
        ...(reserve ? { AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: reserve } : {}),
      },
    });

    const refused = deploy(268435456);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/staging disk admission refused: .*\(\d+ staging \+ 268435456 reserve\)/);
    expect(readdirSync(releaseRoot).filter((name) => name !== ".agent-bridge-deploy.lock")).toEqual([]);

    const raisedReserve = deploy(268435456 * 2, String(268435456 * 4));
    expect(raisedReserve.status).not.toBe(0);
    expect(raisedReserve.stderr).toMatch(/1073741824 reserve/);

    const admitted = deploy(268435456 + 1024 * 1024);
    expect(admitted.status, `${admitted.stdout}\n${admitted.stderr}`).toBe(0);
    expect(readFileSync(join(releaseRoot, COMMIT, "runtime.js"), "utf8")).toBe("runtime\n");

    // An already staged identical release needs no new candidate and is
    // reused, but release-stage still writes its archive snapshot first.
    expect(deploy(0).stderr).toMatch(/staging disk admission refused/);
    const reused = deploy(268435456 + 64 * 1024);
    expect(reused.status, `${reused.stdout}\n${reused.stderr}`).toBe(0);
    expect(reused.stdout).toContain(`already staged ${COMMIT}`);
  });

  it("reserves the provenance file before admitting a new candidate (#1100)", () => {
    const fixture = makeRelease();
    const probe = String.raw`
import importlib.util, json, os, tempfile
from datetime import datetime, timezone
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
stage = module.staging_module(Path(${JSON.stringify(resolve("scripts/release-stage.py"))}))
archive = Path(${JSON.stringify(fixture.archive)})
commit, sha256, _ = module.validate_archive(archive, None, datetime.now(timezone.utc), False)
root = Path(tempfile.mkdtemp())
footprint = module.VERIFIED_MANIFESTS[sha256]["_staging_footprint"]
block = max(os.statvfs(root).f_frsize, os.statvfs(root).f_bsize, module.STAGING_BLOCK_BYTES)
snapshot = -(-footprint[2] // block) * block
old_requirement = module.candidate_bytes(footprint[3], block) + snapshot
os.environ["AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_BYTES"] = str(module.DEFAULT_STAGING_SAFETY_RESERVE_BYTES + old_requirement)
try:
  module.admit_staging(archive, commit, sha256, root, False)
except RuntimeError as error:
  print(error)
else:
  raise SystemExit("admission omitted the provenance allocation")
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("staging disk admission refused");
  });

  it("fails closed before staging when the production release root is missing (#1100)", () => {
    const fixture = makeRelease();
    const probe = String.raw`
import importlib.util, os, tempfile
from datetime import datetime, timezone
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
stage = module.staging_module(Path(${JSON.stringify(resolve("scripts/release-stage.py"))}))
archive = Path(${JSON.stringify(fixture.archive)})
commit, sha256, _ = module.validate_archive(archive, None, datetime.now(timezone.utc), False)
root = Path(tempfile.mkdtemp()) / "missing" / "releases"
try:
  module.admit_staging(archive, commit, sha256, root, True)
except RuntimeError as error:
  print(error)
else:
  raise SystemExit("missing production release root was admitted")
assert not root.exists()
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("release root must already exist");
  });

  it("charges directory members and inodes counted from the verified archive itself (#1100)", () => {
    const probe = String.raw`
import hashlib, importlib.util, io, json, tarfile, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
stage = module.staging_module(Path(${JSON.stringify(resolve("scripts/release-stage.py"))}))
lock = b"lock\n"
manifest = json.dumps({"schema_version": 1, "commit": "${COMMIT}", "tree": "${TREE}",
  "files": [{"path": "package-lock.json", "sha256": hashlib.sha256(lock).hexdigest(), "size": len(lock)}]
    + [{"path": f"links/{index}", "type": "symlink", "target": "../" + "x" * 200} for index in range(500)],
  "package_lock_sha256": hashlib.sha256(lock).hexdigest()}).encode()
archive = Path(tempfile.mkdtemp()) / "release.tar.gz"
with tarfile.open(archive, "w:gz") as bundle:
    for name, data in (("manifest.json", manifest), ("package-lock.json", lock)):
        info = tarfile.TarInfo(name); info.size = len(data); bundle.addfile(info, io.BytesIO(data))
    for index in range(2000):
        info = tarfile.TarInfo(f"empty/{index:0200d}"); info.type = tarfile.DIRTYPE; bundle.addfile(info)
    for index in range(500):
        info = tarfile.TarInfo(f"links/{index}"); info.type, info.linkname = tarfile.SYMTYPE, "../" + "x" * 200; bundle.addfile(info)
verified, _ = module.verify_archive_stream(archive, stage)
footprint_bytes, footprint_inodes, _, raw_footprint = verified["_staging_footprint"]
large_block_bytes = module.candidate_bytes(raw_footprint, 65536)
print(json.dumps({"bytes": footprint_bytes, "large_block_bytes": large_block_bytes, "inodes": footprint_inodes}))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const footprint = JSON.parse(result.stdout) as { bytes: number; large_block_bytes: number; inodes: number };
    expect(footprint.inodes).toBeGreaterThan(2500);
    // 2,000 empty directories and 500 long symlinks take a block each, and the
    // 2,000 long names fill about 104 extra blocks of their parent directory.
    expect(footprint.bytes).toBeGreaterThan((2000 + 500 + 100) * 4096);
    expect(footprint.large_block_bytes).toBeGreaterThan((2000 + 500) * 65536);
  });

  it("charges ext4 directory-block packing for long names and bounds the stage snapshot (#1100)", () => {
    const probe = String.raw`
import hashlib, importlib.util, io, json, os, tarfile, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
stage = module.staging_module(Path(${JSON.stringify(resolve("scripts/release-stage.py"))}))
lock = b"lock\n"
names = [f"flat/{index:0251d}" for index in range(1500)]
files = [{"path": "package-lock.json", "sha256": hashlib.sha256(lock).hexdigest(), "size": 5}]
files += [{"path": name, "sha256": hashlib.sha256(b"").hexdigest(), "size": 0} for name in names]
manifest = json.dumps({"schema_version": 1, "commit": "${COMMIT}", "tree": "${TREE}", "files": files,
  "package_lock_sha256": hashlib.sha256(lock).hexdigest()}).encode()
directory = Path(tempfile.mkdtemp())
archive = directory / "release.tar.gz"
with tarfile.open(archive, "w:gz") as bundle:
    for name, data in [("manifest.json", manifest), ("package-lock.json", lock)] + [(name, b"") for name in names]:
        info = tarfile.TarInfo(name); info.size = len(data); bundle.addfile(info, io.BytesIO(data))
verified, _ = module.verify_archive_stream(archive, stage)
footprint = verified["_staging_footprint"][0]
os.environ["AGENT_BRIDGE_RELEASE_STAGE_TEST"] = "1"
try:
    stage.stage(archive, directory / "releases", "${COMMIT}", hashlib.sha256(archive.read_bytes()).hexdigest(), archive.stat().st_size - 1)
except RuntimeError as error:
    limited = str(error)
print(json.dumps({"footprint": footprint, "limited": limited, "staged": (directory / "releases" / "${COMMIT}").exists()}))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const outcome = JSON.parse(result.stdout) as { footprint: number; limited: string; staged: boolean };
    // 264-byte records pack 15 per 4 KiB block: 1,500 names need 100 blocks.
    expect(outcome.footprint).toBeGreaterThanOrEqual(100 * 4096);
    expect(outcome.limited).toContain("archive is larger than its verified size");
    expect(outcome.staged).toBe(false);
  });

  it("bounds directory metadata independently of filesystem packing and charges snapshot directory fallback", () => {
    const probe = String.raw`
import importlib.util, json
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
block = 65536
raw = ((0, 1), 1, ((12, 12), (12,)))
data_bytes = block * 2
directory_entries = sum(len(records) + 2 for records in raw[2])
print(json.dumps({"actual": module.candidate_bytes(raw, block),
  "minimum": data_bytes + directory_entries * block}))
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const outcome = JSON.parse(result.stdout) as { actual: number; minimum: number };
    expect(outcome.actual).toBeGreaterThanOrEqual(outcome.minimum);
  });

  it("charges a snapshot directory entry when O_TMPFILE is unavailable", () => {
    const fixture = makeRelease();
    const probe = String.raw`
import importlib.util, os, tempfile
from datetime import datetime, timezone
from pathlib import Path
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
stage = module.staging_module(Path(${JSON.stringify(resolve("scripts/release-stage.py"))}))
archive = Path(${JSON.stringify(fixture.archive)})
commit, sha256, _ = module.validate_archive(archive, None, datetime.now(timezone.utc), False)
root = Path(tempfile.mkdtemp())
(root / commit).mkdir()
footprint = module.VERIFIED_MANIFESTS[sha256]["_staging_footprint"]
block = max(os.statvfs(root).f_frsize, os.statvfs(root).f_bsize, module.STAGING_BLOCK_BYTES)
snapshot = -(-footprint[2] // block) * block
os.environ["AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_BYTES"] = str(module.DEFAULT_STAGING_SAFETY_RESERVE_BYTES + snapshot)
try:
  module.admit_staging(archive, commit, sha256, root, False)
except RuntimeError as error:
  print(error)
else:
  raise SystemExit("snapshot directory allocation was not admitted")
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("staging disk admission refused");
  });

  it("rejects release-stage test mode for a root deployment (#1100)", () => {
    const probe = String.raw`
import importlib.util, os
spec = importlib.util.spec_from_file_location("agent_bridge_deploy", ${JSON.stringify(resolve(DEPLOYER))})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.os.geteuid = lambda: 0
os.environ["AGENT_BRIDGE_RELEASE_STAGE_TEST"] = "1"
try:
    module.reject_root_test_overrides()
except RuntimeError as error:
    print(error)
`;
    const result = spawnSync("python3", ["-c", probe], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    expect(result.stdout).toContain("AGENT_BRIDGE_RELEASE_STAGE_TEST");
  });

  it("refuses staging when the candidate's inodes do not fit (#1100)", () => {
    const fixture = makeRelease();
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-stage-"));
    const result = spawnSync("python3", [DEPLOYER, "--release", fixture.archive, "--approval", fixture.approval], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot, AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_INODES: "1024" },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/staging disk admission refused: .* inodes/);
    expect(readdirSync(releaseRoot).filter((name) => name !== ".agent-bridge-deploy.lock")).toEqual([]);
  });

  it("deploys from --release alone, treating the operator's instruction as sufficient authorization", () => {
    const fixture = makeRelease();
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-stage-"));
    const result = spawnSync("python3", [DEPLOYER, "--release", fixture.archive], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_DEPLOY_TEST: "1", AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`deployed ${COMMIT}`);
    expect(readFileSync(join(releaseRoot, COMMIT, "runtime.js"), "utf8")).toBe("runtime\n");
  });

  it("replaces an older installed rollout helper with the staged fenced helper before its first stop (#1207)", () => {
    const fixture = createFixture();
    const release = makeRelease(fixture.expectedCommit, true);
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-upgrade-"));
    const installedRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-old-"));
    const installedDeployer = join(installedRoot, "agent-bridge-deploy");
    copyFileSync(DEPLOYER, installedDeployer);
    mkdirSync(join(installedRoot, "usr/local/sbin"), { recursive: true });
    mkdirSync(join(installedRoot, "usr/local/libexec"), { recursive: true });
    const installedHelpers = [
      "usr/local/sbin/rollout-agent-bridge",
      "usr/local/libexec/agent-bridge-release-activate",
      "usr/local/libexec/agent-bridge-rollout-restore",
      "usr/local/libexec/agent-bridge-rollout-authorization.py",
      "usr/local/libexec/agent-bridge-rollout-acceptance.py",
    ];
    for (const path of installedHelpers) {
      writeFileSync(join(installedRoot, path), "#!/bin/sh\necho 'unsafe old rollout helper invoked'\nexit 96\n", { mode: 0o755 });
    }
    const installedRollout = join(installedRoot, installedHelpers[0]);
    const installedRestore = join(installedRoot, installedHelpers[2]);
    const fixtureRestore = join(fixture.root, "bin", "rollout-restore");
    // The non-root rollout fixture's fixed bin path represents the installed
    // helper. Map the actual refreshed bytes there, just as the production
    // caller sees the refreshed private path and its matching config pin.
    const runner = join(installedRoot, "run-refreshed-rollout");
    writeFileSync(runner, `#!/bin/sh
set -eu
/usr/bin/cp --preserve=mode -- "${installedRestore}" "${fixtureRestore}.new"
/usr/bin/mv -T -- "${fixtureRestore}.new" "${fixtureRestore}"
exec "${installedRollout}" "$@"
`, { mode: 0o750 });
    const result = spawnSync("python3", [installedDeployer, "--release", release.archive, "--approval", release.approval], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_BRIDGE_DEPLOY_TEST: "1",
        AGENT_BRIDGE_DEPLOY_TEST_STAGE_HELPER: resolve("scripts/release-stage.py"),
        AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot,
        AGENT_BRIDGE_DEPLOY_TEST_HELPER_ROOT: installedRoot,
        AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG: fixture.configFile,
        AGENT_BRIDGE_DEPLOY_TEST_RUNNER: runner,
        AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
        FAKE_IDLE_UPGRADE_STATE: "deferred_busy",
      },
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("provider_sessions_active");
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("unsafe old rollout helper invoked");
    expect(readFileSync(installedRollout, "utf8")).toContain("release_rollout_idle_fence");
    expect(readFileSync(fixtureRestore)).toEqual(readFileSync(installedRestore));
    expect(readFileSync(fixture.configFile, "utf8")).toContain(`rollout_restore_sha256=${sha256(readFileSync(installedRestore))}`);
    const actions = readFileSync(fixture.actionLog, "utf8");
    expect(actions).toContain("scripts/idle-maintenance.ts acquire");
    expect(actions).not.toContain("systemctl:stop");
  }, 15_000);

  it("hands the one-command deployment into the existing containment and acceptance state machine", () => {
    const fixture = createFixture();
    const release = makeRelease(fixture.expectedCommit);
    const releaseRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-state-"));
    const installedRoot = mkdtempSync(join(tmpdir(), "agent-bridge-deploy-installed-"));
    const installedDeployer = join(installedRoot, "sbin", "agent-bridge-deploy");
    const installedStage = join(installedRoot, "libexec", "agent-bridge-release-stage");
    mkdirSync(join(installedRoot, "sbin"), { recursive: true });
    mkdirSync(join(installedRoot, "libexec"), { recursive: true });
    copyFileSync(DEPLOYER, installedDeployer);
    copyFileSync("scripts/release-stage.py", installedStage);
    chmodSync(installedDeployer, 0o750);
    chmodSync(installedStage, 0o750);
    const result = spawnSync("python3", [installedDeployer, "--release", release.archive, "--approval", release.approval], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_BRIDGE_DEPLOY_TEST: "1",
        AGENT_BRIDGE_DEPLOY_TEST_STAGE_HELPER: installedStage,
        AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT: releaseRoot,
        AGENT_BRIDGE_DEPLOY_TEST_RUNNER: helperPath,
        AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
        FAKE_CORRUPT_DB: fixture.dbPaths[0],
      },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(`deployed ${fixture.expectedCommit}`);
    expect(existsSync(join(fixture.root, "started"))).toBe(true);
    const artifactDir = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    expect(JSON.parse(readFileSync(join(artifactDir, "deployment-result.json"), "utf8"))).toEqual(expect.objectContaining({
      status: "complete",
      targetCommit: fixture.expectedCommit,
      artifactSha256: release.releaseSha,
      environment: "production-content-crawler",
      approvalReference: "issue-183-simplified",
    }));
  }, 15_000);

  it("exposes exactly the two operator inputs and rejects the old multi-file flags", () => {
    const help = spawnSync("python3", [DEPLOYER, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--release");
    expect(help.stdout).toContain("--approval");
    expect(help.stdout).not.toContain("--evidence-file");
    expect(help.stdout).not.toContain("--artifact-sha256");
    expect(help.stdout).not.toContain("--internal-worker");
  });

  it("validates the fixed guest profile entry, stdin UUID hashing, snapshot inventory, and lock requirement", () => {
    const root = mkdtempSync(join(tmpdir(), "guest-profile-entry-"));
    const program = String.raw`
import fcntl, hashlib, importlib.util, io, json, os, pathlib, pwd, subprocess, sys
spec = importlib.util.spec_from_file_location("deployer", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
root = pathlib.Path(sys.argv[2]).resolve()
etc = root / "etc" / "agent-bridge"
etc.mkdir(parents=True, mode=0o700)
env_file = etc / "bridge.env"
env_file.write_text("BRIDGE_EXECUTION_MODE=trusted\n")
env_file.chmod(0o600)
opt = root / "opt"
opt.mkdir(mode=0o700)
lock = opt / ".agent-bridge-release-transaction.lock"
lock.write_text("")
lock.chmod(0o600)
db_root = root / "var" / "lib" / "agent-bridge"
db_root.mkdir(parents=True, mode=0o700)
for name in ("interactive.sqlite", "worker.sqlite", "health.sqlite"):
    p = db_root / name
    p.write_text("")
    p.chmod(0o600)
releases = opt / "agent-bridge" / "releases"
releases.mkdir(parents=True, mode=0o700)
current = releases / "current"
log_dir = root / "var" / "lib" / "agent-bridge-rollouts"
log_dir.mkdir(parents=True, mode=0o700)
backup_dir = root / "var" / "backups" / "agent-bridge"
backup_dir.mkdir(parents=True, mode=0o700)

m.GUEST_ROLLOUT_LOCK = lock
m.GUEST_BRIDGE_ENV = env_file
m.GUEST_DB_ROOT = db_root
m.GUEST_RELEASE_ROOT = releases
m.GUEST_LOG_DIR = log_dir

uuid = "1111111a-2222-3333-4444-55555555555f"
assert m.read_guest_stdin_identity(io.StringIO(uuid + "\n")) == uuid
for bad in ("", "not-a-uuid\n", uuid.upper() + "\n", uuid + "\n" + uuid + "\n", uuid + "\x00\n"):
    try:
        m.read_guest_stdin_identity(io.StringIO(bad))
    except m.RolloutReceiptError:
        pass
    else:
        raise AssertionError(f"accepted bad uuid: {bad!r}")

runtime_user = pwd.getpwuid(os.geteuid()).pw_name
interactive = str(db_root / "interactive.sqlite")
worker = str(db_root / "worker.sqlite")
health = str(db_root / "health.sqlite")
base_doc = {
    "schemaVersion": 1,
    "environment": "guest-test",
    "runtimeUser": runtime_user,
    "nodeBin": os.path.realpath(sys.executable),
    "backupDir": str(backup_dir),
    "logDir": str(log_dir),
    "releaseRoot": str(releases),
    "currentPointer": str(current),
    "releaseStageSha256": "a" * 64,
    "units": ["agent-bridge-outward-capacity.service", "agent-bridge-bot.service"],
    "activeRestartCohort": ["agent-bridge-outward-capacity.service"],
    "databases": [interactive, worker, health],
    "roles": {interactive: "interactive", worker: "shared", health: "health"},
    "primaryByUnit": {
        "agent-bridge-outward-capacity.service": interactive,
        "agent-bridge-bot.service": interactive,
    },
    "effectiveEnvironment": {
        "BRIDGE_PROJECT_DIR": "/apps",
        "BRIDGE_ACP_WORKSPACE_ROOT": "/apps",
        "DB_PATH": interactive,
        "NODE_BIN": os.path.realpath(sys.executable),
        "INTERACTIVE_CLI_CHAIN": "claude",
        "INTERACTIVE_DEFAULT_CLI": "claude",
        "BRIDGE_EXECUTION_MODE": "trusted",
        "BRIDGE_CURRENT_RELEASE_DIR": str(current),
    },
}

snap = root / "snapshot.json"
raw = json.dumps(base_doc).encode()
snap.write_bytes(raw)
snap.chmod(0o600)
read_raw, parsed = m.read_guest_snapshot_file(snap, os.geteuid())
assert read_raw == raw and parsed == base_doc
profile = m.validate_guest_snapshot(read_raw, parsed, uuid, snapshot_path=snap)
assert profile["installationIdentitySha256"] == hashlib.sha256(uuid.encode()).hexdigest()
assert uuid not in json.dumps(profile["guestSnapshot"])

# Reject non-private mode and symlinked snapshot.
snap.chmod(0o644)
try:
    m.read_guest_snapshot_file(snap, os.geteuid())
except m.RolloutReceiptError:
    pass
else:
    raise AssertionError("accepted world-readable snapshot")
snap.chmod(0o600)
alias = root / "snap-alias.json"
alias.symlink_to(snap)
try:
    m.read_guest_snapshot_file(alias, os.geteuid())
except (m.RolloutReceiptError, OSError):
    pass
else:
    raise AssertionError("accepted symlinked snapshot")

# Reject duplicate JSON keys.
dup_snap = root / "dup.json"
dup_snap.write_text('{"schemaVersion":1,"schemaVersion":1}')
dup_snap.chmod(0o600)
try:
    m.read_guest_snapshot_file(dup_snap, os.geteuid())
except m.RolloutReceiptError:
    pass
else:
    raise AssertionError("accepted duplicate JSON keys")

# Reject retired unit, missing outward unit, missing interactive DB, and raw UUID env leak.
for mutate in (
    lambda d: d.update(units=[*d["units"], "agent-bridge-health.service"]),
    lambda d: d.update(units=["agent-bridge-bot.service"], activeRestartCohort=[], primaryByUnit={"agent-bridge-bot.service": interactive}),
    lambda d: d.update(databases=[worker], roles={worker: "shared"}),
    lambda d: d.update(activeRestartCohort=["agent-bridge-unknown.service"]),
):
    bad = json.loads(raw)
    mutate(bad)
    try:
        m.validate_guest_snapshot(json.dumps(bad).encode(), bad, uuid)
    except m.RolloutReceiptError:
        pass
    else:
        raise AssertionError(f"accepted invalid snapshot: {bad}")

# Unlocked FD must be refused before reading snapshot or stdin.
fd = os.open(lock, os.O_RDWR)
try:
    try:
        m.run_guest_transaction(root / "archive.tar.gz", "b" * 40, "c" * 64, snap, fd, stdin=io.StringIO(uuid + "\n"))
    except m.RolloutReceiptError:
        pass
    else:
        raise AssertionError("accepted unlocked guest lock fd")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    owner = m.RolloutReceiptStore(profile, ((lock, fd),))
    inventory = m.read_managed_inventory(owner, releases, releases)
    assert inventory["resolvingUnits"][worker] == []
    assert inventory["resolvingUnits"][health] == []
    assert inventory["resolvingUnits"][interactive] == ["agent-bridge-outward-capacity.service", "agent-bridge-bot.service"]
    binding = m.read_protected_desk_binding(owner, releases, inventory)
    assert binding["installationIdentitySha256"] == profile["installationIdentitySha256"]
    assert uuid not in json.dumps(binding)
    # Raw UUID in effectiveEnvironment is rejected (not in allowed keys).
    leak = json.loads(raw)
    leak["effectiveEnvironment"]["AGENT_BRIDGE_INSTALLATION_ID"] = uuid
    leak_profile = m.validate_guest_snapshot(json.dumps(leak).encode(), leak, uuid)
    leak_owner = m.RolloutReceiptStore(leak_profile, ((lock, fd),))
    try:
        m.read_protected_desk_binding(leak_owner, releases, inventory)
    except m.RolloutReceiptError:
        pass
    else:
        raise AssertionError("accepted AGENT_BRIDGE_INSTALLATION_ID in guest binding")
finally:
    os.close(fd)

# CLI flag validation refuses mixing guest and protected flags.
cli = subprocess.run([sys.executable, sys.argv[1], "--guest-profile", "--handoff", "--release", str(snap),
                      "--snapshot", str(snap), "--lock-fd", "3", "--commit", "b"*40, "--sha256", "c"*64],
                     capture_output=True, text=True, check=False)
assert cli.returncode == 2
cli2 = subprocess.run([sys.executable, sys.argv[1], "--snapshot", str(snap)],
                      capture_output=True, text=True, check=False)
assert cli2.returncode == 2
print("guest_profile_entry_ok")
`;
    try {
      const result = spawnSync("/usr/bin/python3", ["-I", "-c", program, resolve(DEPLOYER), root], { encoding: "utf8", timeout: 10000 });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("guest_profile_entry_ok");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// The guest controller driven forward end to end: real release staging, drain,
// host-component preparation, containment, backup, migration, activation and Bash
// start/stop owners over a guest-shaped fake host: no /etc/default unit files, and
// the cleanup timer installed as Platform provisions it.
describe("guest managed transaction forward path", () => {
  const REQUIRED = "agent-bridge-outward-capacity.service";
  const BOT = "agent-bridge-bot.service";
  const INACTIVE = "agent-bridge-discord-interactive.service";

  // A stand-in installer behind the real phase protocol; the product code writes
  // every preparation receipt.
  const COMPONENT = `#!/usr/bin/env bash
set -euo pipefail
phase="\${AGENT_BRIDGE_HOST_COMPONENT_PHASE:-converge}"
if [[ "\${1:-}" == --print-required-bytes ]]; then echo 0; exit 0; fi
release="$(basename "$(dirname "$(dirname "$(readlink -f "$0")")")")"
echo "$phase \${release:0:1}" >> "$FIXTURE_COMPONENT_DIR/component.log"
[[ ! -e "$FIXTURE_COMPONENT_DIR/broken-\${release:0:1}" ]] || exit 1
if [[ "$phase" == verify ]]; then echo host_component_health=healthy; else echo host_component_status=converged; fi
`;

  const drive = (scenario: string) => {
    const fixture = createFixture();
    const root = mkdtempSync(join(fixture.root, "guest-"));
    const identity = "1735d547-5246-4a5d-9415-464ce59674d9";
    const databaseDir = join(root, "db");
    mkdirSync(databaseDir, { mode: 0o750 });
    for (const [name, role] of [["interactive", "interactive"], ["worker", "shared"], ["health", "health"]] as const) {
      const path = join(databaseDir, `${name}.sqlite`);
      const db = openDb(path, { databaseRole: role });
      try {
        db.setSetting("agent_bridge_installation_id", identity);
        db.setSetting("agent_bridge_database_provenance", JSON.stringify({ schemaVersion: 1, source: "fresh-install", role, path, installationId: identity }));
      } finally { db.close(); }
    }
    const bundle = (source: string, out: string) =>
      execFileSync("./node_modules/.bin/esbuild", [resolve(source), "--bundle", "--platform=node", "--format=esm", "--packages=external", "--log-level=warning", `--outfile=${out}`]);
    const compiledDb = join(root, "db.js");
    bundle("src/db.ts", compiledDb);
    bundle("scripts/idle-maintenance.ts", join(fixture.root, "idle-maintenance-bundled.mjs"));
    const previous = makeRelease(COMMIT, true, false, { "dist/db.js": compiledDb }, COMPONENT);
    const candidate = makeRelease("a".repeat(40), true, false, { "dist/db.js": compiledDb }, COMPONENT);
    const program = String.raw`
import fcntl,importlib.util,io,json,os,pathlib,shutil,stat,sys
P=pathlib.Path
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root,host,archive,candidate=map(P,sys.argv[2:6]); previous_sha,candidate_sha,node,scenario,identity=sys.argv[6:11]
previous,candidate_commit="1"*40,"a"*40
REQUIRED,BOT,INACTIVE="${REQUIRED}","${BOT}","${INACTIVE}"
os.environ["AGENT_BRIDGE_ROLLOUT_TEST_ROOT"]=str(host)
os.environ["AGENT_BRIDGE_RELEASE_ACTIVATE_TEST"]="1"
runuser=host/"bin/runuser"; source=runuser.read_text()
needle='if [ "${"$"}{1:-}" = -- ]; then shift; fi'
assert needle in source
runuser.write_text(source.replace(needle,needle+'\nif [[ "${"$"}{2:-}" == */tsx/dist/cli.mjs && "${"$"}{3:-}" == */scripts/idle-maintenance.ts && "${"$"}{4:-}" == status ]]; then exec "$1" "'+str(host/"idle-maintenance-bundled.mjs")+'" "${"$"}{@:4}"; fi',1))
def private(path,executable):
    info=path.lstat()
    assert stat.S_ISREG(info.st_mode) and info.st_uid==os.geteuid() and not info.st_mode&0o022
m.validate_private_file=private
# Hosted runners have no runtime account; resolve it to the test user.
account,getpwnam=m.pwd.getpwuid(os.geteuid()),m.pwd.getpwnam
m.pwd.getpwnam=lambda name: account if name=="agentbridge" else getpwnam(name)
etc=root/"etc"; etc.mkdir(mode=0o700); releases=root/"releases"; releases.mkdir()
backup=root/"backup"; backup.mkdir(mode=0o700); logs=root/"logs"; logs.mkdir(mode=0o700)
m.GUEST_BRIDGE_ENV=etc/"bridge.env"; m.GUEST_BRIDGE_ENV.write_text("fixture\n"); m.GUEST_BRIDGE_ENV.chmod(0o600)
(host/"opt").mkdir(); m.GUEST_ROLLOUT_LOCK=host/"opt/.agent-bridge-release-transaction.lock"; m.GUEST_DB_ROOT=root/"db"
m.RELEASE_STAGE_HELPER=root/"release-stage"
shutil.copy2("scripts/release-stage.py",m.RELEASE_STAGE_HELPER); m.RELEASE_STAGE_HELPER.chmod(0o700)
m.staging_module(m.RELEASE_STAGE_HELPER).stage(archive,releases,previous,previous_sha,archive.stat().st_size)
(releases/"current").symlink_to(previous)
# Root-only private ACP initialize has its own test; everything else is real.
probed=[]
m.verify_managed_protected_desk=lambda owner: probed.append(os.readlink(releases/"current"))
dbs=[str(root/"db"/(name+".sqlite")) for name in ("interactive","worker","health")]
units=[BOT,REQUIRED]+([INACTIVE] if scenario=="inactive-unit" else [])
cohort=[BOT,REQUIRED]
for unit in units:
    cgroup=host/"sys/fs/cgroup/agent-bridge-test"/unit; cgroup.mkdir(parents=True,exist_ok=True); (cgroup/"cgroup.procs").touch()
(host/"active-units").write_text("".join(unit+"\n" for unit in cohort))
(host/"systemd").mkdir(exist_ok=True)
(host/"systemd"/REQUIRED).write_text("# fixture installed guest capacity unit\n")
environment={"BRIDGE_PROJECT_DIR":"/apps","BRIDGE_ACP_WORKSPACE_ROOT":"/apps","DB_PATH":dbs[0],"NODE_BIN":node,
  "INTERACTIVE_CLI_CHAIN":"codex,claude","INTERACTIVE_DEFAULT_CLI":"codex","BRIDGE_EXECUTION_MODE":"trusted",
  "BRIDGE_CURRENT_RELEASE_DIR":str(releases/"current")}
snapshot=root/"snapshot.json"
snapshot.write_text(json.dumps({"schemaVersion":1,"environment":"guest-test","runtimeUser":"agentbridge","nodeBin":node,
  "backupDir":str(backup),"logDir":str(logs),"releaseRoot":str(releases),"currentPointer":str(releases/"current"),
  "releaseStageSha256":m.digest(m.RELEASE_STAGE_HELPER),"units":units,"activeRestartCohort":cohort,"databases":dbs,
  "roles":dict(zip(dbs,("interactive","shared","health"))),"primaryByUnit":{unit:dbs[0] for unit in units},
  "effectiveEnvironment":environment})); snapshot.chmod(0o600)
if scenario=="candidate-failure":
    os.environ["FAKE_FAIL_RECOVERY_START"]="1" # only the first resident start fails
# Descriptor restore needs root: use the rollout fixture's existing sudo wrapper.
# Real preparation writes root-owned receipts; substitute only the root identity
# checks around the product function.
PREPARE="""
import os,runpy,sys
from pathlib import Path
helper=sys.argv[1]; args=sys.argv[2:]
value=lambda flag: args[args.index(flag)+1]
m=runpy.run_path(helper,run_name="fixture")
os.chown=lambda *a,**k: None
m["prepare_release_host_components"].__globals__["production_mode"]=lambda: True
releases=Path(value("--release-root")); commit=value("--expected-commit")
import json
print(json.dumps(m["prepare_release_host_components"](releases,releases/commit,commit,Path(value("--current")))))
"""
actual_run=m.subprocess.run
def restore_as_root(argv,*args,**kwargs):
    if "--prepare-host-components" in argv:
        argv=[argv[0],"-c",PREPARE,*argv[1:]]
    if any("managed_restore_backup_rows" in str(a) for a in argv):
        argv=[str(host/"bin/rollout-restore") if str(a).endswith("/scripts/rollout-restore.py") else a for a in argv]
    return actual_run(argv,*args,**kwargs)
m.subprocess.run=restore_as_root
fd=os.open(m.GUEST_ROLLOUT_LOCK,os.O_CREAT|os.O_RDWR,0o600); fcntl.flock(fd,fcntl.LOCK_EX)
# Platform installs and enables the cleanup units from the staged release.
for unit in ("agent-bridge-tmp-cleanup.service","agent-bridge-tmp-cleanup.timer"):
    (host/"etc/systemd/system"/unit).write_text((releases/previous/"systemd"/unit).read_text().replace("BRIDGE_USER","agentbridge"))
(host/"cleanup-timer-enabled").touch(); (host/"cleanup-timer-active").touch()
os.environ["FIXTURE_COMPONENT_DIR"]=str(root)
shared=etc/"agent-bridge-shared"; m.GUEST_SHARED_ENV=shared
if scenario!="shared-env-missing":
    shared.write_text(""); shared.chmod(0o600)
refused={"previous-preparation-failure":"broken-1","candidate-preparation-failure":"broken-a","shared-env-missing":None}
if scenario in refused:
    MESSAGE={"previous-preparation-failure":"host component preparation","candidate-preparation-failure":"host component preparation","shared-env-missing":"shared environment"}
    if refused[scenario]: (root/refused[scenario]).touch()
    try: m.run_guest_transaction(candidate,candidate_commit,candidate_sha,snapshot,fd,stdin=io.StringIO(identity+"\n"))
    except m.RolloutReceiptError as error: assert MESSAGE[scenario] in str(error),error
    else: raise AssertionError("unprepared guest was admitted")
    assert not (etc/"rollout-transaction/receipt.json").exists()
    assert os.readlink(releases/"current")==previous
    assert sorted((host/"active-units").read_text().split())==sorted(cohort)
    actions=(host/"actions.log").read_text() if (host/"actions.log").exists() else ""
    assert "systemctl:stop " not in actions and "systemctl:start " not in actions,actions
    print("guest_forward_ok"); raise SystemExit
def run():
    return m.run_guest_transaction(candidate,candidate_commit,candidate_sha,snapshot,fd,stdin=io.StringIO(identity+"\n"))
if scenario.startswith("interrupted-"):
    # The entry dies at one durable phase; only re-running it may recover.
    class Died(BaseException): pass
    def die(*args,**kwargs): raise Died
    phase=scenario.split("-",1)[1]
    owner,name={"draining":(m,"contain_managed_transaction"),"contained":(m,"backup_managed_transaction"),
        "backed_up":(m,"migrate_and_start_managed_candidate"),"switching":(m.RolloutReceiptStore,"advance"),
        "verifying":(m,"accept_managed_started")}[phase]
    original=getattr(owner,name)
    def die_verifying(self,target,*args):
        if target=="verifying": raise Died
        return original(self,target,*args)
    setattr(owner,name,die_verifying if phase=="switching" else die)
    try: run()
    except Died: pass
    else: raise AssertionError("transaction was not interrupted")
    assert json.loads((etc/"rollout-transaction/receipt.json").read_text())["phase"]==phase
    setattr(owner,name,original)
    result=run()
    receipt=json.loads((etc/"rollout-transaction/receipt.json").read_text())
    assert (result["status"],result["activeCommit"])==("rolled_back",previous),result
    assert receipt["phase"]=="accepted" and receipt["outcome"]=="rolled_back",receipt
    assert os.readlink(releases/"current")==previous
    assert sorted((host/"active-units").read_text().split())==sorted(cohort)
    assert all(stat.S_IMODE(os.stat(db).st_mode)&0o600==0o600 for db in dbs)
    print("guest_forward_ok"); raise SystemExit
result=run()
expected=("rolled_back",previous) if scenario=="candidate-failure" else ("deployed",candidate_commit)
assert (result["status"],result["activeCommit"])==expected,result
receipt=json.loads((etc/"rollout-transaction/receipt.json").read_text())
assert receipt["phase"]=="accepted" and receipt["activeCommit"]==expected[1] and receipt["backupManifestSha256"],receipt
assert probed==[expected[1]],probed
assert sorted((host/"active-units").read_text().split())==sorted(cohort),(host/"active-units").read_text()
log=(root/"component.log").read_text().split("\n")
prepared=[line for line in log if line.startswith("prepare ")]
assert prepared==["prepare 1","prepare a"],log
for commit in (previous,candidate_commit):
    assert stat.S_IMODE((releases/".host-components-prepared"/(commit+".json")).stat().st_mode)==0o400
starts=[line for line in (host/"actions.log").read_text().splitlines() if line.startswith("systemctl:start ")]
assert starts and not any(INACTIVE in line for line in starts),starts
assert all(stat.S_IMODE(os.stat(db).st_mode)&0o600==0o600 for db in dbs)
print("guest_forward_ok")
`;
    const result = spawnSync("python3", ["-c", program, resolve(DEPLOYER), root, fixture.root, previous.archive, candidate.archive,
      previous.releaseSha, candidate.releaseSha, process.execPath, scenario, identity], {
      encoding: "utf8", timeout: 90000, env: { ...process.env, AGENT_BRIDGE_RELEASE_STAGE_TEST: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("guest_forward_ok");
  };

  it.each(["success", "candidate-failure", "inactive-unit"])("drives run_guest_transaction (%s)", (scenario) => {
    drive(scenario);
  }, 120000);

  it.each(["draining", "contained", "backed_up", "switching", "verifying"])(
    "recovers an entry that died while %s by re-running it", (phase) => {
      drive(`interrupted-${phase}`);
    }, 120000);

  it.each(["previous-preparation-failure", "candidate-preparation-failure", "shared-env-missing"])(
    "refuses before drain, with services running and no receipt (%s)", (scenario) => {
      drive(scenario);
    }, 120000);

  it("takes containment authority from the held guest lock, only for the guest profile", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-guest-authority-"));
    const program = String.raw`
import fcntl,importlib.util,os,pathlib,sys
P=pathlib.Path
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root=P(sys.argv[2])
(root/"etc").mkdir(mode=0o700); (root/"opt").mkdir(mode=0o700)
m.GUEST_BRIDGE_ENV=root/"etc/bridge.env"; m.GUEST_ROLLOUT_LOCK=root/"opt/lock"
os.environ.pop(m.DEPLOY_UNIT_ENV,None)
class Passed(Exception): pass
def passed(*args,**kwargs): raise Passed
m.verify_prior_helper_cohort=passed
manifest={"ownerUnit":"agent-bridge-deploy-1.service"}; receipt={"previousCommit":"1"*40}
fd=os.open(m.GUEST_ROLLOUT_LOCK,os.O_CREAT|os.O_RDWR,0o600)
def outcome(profile,*,uid=0):
    # The lock identity check uses the real owner; only the root-only gate sees uid 0.
    owner=m.RolloutReceiptStore(profile,((m.GUEST_ROLLOUT_LOCK,fd),))
    require=owner._require_lock
    def require_as_caller():
        owner.uid=os.geteuid()
        try: require()
        finally: owner.uid=uid
    owner._require_lock=require_as_caller; owner.uid=uid
    try: m.verified_managed_containment_helpers(owner,receipt,manifest)
    except Passed: return "admitted"
    except m.RolloutReceiptError as error: return str(error)
guest={"config":m.GUEST_BRIDGE_ENV,"guestSnapshot":{}}
assert "lock is unverified" in outcome(guest),outcome(guest)
fcntl.flock(fd,fcntl.LOCK_EX)
assert outcome(guest)=="admitted",outcome(guest)
os.environ["AGENT_BRIDGE_ROLLOUT_GUEST"]="1"
for protected in ({"config":root/"etc/rollout.conf"},{"config":root/"etc/rollout.conf","guestSnapshot":{}},{"config":m.GUEST_BRIDGE_ENV}):
    assert "exact handoff worker" in outcome(protected),(protected,outcome(protected))
print("guest_authority_ok")
`;
    const result = spawnSync("python3", ["-c", program, resolve(DEPLOYER), root], {
      encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    rmSync(root, { recursive: true, force: true });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("guest_authority_ok");
  });

  it("reaps orphans at once and keeps the guest lock until every descendant exits", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-guest-orphan-"));
    const program = String.raw`
import importlib.util,os,pathlib,subprocess,sys,time
P=pathlib.Path
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root=P(sys.argv[2])
m.supervise_guest_descendants()
# Only the worker returns. Neither orphan inherits the lock descriptor.
def orphan(script,*args):
    subprocess.run(["/bin/sh","-c",script,"sh",*map(str,args)],check=True)
orphan('sleep 0.2 >/dev/null 2>&1 & echo $! > "$1"',root/"pid")
time.sleep(1)
# A zombie cannot be inspected by the guest's writer scan, so none may linger.
assert not P("/proc/"+(root/"pid").read_text().strip()).exists(),"exited orphan was not reaped"
orphan('(sleep 1; : > "$1") >/dev/null 2>&1 &',root/"done")
assert not (root/"done").exists()
sys.exit(3)
`;
    const result = spawnSync("python3", ["-c", program, resolve(DEPLOYER), root], {
      encoding: "utf8", timeout: 30000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    const finished = existsSync(join(root, "done"));
    rmSync(root, { recursive: true, force: true });
    expect(result.status, result.stdout + result.stderr).toBe(3);
    expect(finished, "guest entry returned while a descendant was still running").toBe(true);
  });
});


it("rejects an incompatible target before refreshing a registered Desk socket's release owner", () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-socket-floor-"));
  try {
    // Invoke the actual manifest compatibility predicate over a rendered
    // installed optional pair and independently hashed active/target records.
    // Root profile/path validation remains with the production entry point.
    const result = spawnSync("python3", ["-I", "-B", "-c", String.raw`
import hashlib, importlib.util, os, pathlib, sys
spec=importlib.util.spec_from_file_location("deployer", sys.argv[1])
m=importlib.util.module_from_spec(spec); sys.modules[spec.name]=m; spec.loader.exec_module(m)
root=pathlib.Path(sys.argv[2]); source=root/"release"; installed=root/"units"
(source/"systemd").mkdir(parents=True); installed.mkdir()
names=("agent-bridge-desk-acp.socket","agent-bridge-desk-acp@.service")
records=[]
for name in names:
    path="systemd/"+name
    data=b"User=BRIDGE_USER\n"
    (source/path).write_bytes(data)
    (source/path).chmod(0o444)
    (installed/name).write_bytes(data.replace(b"BRIDGE_USER",b"fixture"))
    records.append(dict(path=path,size=len(data),sha256=hashlib.sha256(data).hexdigest()))
(source/"scripts").mkdir()
for name in ("rollout-agent-bridge.sh","agent-bridge-deploy.py"):
    path="scripts/"+name; data=pathlib.Path(sys.argv[1]).with_name(name).read_bytes()
    (source/path).write_bytes(data); (source/path).chmod(0o444)
    records.append(dict(path=path,size=len(data),sha256=hashlib.sha256(data).hexdigest()))
active=dict(schema_version=1,commit="a"*40,files=records)
candidate=dict(schema_version=1,commit="b"*40,files=records, _standalone_desk_socket_api1=True)
def check(target):
    m.require_compatible_desk_socket_templates(source,active,installed,"fixture",target,os.getuid())
check(candidate)
for bad in [dict(candidate,files=[]), dict(candidate,files=records[:1]),
            dict(candidate,files=[dict(records[0],sha256="0"*64),*records[1:]]),
            dict(candidate,_standalone_desk_socket_api1=False),
            dict(candidate,_standalone_desk_socket_api1="true"),
            {key:value for key,value in candidate.items() if key!="_standalone_desk_socket_api1"}]:
    try: check(bad)
    except RuntimeError: pass
    else: raise AssertionError("incompatible release accepted")
owner=source/"scripts/agent-bridge-deploy.py"
original=owner.read_bytes(); record=next(entry for entry in records if entry["path"]=="scripts/agent-bridge-deploy.py")
old_record=dict(record)
marker=b"# AGENT_BRIDGE_DESK_SOCKET_CONTAINMENT_API=1\n"
data=original.replace(marker,b"",1)
owner.chmod(0o644);owner.write_bytes(data);owner.chmod(0o444)
record.update(size=len(data),sha256=hashlib.sha256(data).hexdigest())
try: check(candidate)
except RuntimeError: pass
else: raise AssertionError("active manifest-bound but regressed owner accepted")
owner.chmod(0o644);owner.write_bytes(original);owner.chmod(0o444);record.update(old_record)
(installed/names[1]).write_text("different")
try: check(candidate)
except RuntimeError: pass
else: raise AssertionError("changed installed template accepted")
print("exact installed and active templates required in target manifest")
`, DEPLOYER, root], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("exact installed and active templates required in target manifest");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("refuses the incompatible registered socket target before accepting, resuming, or refreshing a deployment", () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-socket-boundaries-"));
  try {
    const result = spawnSync("python3", ["-I", "-B", "-c", String.raw`
import contextlib, hashlib, importlib.util, json, os, pathlib, sys
spec=importlib.util.spec_from_file_location("deployer", sys.argv[1])
m=importlib.util.module_from_spec(spec); sys.modules[spec.name]=m; spec.loader.exec_module(m)
root=pathlib.Path(sys.argv[2]); uid=os.getuid()
commit="a"*40; target="b"*40; sha="c"*64
releases=root/"releases"; release=releases/commit; unit_dir=root/"units"
(release/"systemd").mkdir(parents=True); unit_dir.mkdir()
current=releases/"current"; current.symlink_to(commit)
names=("agent-bridge-desk-acp.socket","agent-bridge-desk-acp@.service")
records=[]
for name in names:
    path="systemd/"+name; data=b"User=BRIDGE_USER\n"
    (release/path).write_bytes(data); (release/path).chmod(0o444)
    (unit_dir/name).write_bytes(data.replace(b"BRIDGE_USER",b"fixture"))
    records.append(dict(path=path,size=len(data),sha256=hashlib.sha256(data).hexdigest()))
(release/"scripts").mkdir()
for name in ("rollout-agent-bridge.sh","agent-bridge-deploy.py"):
    path="scripts/"+name; data=pathlib.Path(sys.argv[1]).with_name(name).read_bytes()
    (release/path).write_bytes(data); (release/path).chmod(0o444)
    records.append(dict(path=path,size=len(data),sha256=hashlib.sha256(data).hexdigest()))
(release/"manifest.json").write_text(json.dumps(dict(schema_version=1,commit=commit,files=records)))
bad=dict(schema_version=1,commit=target,files=records,_standalone_desk_socket_api1=False)
m.VERIFIED_MANIFESTS[sha]=bad
# Map the already-proven fixed host profile to isolated files. All template
# manifest/readback validation and actual entrypoint control flow remain real.
m.DESK_SOCKET_UNIT_DIRECTORY=unit_dir; m.DESK_SOCKET_RELEASE_ROOT=releases
m.ROLLOUT_CONFIG=root/"rollout.conf"
m.os.geteuid=lambda:0
m.reject_root_test_overrides=lambda:None
m.validate_private_file=lambda *a:None
m.validate_private_helper=lambda *a:None
m.validate_root_directory=lambda *a:None
m.verify_runtime_sudo=lambda *a:None
m.managed_rollout_owner_present=lambda *a:False
m.integrated_protected_owner_present=lambda:False
m.require_existing_upgrade_current=lambda *a:None
m.read_transaction_profile=lambda *a:dict(release_root=releases,current=current,
    values=dict(log_dir="/var/lib/agent-bridge-rollouts",runtime_user="fixture"),
    units=["agent-bridge-outward-capacity.service"],databases=["/var/lib/agent-bridge/interactive/bridge.sqlite"])
actual_read=m.read_trusted_bytes
m.read_trusted_bytes=lambda path,_uid,limit,**kw:actual_read(path,uid,limit,**kw)
m.configured_value=lambda _,key:{"environment":"fixture","release_root":str(releases)}[key]
m.validate_archive=lambda *a,**kw:(target,sha,None)
m.validate_durable_handoff_manifest=lambda *a:bad
m.handoff_deployment_lock=lambda *a:contextlib.nullcontext(None)
handoffs=root/"handoffs"; handoffs.mkdir()
directory=handoffs/(target+"-"+sha); directory.mkdir()
archive=directory/"release.tar.gz"; archive.touch()
m.handoff_root=lambda *a:handoffs
m.secure_handoff_directory=lambda *a,**kw:None
m.read_handoff_result=lambda *a:{"status":"accepted","targetCommit":target,"archiveSha256":sha}
m.secure_handoff_archive=lambda *a:True
def unexpected(*a,**kw): raise AssertionError("deployment effect or target dispatch reached before socket floor")
for name in ["update_handoff_result","stage_handoff_installer","stage_verified_archive","refresh_privileged_helpers","handoff_unit_is_active"]:
    setattr(m,name,unexpected)
m.subprocess.run=unexpected
failures=[]
for name,invoke in [
    ("accept",lambda:m.accept_handoff(archive,None,None)),
    ("resume",m.resume_pending_handoff),
    ("refresh",lambda:m._run_deployment(archive,None)),
]:
    try: invoke()
    except RuntimeError as error:
        if "Desk socket release compatibility floor" in str(error):
            print(name+" refused before effect")
            continue
        failures.append((name,str(error)))
    except Exception as error:
        failures.append((name,str(error)))
    else:
        failures.append((name,"unexpected success"))
assert not failures,failures
# Same existing recovery owner reopens only the installed enabled listener
# after the verified release/manifest checks, never attempts a rollback.
starts=[]; enablement=["enabled"]; fail_start=[False]
def manager(argv,**kw):
    if argv[1]=="start":
        starts.append(argv[2])
        if fail_start[0]: raise RuntimeError("fixture listener start failure")
        return m.subprocess.CompletedProcess(argv,0)
    assert argv[1]=="show" and argv[2]==names[0]
    props={"FragmentPath":str(unit_dir/names[0]),"DropInPaths":"","NeedDaemonReload":"no",
           "UnitFileState":enablement[0],"SubState":"listening"}
    return m.subprocess.CompletedProcess(argv,0,stdout=props[argv[3].split("=",1)[1]])
m.subprocess.run=manager
m.reopen_recovered_desk_socket(True)
assert starts==[names[0]]
enablement[0]="disabled";m.reopen_recovered_desk_socket(True)
assert starts==[names[0]]
enablement[0]="enabled";fail_start[0]=True;m.reopen_recovered_desk_socket(True)
assert starts==[names[0],names[0]]
`, DEPLOYER, root], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "accept refused before effect", "resume refused before effect", "refresh refused before effect",
    ]);
    expect(result.stderr).toContain("Desk socket unavailable after verified recovery");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("derives registered Desk helper capabilities from manifest-verified archive headers", () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-socket-archive-"));
  try {
    const result = spawnSync("python3", ["-I", "-B", "-c", String.raw`
import hashlib, importlib.util, io, json, pathlib, sys, tarfile
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec);sys.modules[spec.name]=m;spec.loader.exec_module(m)
root=pathlib.Path(sys.argv[2]);scripts=pathlib.Path(sys.argv[1]).parent
stage=m.staging_module(scripts/"release-stage.py")
rollout="scripts/rollout-agent-bridge.sh"; deployer="scripts/agent-bridge-deploy.py"
marker=b"# AGENT_BRIDGE_DESK_SOCKET_CONTAINMENT_API=1\n"
files={"package-lock.json":b"lock\n",rollout:(scripts/pathlib.Path(rollout).name).read_bytes(),
       deployer:(scripts/pathlib.Path(deployer).name).read_bytes(),
       **{ "systemd/"+name:(scripts.parent/"systemd"/name).read_bytes()
           for name in ("agent-bridge-desk-acp.socket","agent-bridge-desk-acp@.service")}}
assert files[rollout].startswith(m.MANAGED_TRANSACTION_HEADER+marker)
assert files[deployer].startswith(b"#!/usr/bin/env python3\n"+marker)
def verified(case, payload, manifest_payload=None):
    # Forged caller fields cannot stand in for the verified stream.
    bindings=payload if manifest_payload is None else manifest_payload
    manifest=dict(schema_version=1,commit="a"*40,tree="b"*40,
                  _standalone_desk_socket_api1=True, _standalone_desk_http_api1=True, _standalone_desk_native_api1=True, _standalone_desk_sessions_api1=True,
                  package_lock_sha256=hashlib.sha256(payload["package-lock.json"]).hexdigest(),
                  files=[dict(path=name,size=len(data),sha256=hashlib.sha256(data).hexdigest()) for name,data in bindings.items()])
    archive=root/(case+".tar.gz")
    with tarfile.open(archive,"w:gz") as tar:
        for name,data in [("manifest.json",json.dumps(manifest).encode()),*payload.items()]:
            info=tarfile.TarInfo(name);info.size=len(data);tar.addfile(info,io.BytesIO(data))
    result,_=m.verify_archive_stream(archive,stage)
    return result
genuine=verified("genuine",files)
assert genuine["_standalone_desk_socket_api1"] is True and genuine["_managed_transaction_api5"] is True
http_marker=b"# AGENT_BRIDGE_DESK_HTTP_CONTAINMENT_API=1\n"
assert genuine["_standalone_desk_http_api1"] is True
native_marker=b"# AGENT_BRIDGE_DESK_NATIVE_CONTAINMENT_API=1\n"
assert genuine["_standalone_desk_native_api1"] is True
session_marker=b"# AGENT_BRIDGE_DESK_SESSIONS_API=1\n"
assert genuine["_standalone_desk_sessions_api1"] is True
for name in (rollout,deployer):
    previous=verified(pathlib.Path(name).stem+"-no-sessions",{**files,name:files[name].replace(session_marker,b"",1)})
    assert previous["_standalone_desk_http_api1"] is True and previous["_standalone_desk_sessions_api1"] is False
for name in (rollout,deployer):
    http_only=verified(pathlib.Path(name).stem+"-no-native",{**files,name:files[name].replace(native_marker,b"",1)})
    assert http_only["_standalone_desk_http_api1"] is True and http_only["_standalone_desk_native_api1"] is False

for name in (rollout,deployer):
    socket_only=verified(pathlib.Path(name).stem+"-no-http",{**files,name:files[name].replace(http_marker,b"",1)})
    assert socket_only["_standalone_desk_socket_api1"] is True and socket_only["_standalone_desk_http_api1"] is False
for name in (rollout,deployer):
    for variant,data in [("missing",files[name].replace(marker,b"",1)),
                         ("malformed",files[name].replace(marker,b"# AGENT_BRIDGE_DESK_SOCKET_CONTAINMENT_API=0\n",1)),
                         ("misplaced",files[name].replace(marker,b"",1)+b"\n"+marker)]:
        payload={**files,name:data}
        result=verified(pathlib.Path(name).stem+"-"+variant,payload)
        assert result["_standalone_desk_socket_api1"] is False, (name,variant)
        assert result["_managed_transaction_api5"] is True
older={name:data.replace(marker,b"",1) for name,data in files.items() if not name.startswith("systemd/")}
assert verified("older",older)["_standalone_desk_socket_api1"] is False
tampered={**files,rollout:files[rollout]+b"\n# changed"}
try: verified("tampered",tampered,files)
except RuntimeError as error: assert "hash or size mismatch" in str(error),error
else: raise AssertionError("unverified helper marker accepted")
print("manifest-bound helper capability verified")
`, DEPLOYER, root], { encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("manifest-bound helper capability verified");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
