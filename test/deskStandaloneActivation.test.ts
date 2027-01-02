import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const deployer = join(process.cwd(), "scripts/agent-bridge-deploy.py");
function python(body: string) {
  const root = mkdtempSync(join(tmpdir(), "desk-registration-"));
  try {
    const result = spawnSync("python3", ["-I", "-B", "-c", String.raw`
import hashlib, importlib.util, os, pathlib, sys
from types import SimpleNamespace
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1])
m=importlib.util.module_from_spec(spec);sys.modules[spec.name]=m;spec.loader.exec_module(m)
root=pathlib.Path(sys.argv[2])
def refused(action):
    try: action()
    except (RuntimeError,OSError): return
    raise AssertionError("unexpected authority acceptance")
` + body, deployer, root], { encoding: "utf8", timeout: 20_000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

it("publishes exact disabled registration files idempotently and safely resumes a partial publication", () => {
  python(String.raw`
one=root/"first";two=root/"second";uid=os.getuid()
m.publish_desk_file(one,b"exact-unit",0o644,uid)
before=one.stat().st_ino
m.publish_desk_file(one,b"exact-unit",0o644,uid)
assert one.stat().st_ino==before
original=m.fsync_directory
m.fsync_directory=lambda path: (_ for _ in ()).throw(OSError("simulated interrupted durability"))
refused(lambda:m.publish_desk_file(two,b"exact-config",0o600,uid))
assert two.read_bytes()==b"exact-config" and two.stat().st_mode&0o777==0o600
m.fsync_directory=original
m.publish_desk_file(two,b"exact-config",0o600,uid)
refused(lambda:m.publish_desk_file(two,b"changed",0o600,uid))
assert two.read_bytes()==b"exact-config"
one.chmod(0o666)
refused(lambda:m.publish_desk_file(one,b"exact-unit",0o644,uid))
assert one.stat().st_mode&0o777==0o666
alias=root/"alias";alias.symlink_to(two)
refused(lambda:m.publish_desk_file(alias,b"exact-config",0o600,uid))
assert alias.is_symlink()
`);
});

it("renders and revalidates only canonical owner-selected base paths, including exact partial retry", () => {
  python(String.raw`
account=SimpleNamespace(pw_uid=1001,pw_dir=str(root))
m.pwd.getpwnam=lambda user:account
node=root/"node";node.touch()
profile={"values":{"runtime_user":"fixture","node_bin":str(node)}}
config=root/"desk-defaults"
m.DESK_HTTP_ENV=config
original=m.read_trusted_bytes
m.read_trusted_bytes=lambda path,uid,limit,**kwargs:original(path,os.getuid(),limit,**kwargs)
for base in ("/desk","/","/team-1/desk_2"):
    data=m.render_desk_http_configuration(profile,"fixture",base)
    assert b"BRIDGE_DESK_BASE_PATH="+base.encode()+b"\n" in data
    config.write_bytes(data);config.chmod(0o600)
    m.validate_desk_http_configuration(profile)
    m.require_exact_desk_file(config,data,0o600,os.getuid())
    alternate=m.render_desk_http_configuration(profile,"fixture","/alternate")
    refused(lambda:m.require_exact_desk_file(config,alternate,0o600,os.getuid()))
    assert config.read_bytes()==data
for base in ("", "desk", "/desk/", "//desk", "/a//b", "/..", "/a/../b", "/a.b", "/a%2fb", "/a?x", "/a#x", "/a\nB=1", "/café", "/"+"a"*16384):
    refused(lambda:m.render_desk_http_configuration(profile,"fixture",base))
    config.write_bytes(data.replace(b"BRIDGE_DESK_BASE_PATH=/team-1/desk_2",b"BRIDGE_DESK_BASE_PATH="+base.encode()))
    refused(lambda:m.validate_desk_http_configuration(profile))
`);
});

it("refuses socket-only owner rollback and missing HTTP artifacts once HTTP is registered", () => {
  python(String.raw`
source=root/"release";installed=root/"units";installed.mkdir()
(source/"scripts").mkdir(parents=True);(source/"systemd").mkdir()
records=[]
def record(name,data):
    path=source/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(data);path.chmod(0o444)
    records.append(dict(path=name,size=len(data),sha256=hashlib.sha256(data).hexdigest()))
for name in ("rollout-agent-bridge.sh","agent-bridge-deploy.py"):
    record("scripts/"+name,pathlib.Path(sys.argv[1]).with_name(name).read_bytes())
for name in (*m.DESK_SOCKET_UNITS,m.DESK_HTTP_UNIT):
    data=b"User=BRIDGE_USER\n";record("systemd/"+name,data);(installed/name).write_bytes(data.replace(b"BRIDGE_USER",b"fixture"))
for name in ("dist/desk/localAuthCli.js","dist/desk/localHost.js","desk/dist/index.html","desk/dist/THIRD-PARTY-NOTICES.txt"):
    record(name,b"fixture")
active=dict(schema_version=1,commit="a"*40,files=records)
candidate=dict(schema_version=1,commit="b"*40,files=records,_standalone_desk_socket_api1=True,_standalone_desk_http_api1=True)
check=lambda target: m.require_compatible_desk_socket_templates(source,active,installed,"fixture",target,os.getuid(),http=True)
check(candidate)
for bad in (dict(candidate,_standalone_desk_http_api1=False),
            dict(candidate,_standalone_desk_http_api1="true"),
            dict(candidate,files=[r for r in records if r["path"]!="systemd/"+m.DESK_HTTP_UNIT]),
            dict(candidate,files=[r for r in records if r["path"]!="dist/desk/localAuthCli.js"])):
    refused(lambda:check(bad))
m.require_compatible_desk_socket_templates(source,active,installed,"fixture",dict(candidate,_standalone_desk_http_api1=False),os.getuid())
(installed/m.DESK_HTTP_UNIT).write_bytes(b"changed")
refused(lambda:check(candidate))
`);
});

it("refuses stale loaded partial registration and never adopts an existing ACP instance", () => {
  python(String.raw`
paths={root/"one":(b"one",0o644),root/"two":(b"two",0o600)}
(root/"one").write_bytes(b"one")
inventory=[""]
m.subprocess.run=lambda args,**kwargs: SimpleNamespace(stdout=inventory[0],returncode=0)
m.require_desk_registration_inventory(paths)
inventory[0]="agent-bridge-desk.service loaded inactive dead fixture"
refused(lambda:m.require_desk_registration_inventory(paths))
(root/"two").write_bytes(b"two")
m.require_desk_registration_inventory(paths)
inventory[0]="agent-bridge-desk-acp@0-1-1000.service loaded active running fixture"
refused(lambda:m.require_desk_registration_inventory(paths))
`);
});

it("starts exact listener then HTTP, enables weak HTTP link before socket, and never stops accepted instance on failure", () => {
  python(String.raw`
account=SimpleNamespace(pw_uid=1001)
m.pwd.getpwnam=lambda user:account
profile={"values":{"runtime_user":"fixture"}}
events=[]; prior_enabled=[False]; failure=[False]; enabled=set()
def systemctl(args,**kwargs):
    command=args[1:];events.append(tuple(command))
    verb=command[0];name=command[-1]
    if verb=="show":
        target=command[1]
        return SimpleNamespace(stdout="enabled" if prior_enabled[0] or target in enabled else "disabled",returncode=0)
    if verb=="start" and name==m.DESK_HTTP_UNIT and failure[0]: raise RuntimeError("fixture start failed")
    if verb=="enable":enabled.add(name)
    return SimpleNamespace(returncode=0)
m.subprocess.run=systemctl
m.require_desk_socket_owner=lambda path,uid,duid,mode: events.append(("owner",str(path),uid,duid,mode))
m.run_desk_owner_cli=lambda profile,release,cmd:b"[]"
m.require_desk_process_root=lambda unit,release,account:events.append(("runtime",unit))
m.require_desk_http_ready=lambda base:events.append(("http-ready",base))
m.start_registered_desk(profile,root,"/team/desk")
assert events.index(("start",m.DESK_SOCKET_UNITS[0]))<events.index(("start",m.DESK_HTTP_UNIT))
assert events.index(("http-ready","/team/desk"))<events.index(("enable",m.DESK_HTTP_UNIT))<events.index(("enable",m.DESK_SOCKET_UNITS[0]))
assert not any(event[0]=="stop" for event in events)
failure[0]=True;events.clear();enabled.clear()
refused(lambda:m.start_registered_desk(profile,root,"/team/desk"))
assert [event for event in events if event[0]=="stop"]==[("stop",m.DESK_SOCKET_UNITS[0]),("stop",m.DESK_HTTP_UNIT)]
assert ("disable",m.DESK_SOCKET_UNITS[0]) in events
prior_enabled[0]=True;events.clear()
refused(lambda:m.start_registered_desk(profile,root,"/team/desk"))
assert not any(event[0] in ("stop","disable") for event in events)
`);
});

it("refuses an uninstalled root action and authority overrides before service effects", () => {
  for (const args of [["--enable-standalone-desk"], ["--enable-standalone-desk", "--release", "/not-used"], ["--enable-standalone-desk","--lock-fd","0"], ["--enable-standalone-desk","--commit",""]]) {
    const result = spawnSync("python3", ["-I", "-B", deployer, ...args], { encoding: "utf8", timeout: 5_000 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/installed root deployment owner|accepts no release or authority overrides/);
  }
  for (const args of [["--desk-base-path","/"], ["--enable-standalone-desk","--desk-base-path","/bad/"], ["--enable-standalone-desk","--desk-base-path","/ok","--release","/not-used"]]) {
    const result = spawnSync("python3", ["-I", "-B", deployer, ...args], { encoding: "utf8", timeout: 5_000 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/requires --enable-standalone-desk|invalid Desk base path|accepts no release or authority overrides/);
  }
});

it("uses both exact existing lock descriptors before refusing a pending handoff", () => {
  python(String.raw`
import fcntl
from contextlib import contextmanager
uid=os.getuid()
m.DEPLOY_LOCK=root/"deploy.lock";m.ROLLOUT_LOCK=root/"rollout.lock";m.ROLLOUT_CONFIG=root/"rollout.conf"
events=[];lock=m._deployment_lock_descriptor;check=m.require_rollout_lock_identity
m.os.geteuid=lambda:0;m.__file__="/usr/local/sbin/agent-bridge-deploy"
m.validate_root_directory=lambda path:None;m.validate_private_helper=lambda path:None
@contextmanager
def acquire(path,production,**kwargs):
    events.append(path.name)
    with lock(path,False,**kwargs) as fd: yield fd
m._deployment_lock_descriptor=acquire
m.require_rollout_lock_identity=lambda parent,locked,ignored:check(parent,locked,uid)
m.require_standalone_desk_profile=lambda:events.append("profile") or {}
def pending(production):
    events.append("pending");m.fail("pending fixture")
m.require_quiescent_handoffs=pending
m.publish_desk_file=lambda *args: (_ for _ in ()).throw(AssertionError("published before pending refusal"))
refused(m.enable_standalone_desk)
assert events==["deploy.lock","rollout.lock","profile","pending"]
for path in (m.DEPLOY_LOCK,m.ROLLOUT_LOCK):
    with open(path,"r+") as handle: fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)
`);
});

it("executes the exact HTTP unit shell with the configured Node and no shared secret environment", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-http-unit-"));
  try {
    const template = readFileSync(join(process.cwd(), "systemd/agent-bridge-desk.service"), "utf8");
    expect(template.match(/^EnvironmentFile=.*$/gm)).toEqual(["EnvironmentFile=/etc/default/agent-bridge-desk"]);
    const shell = /^ExecStart=\/usr\/bin\/bash -c '(.+)'$/m.exec(template)![1].replaceAll("$$", "$");
    const bin = join(root, "node-bin");
    mkdirSync(bin);
    const node = join(bin, "node");
    writeFileSync(node, '#!/usr/bin/bash\nprintf "%s\\n" "$PATH" "$@" "\${FIXTURE_SECRET-unset}"\n', { mode: 0o700 });
    const result = spawnSync("bash", ["-c", shell], { cwd:root, env:{
      PATH:"/usr/bin:/bin", NODE_BIN:node, BRIDGE_ROOT_DIR:root, BRIDGE_DESK_ENABLED:"1",
      BRIDGE_DESK_INSTALLATION_ID:"fixture", BRIDGE_DESK_BASE_PATH:"/desk", BRIDGE_DESK_PORT:"8765",
      BRIDGE_DESK_SOCKET:"/run/agent-bridge-desk-owner/owner.sock", FIXTURE_SECRET:"not-for-http",
    }, encoding:"utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([bin + ":/usr/local/bin:/usr/bin:/bin", "./dist/desk/localAuthCli.js", "serve", "unset"]);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("proves a running service's exact UID, cgroup, cwd inode and stable MainPID", () => {
  python(String.raw`
release=root/"release";release.mkdir()
proc=root/"proc"/"123";proc.mkdir(parents=True)
(proc/"cwd").symlink_to(release,target_is_directory=True)
(proc/"status").write_text("Uid:\t1001\t1001\t1001\t1001\nGid:\t1002\t1002\t1002\t1002\n")
(proc/"cgroup").write_text("0::/system.slice/"+m.DESK_HTTP_UNIT+"\n")
original_path=m.Path
m.Path=lambda value:root/"proc" if str(value)=="/proc" else original_path(value)
m.subprocess.run=lambda args,**kwargs:SimpleNamespace(stdout="123\n",returncode=0)
account=SimpleNamespace(pw_uid=1001,pw_gid=1002)
check=lambda:m.require_desk_process_root(m.DESK_HTTP_UNIT,release,account)
check()
(proc/"cgroup").write_text("0::/other.slice/other.service\n")
refused(check)
(proc/"cgroup").write_text("0::/system.slice/"+m.DESK_HTTP_UNIT+"\n")
(proc/"cwd").unlink();(proc/"cwd").symlink_to(root,target_is_directory=True)
refused(check)
(proc/"cwd").unlink();(proc/"cwd").symlink_to(release,target_is_directory=True)
(proc/"status").write_text("Uid:\t1001\t1001\t0\t1001\nGid:\t1002\t1002\t1002\t1002\n")
refused(check)
(proc/"status").write_text("Uid:\t1001\t1001\t1001\t1001\nGid:\t1002\t1002\t1002\t1002\n")
pids=iter(("123","456"))
m.subprocess.run=lambda args,**kwargs:SimpleNamespace(stdout=next(pids),returncode=0)
refused(check)
`);
});

it("only accepts unauthenticated denial from the fixed loopback HTTP readiness route", () => {
  python(String.raw`
status=[401];calls=[]
class Connection:
    def __init__(self,host,port,timeout): calls.append((host,port,timeout))
    def request(self,verb,path): calls.append((verb,path))
    def getresponse(self): return SimpleNamespace(status=status[0])
    def close(self): calls.append("closed")
m.http.client.HTTPConnection=Connection
for base,prefix in (("/desk","/desk"),("/",""),("/team/desk","/team/desk")):
    calls.clear()
    m.require_desk_http_ready(base)
    assert calls==[("127.0.0.1",8765,2),("GET",prefix+"/api/auth/session"),"closed"]
status[0]=200
refused(lambda:m.require_desk_http_ready("/desk"))
assert calls[-1]=="closed"
`);
});
