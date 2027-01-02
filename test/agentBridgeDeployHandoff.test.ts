import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function probe(program: string) {
  const root = mkdtempSync(join(tmpdir(), "deploy-handoff-"));
  roots.push(root);
  const script = [
    "import importlib.util, hashlib, json, os, pathlib, types, sys",
    "spec = importlib.util.spec_from_file_location('bridge_deploy', " + JSON.stringify(resolve("scripts/agent-bridge-deploy.py")) + ")",
    "module = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(module)",
    "root = pathlib.Path(sys.argv[1])",
    "archive = root / 'source.tar.gz'",
    "archive.write_bytes(b'verified source artifact')",
    "sha256 = hashlib.sha256(archive.read_bytes()).hexdigest()",
    "commit = 'a' * 40",
    "os.environ['AGENT_BRIDGE_DEPLOY_TEST'] = '1'",
    "os.environ['AGENT_BRIDGE_DEPLOY_TEST_LOCK_FILE'] = str(root / 'deploy.lock')",
    "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_ROOT'] = str(root / 'handoffs')",
    "os.environ['AGENT_BRIDGE_DEPLOY_TEST_RETIRED_HANDOFF_ROOT'] = str(root / 'retired')",
    "module.os.geteuid = lambda: 1000",
    "def fake_validate(path, *args):",
    "    module.VERIFIED_MANIFESTS[sha256] = {'commit': commit, '_staging_footprint': (4096, 2, path.stat().st_size)}",
    "    return (commit, sha256, None)",
    "module.validate_archive = fake_validate",
    "calls = []",
    "def fake_run(argv, **kwargs):",
    "    calls.append(argv)",
    "    return types.SimpleNamespace(returncode=0)",
    "module.subprocess.run = fake_run",
    program,
  ].join("\n");
  return spawnSync("python3", ["-c", script, root], { encoding: "utf8" });
}

describe("durable independent OSS deployer handoff (#1347)", () => {
  it("permits protected transfer only for absent or verified quiet handoffs without modifying the spool", () => {
    const result=probe([
      "spool=root/'handoffs'",
      "module.require_quiescent_handoffs(False); assert not spool.exists()",
      "module.secure_handoff_directory(spool,False)",
      "directory=spool/module.handoff_identity(commit,sha256); directory.mkdir(mode=0o700)",
      "unit=module.handoff_unit(commit,sha256); path=directory/'result.json'",
      "def refuse():",
      "    try: module.require_quiescent_handoffs(False)",
      "    except RuntimeError: pass",
      "    else: raise AssertionError('unresolved handoff admitted')",
      "refuse()",
      "for status in ('accepted','activating','deferred','recovering','failed'):",
      "    module.update_handoff_result(directory,status,commit,sha256)",
      "    before=path.read_bytes(); refuse(); assert path.read_bytes()==before and not calls",
      "module.update_handoff_result(directory,'verified',commit,sha256)",
      "before=path.read_bytes(); os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE']=unit",
      "refuse(); assert path.read_bytes()==before and not calls",
      "os.environ.pop('AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE')",
      "mkdir=pathlib.Path.mkdir",
      "def forbidden_mkdir(*args,**kwargs): raise AssertionError('readback attempted directory creation')",
      "pathlib.Path.mkdir=forbidden_mkdir",
      "try: module.require_quiescent_handoffs(False)",
      "finally: pathlib.Path.mkdir=mkdir",
      "assert path.read_bytes()==before and not calls",
      "bad=json.loads(before); bad['targetCommit']='b'*40; path.write_text(json.dumps(bad)); refuse()",
      "path.write_bytes(b'{malformed'); refuse(); path.write_bytes(before)",
      'path.write_bytes(before.replace(b\'"status": "verified"\',b\'"status": "failed", "status": "verified"\')); refuse(); path.write_bytes(before)',
      "unknown=spool/'unexpected'; unknown.write_text('not an owner'); refuse(); unknown.unlink()",
      "unknown.symlink_to(directory); refuse(); unknown.unlink()",
      "module.require_quiescent_handoffs(False); assert path.read_bytes()==before and not calls",
      "print('protected handoff quiescence verified')",
    ].join("\n"));
    expect(result.status,result.stderr).toBe(0);
    expect(result.stdout).toContain("protected handoff quiescence verified");
  });

  it("requires exact manager and canonical cgroup quiescence before permitting a handoff successor", () => {
    const result = probe([
      "unit = module.handoff_unit(commit, sha256)",
      "parent = root / 'system.slice'; parent.mkdir()",
      "module.DEPLOY_CGROUP_PARENT = parent",
      "module.os.geteuid = lambda: os.stat(parent).st_uid",
      "group = parent / unit",
      "def readback(load='not-found',active='inactive',sub='dead',main='0',control='0',path='',code=0):",
      "    body = f'LoadState={load}\\nActiveState={active}\\nSubState={sub}\\nMainPID={main}\\nControlPID={control}\\nControlGroup={path}\\n'",
      "    module.subprocess.run = lambda *args, **kwargs: types.SimpleNamespace(returncode=code, stdout=body)",
      "readback(); assert not module.handoff_unit_is_active(unit, True)",
      "group.mkdir(); events=group/'cgroup.events'; events.write_text('populated 1\\n')",
      "assert module.handoff_unit_is_active(unit, True)",
      "events.write_text('populated 0\\n'); assert not module.handoff_unit_is_active(unit, True)",
      "readback('loaded','deactivating','stop-sigterm',path='/system.slice/'+unit); assert module.handoff_unit_is_active(unit, True)",
      "readback('loaded','failed','failed',main='1',path='/system.slice/'+unit); assert module.handoff_unit_is_active(unit, True)",
      "readback(path='/system.slice/other.service'); assert module.handoff_unit_is_active(unit, True)",
      "readback(code=1); assert module.handoff_unit_is_active(unit, True)",
      "readback(); events.write_text('populated 0\\npopulated 1\\n'); assert module.handoff_unit_is_active(unit, True)",
      "events.unlink(); assert module.handoff_unit_is_active(unit, True)",
      "group.rmdir(); parent.rmdir(); assert module.handoff_unit_is_active(unit, True)",
      "assert module.handoff_unit_is_active('other.service', True)",
      "print('quiescence')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("quiescence");
  });

  it("does not invent a pending receipt or clean a healthy-looking prior worker's archive while quiescence is unverified", () => {
    const result = probe([
      "unit=module.handoff_unit(commit,sha256)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE']=unit",
      "try:",
      "    module.accept_handoff(archive,None,None)",
      "    raise AssertionError('accepted without a durable receipt')",
      "except RuntimeError as error: assert 'quiescence' in str(error)",
      "assert not (root/'handoffs'/(commit+'-'+sha256)/'result.json').exists() and len(calls)==0",
      "os.environ.pop('AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE')",
      "module.accept_handoff(archive,None,None)",
      "directory=root/'handoffs'/(commit+'-'+sha256)",
      "copied=directory/'release.tar.gz'",
      "module.update_handoff_result(directory,'activating',commit,sha256)",
      "# Enter the real production branch, replacing only privileged host I/O with this fixture.",
      "module.os.geteuid=lambda:0",
      "module.reject_root_test_overrides=lambda:None",
      "module.HANDOFF_ROOT=root/'handoffs'",
      "module.RETIRED_HANDOFF_ROOT=root/'retired'",
      "module.validate_private_file=lambda *args:None",
      "module.validate_private_helper=lambda *args:None",
      "module.configured_value=lambda *args: str(root) if args[1]=='release_root' else 'fixture'",
      "module.admit_staging=lambda *args:None",
      "secure_dir=module.secure_handoff_directory; module.secure_handoff_directory=lambda path,production,create=True:secure_dir(path,False,create)",
      "secure_file=module.secure_file; module.secure_file=lambda path,production:secure_file(path,False)",
      "secure_archive=module.secure_handoff_archive; module.secure_handoff_archive=lambda path,sha,production:secure_archive(path,sha,False)",
      "lock=module.exclusive_deployment_lock; module.handoff_deployment_lock=lambda production:lock(False)",
      "busy=[True]; health_calls=[]; current_checks=[]",
      "module.require_existing_upgrade_current=lambda production: current_checks.append(production)",
      "module.handoff_unit_is_active=lambda actual,production: busy[0] if actual==unit and production else (_ for _ in ()).throw(AssertionError('unexpected unit'))",
      "module.verify_handoff_readback=lambda *args: health_calls.append(args) or True",
      "old_run=module.subprocess.run",
      "module.subprocess.run=lambda argv,*args,**kw: types.SimpleNamespace(returncode=0,stdout='') if argv[:2]==['/usr/bin/systemctl','list-units'] else old_run(argv,*args,**kw)",
      "assert 'pending' in module.accept_handoff(archive,None,None)",
      "assert 'pending' in module.resume_pending_handoff()",
      "assert copied.exists() and len(calls)==1 and not health_calls and not current_checks",
      "assert json.loads((directory/'result.json').read_text())['status']=='activating'",
      "busy[0]=False",
      "assert module.resume_pending_handoff().startswith('verified ')",
      "assert not copied.exists() and len(calls)==1 and health_calls==[(commit,)] and current_checks==[True]",
      "print('existing pending preserved')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("existing pending preserved");
  });

  it("refuses a different target while a known verified worker is not quiescent", () => {
    const result = probe([
      "module.accept_handoff(archive,None,None)",
      "prior=root/'handoffs'/(commit+'-'+sha256)",
      "module.update_handoff_result(prior,'verified',commit,sha256)",
      "old_unit=module.handoff_unit(commit,sha256)",
      "other=root/'other.tar.gz'; other.write_bytes(b'other artifact')",
      "other_sha=hashlib.sha256(other.read_bytes()).hexdigest(); other_commit='b'*40",
      "def validate_other(*args):",
      "    module.VERIFIED_MANIFESTS[other_sha]={'commit':other_commit,'_staging_footprint':(4096,2,other.stat().st_size)}",
      "    return other_commit,other_sha,None",
      "module.validate_archive=validate_other",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE']=old_unit",
      "try:",
      "    module.accept_handoff(other,None,None)",
      "    raise AssertionError('launched with old verified worker not quiescent')",
      "except RuntimeError as error: assert 'quiescence' in str(error)",
      "next_dir=root/'handoffs'/(other_commit+'-'+other_sha)",
      "assert not next_dir.exists() and len(calls)==1",
      "os.environ.pop('AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE')",
      "module.accept_handoff(other,None,None); assert len(calls)==2",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE']=old_unit",
      "try:",
      "    module.resume_pending_handoff()",
      "    raise AssertionError('resumed with old verified worker not quiescent')",
      "except RuntimeError as error: assert 'quiescence' in str(error)",
      "assert len(calls)==2",
      "os.environ.pop('AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE')",
      "assert 'pending' in module.resume_pending_handoff() and len(calls)==3",
      "print('prior verified worker excluded')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("prior verified worker excluded");
  });

  it("copies exact archive before returning and starts an independent non-waiting worker", () => {
    const result = probe([
      "receipt = module.accept_handoff(archive, None, None)",
      "assert receipt.startswith('accepted ' + commit + ' ' + sha256 + ' unit=')",
      "archive.unlink()",
      "copied = root / 'handoffs' / (commit + '-' + sha256) / 'release.tar.gz'",
      "assert copied.read_bytes() == b'verified source artifact'",
      "assert len(calls) == 1",
      "assert '--wait' not in calls[0]",
      "assert '--internal-worker' in calls[0]",
      "assert '--handoff-id=' + commit + '-' + sha256 in calls[0]",
      "progress = json.loads((copied.parent / 'result.json').read_text())",
      "assert progress['status'] == 'accepted' and progress['archiveSha256'] == sha256",
      "assert progress['approvalReference'] == 'control-plane-pinned-release'",
      "print(receipt)",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("accepted ");
  });

  it("resumes the same exact immutable pending request without selecting a newer release", () => {
    const result = probe([
      "assert module.resume_pending_handoff() == 'none'",
      "module.accept_handoff(archive, None, None)",
      "archive.unlink()",
      "module.validate_archive = lambda *args: (_ for _ in ()).throw(RuntimeError('original approval expired'))",
      "result = module.resume_pending_handoff()",
      "assert result.startswith('accepted ' + commit + ' ' + sha256)",
      "assert len(calls) == 2",
      "print('same-identity')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("same-identity");
  });

  it("refuses a different release while another accepted request is unresolved", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "other = root / 'other.tar.gz'",
      "other.write_bytes(b'second release')",
      "other_sha = hashlib.sha256(other.read_bytes()).hexdigest()",
      "module.validate_archive = lambda *args: ('b' * 40, other_sha, None)",
      "try:",
      "    module.accept_handoff(other, None, None)",
      "    raise AssertionError('second pending request was accepted')",
      "except RuntimeError as e:",
      "    assert 'unresolved' in str(e)",
      "assert not (root / 'handoffs' / ('b' * 40 + '-' + other_sha)).exists() or not (root / 'handoffs' / ('b' * 40 + '-' + other_sha) / 'release.tar.gz').exists()",
      "print('refused')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("refused");
  });

  it("defers only proven rollout refusals, including older installed helpers, and resumes the same request", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "identity = commit + '-' + sha256",
      "directory = root / 'handoffs' / identity",
      "durable = directory / 'release.tar.gz'",
      "legacy = ['rollout-agent-bridge: rollout_admission_deferred_capacity_claim legacy_retryable_provider_sessions_active', 'rollout failed status=1 start_attempted=0 services_started=0; containing services', 'rollout sentinel removed: /fixture/sentinel']",
      "for status, lines, reason in [(1, legacy, 'rollout_admission_deferred_capacity_claim'), (75, ['rollout-agent-bridge: rollout_admission_deferred_capacity_claim provider_sessions_active'], 'rollout_admission_deferred_capacity_claim'), (1, ['rollout-agent-bridge: provider_sessions_active'] + legacy[1:], 'provider_sessions_active'), (1, ['rollout-agent-bridge: insufficient disk for rollout and rollback; no safe, useful offline compaction available'] + legacy[1:], 'disk_headroom_insufficient')]:",
      "    module.run_deployment = lambda *args: module.raise_rollout_failure(status, lines)",
      "    try:",
      "        module.finish_handoff_worker(identity, durable, None, None)",
      "        raise AssertionError('refusal returned success')",
      "    except module.DeploymentDeferred:",
      "        pass",
      "    receipt = json.loads((directory / 'result.json').read_text())",
      "    assert receipt['status'] == 'deferred' and receipt['detail'] == reason",
      "    assert receipt['targetCommit'] == commit and receipt['archiveSha256'] == sha256",
      "    assert module.resume_pending_handoff().startswith('accepted ' + commit + ' ' + sha256)",
      "for status, lines in [(1, legacy[:2] + ['automatic sentinel cleanup also failed; manual review required']), (1, legacy[:2] + ['refused rollout evidence could not be marked terminal: fixture', legacy[-1]]), (1, ['rollout-agent-bridge: insufficient disk for rollout and rollback after verified offline compaction'] + legacy[1:]), (75, ['provider sessions active']), (75, ['rollout-agent-bridge: protected_idle_upgrade_admission_unknown']), (1, ['rollout-agent-bridge: rollout_admission_deferred_capacity_claim provider_sessions_active'])]:",
      "    module.update_handoff_result(directory, 'accepted', commit, sha256)",
      "    module.run_deployment = lambda *args: module.raise_rollout_failure(status, lines)",
      "    try:",
      "        module.finish_handoff_worker(identity, durable, None, None)",
      "        raise AssertionError('hard failure returned success')",
      "    except RuntimeError as error:",
      "        assert not isinstance(error, module.DeploymentDeferred)",
      "    assert json.loads((directory / 'result.json').read_text())['status'] == 'failed'",
      "    try:",
      "        module.resume_pending_handoff()",
      "        raise AssertionError('hard failure resumed')",
      "    except RuntimeError:",
      "        pass",
      "print('checked')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
  });

  it("rejects changed durable bytes", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "path = root / 'handoffs' / (commit + '-' + sha256) / 'release.tar.gz'",
      "path.write_bytes(b'tampered')",
      "try:",
      "    module.accept_handoff(archive, None, None)",
      "    raise AssertionError('tampered archive was accepted')",
      "except RuntimeError as e:",
      "    assert 'checksum mismatch' in str(e)",
      "print('rejected')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("rejected");
  });

  it("writes verified only after completion and preserves a deferred receipt on failure", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "identity = commit + '-' + sha256",
      "directory = root / 'handoffs' / identity",
      "durable = directory / 'release.tar.gz'",
      "module.run_deployment = lambda *args: 'deployed'",
      "assert module.finish_handoff_worker(identity, durable, None, None) == 'deployed'",
      "assert json.loads((directory / 'result.json').read_text())['status'] == 'verified'",
      "assert not durable.exists()",
      "try:",
      "    module.finish_handoff_worker(identity, durable, None, None)",
      "    raise AssertionError('verified handoff was run again')",
      "except (RuntimeError, SystemExit):",
      "    pass",
      "assert json.loads((directory / 'result.json').read_text())['status'] == 'verified'",
      "# A fresh request for the same identity is a new accepted receipt with a new private archive.",
      "durable.write_bytes(b'verified source artifact')",
      "durable.chmod(0o600)",
      "module.update_handoff_result(directory, 'accepted', commit, sha256)",
      "def fail_worker(*args):",
      "    raise module.DeploymentDeferred('disk_headroom_insufficient')",
      "module.run_deployment = fail_worker",
      "try:",
      "    module.finish_handoff_worker(identity, durable, None, None)",
      "except RuntimeError:",
      "    pass",
      "assert json.loads((directory / 'result.json').read_text())['status'] == 'deferred'",
      "def hard_failure(*args):",
      "    raise RuntimeError('rollback_ambiguous')",
      "module.run_deployment = hard_failure",
      "try:",
      "    module.finish_handoff_worker(identity, durable, None, None)",
      "except RuntimeError:",
      "    pass",
      "assert json.loads((directory / 'result.json').read_text())['status'] == 'failed'",
      "try:",
      "    module.resume_pending_handoff()",
      "    raise AssertionError('hard failure was silently skipped')",
      "except RuntimeError:",
      "    pass",
      "print('checked')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("checked");
  });
});

describe("the release's own deployer runs the upgrade ", () => {
  // A real archive whose manifest names the deployer it carries.
  const release = (manifestSha = "hashlib.sha256(installer).hexdigest()") => [
    "import io, tarfile",
    "installer = b'#!/usr/bin/env python3\\n# deployer of the new release\\n'",
    "stage = b'#!/usr/bin/env python3\\n# staging helper of the new release\\n'",
    "with tarfile.open(archive, 'w:gz') as bundle:",
    "    member = tarfile.TarInfo('scripts/agent-bridge-deploy.py'); member.size = len(installer)",
    "    bundle.addfile(member, io.BytesIO(installer))",
    "sha256 = hashlib.sha256(archive.read_bytes()).hexdigest()",
    "def with_files(path, *args):",
    "    module.VERIFIED_MANIFESTS[sha256] = {'commit': commit, '_staging_footprint': (4096, 2, path.stat().st_size),",
    `        'files': [{'path': 'scripts/agent-bridge-deploy.py', 'sha256': ${manifestSha}}]}`,
    "    return (commit, sha256, None)",
    "module.validate_archive = with_files",
    "identity = commit + '-' + sha256",
    "directory = root / 'handoffs' / identity",
  ];

  it("starts the verified deployer from the accepted release", () => {
    const result = probe([
      ...release(),
      "module.accept_handoff(archive, None, None)",
      "staged = directory / 'agent-bridge-deploy.py'",
      "assert staged.read_bytes() == installer and staged.stat().st_mode & 0o777 == 0o700",
      "assert calls[0][calls[0].index('/usr/bin/python3') + 1] == str(staged)",
      "assert module.resume_pending_handoff() != 'none'",
      "assert calls[-1][calls[-1].index('/usr/bin/python3') + 1] == str(staged)",
      "print('checked')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("checked");
  });

  it("refuses a deployer that does not match the release manifest", () => {
    const result = probe([
      ...release("'0' * 64"),
      "try:",
      "    module.accept_handoff(archive, None, None)",
      "    raise AssertionError('unverified deployer accepted')",
      "except RuntimeError as error:",
      "    assert 'does not match its manifest' in str(error)",
      "assert not calls and not (directory / 'agent-bridge-deploy.py').exists()",
      "print('checked')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("checked");
  });

  it.each(["accepted", "deferred", "failed"])("updates the installed deployer and staging helper only after acceptance (%s)", (outcome) => {
    const result = probe([
      ...release(),
      "module.accept_handoff(archive, None, None)",
      "installed = root / 'installed'",
      "targets = [installed / destination.lstrip('/') for _, destination, _ in module.BOOTSTRAP_REFRESH_MAP]",
      "for target in targets:",
      "    target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(b'old'); target.chmod(0o700)",
      "source = root / 'releases' / commit / 'scripts'; source.mkdir(parents=True)",
      "(source / 'agent-bridge-deploy.py').write_bytes(installer)",
      "(source / 'release-stage.py').write_bytes(stage)",
      "config = root / 'rollout.conf'; config.write_text('environment=test\\nrelease_stage_sha256=old\\n')",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HELPER_ROOT'] = str(installed)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG'] = str(config)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT'] = str(root / 'releases')",
      `outcome = ${JSON.stringify(outcome)}`,
      "def deploy(*args):",
      "    if outcome == 'deferred': raise module.DeploymentDeferred('disk_headroom_insufficient')",
      "    if outcome == 'failed': raise RuntimeError('rolled back')",
      "    return 'deployed'",
      "module.run_deployment = deploy",
      "try: module.finish_handoff_worker(identity, directory / 'release.tar.gz', None, None)",
      "except RuntimeError: assert outcome != 'accepted'",
      "if outcome == 'accepted':",
      "    assert [target.read_bytes() for target in targets] == [installer, stage]",
      "    assert 'release_stage_sha256=' + hashlib.sha256(stage).hexdigest() in config.read_text()",
      "else:",
      "    assert [target.read_bytes() for target in targets] == [b'old', b'old']",
      "    assert 'release_stage_sha256=old' in config.read_text()",
      "print('checked')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("checked");
  });

  it.each([1, 2, 3])("finishes a publish whose worker was killed after file %i of 3", (killedAfter) => {
    const result = probe([
      ...release(),
      "module.accept_handoff(archive, None, None)",
      "module.update_handoff_result(directory, 'activating', commit, sha256)",
      "installed = root / 'installed'",
      "module.BOOTSTRAP_REFRESH_MAP = tuple((source, str(installed / target.lstrip('/')), pin) for source, target, pin in module.BOOTSTRAP_REFRESH_MAP)",
      "targets = [pathlib.Path(target) for _, target, _ in module.BOOTSTRAP_REFRESH_MAP]",
      "for target in targets:",
      "    target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(b'old'); target.chmod(0o700)",
      "source = root / 'releases' / commit / 'scripts'; source.mkdir(parents=True)",
      "(source / 'agent-bridge-deploy.py').write_bytes(installer)",
      "(source / 'release-stage.py').write_bytes(stage)",
      "config = root / 'rollout.conf'; config.write_text('environment=test\\nrelease_stage_sha256=' + hashlib.sha256(b'old').hexdigest() + '\\n')",
      "module.ROLLOUT_CONFIG = config",
      "publish = module.publish_staged_file",
      "count = [0]",
      "def killed(*args):",
      "    publish(*args); count[0] += 1",
      `    if count[0] == ${killedAfter}: os.kill(os.getpid(), 9)`,
      "child = os.fork()",
      "if child == 0:",
      "    module.publish_staged_file = killed",
      "    module.publish_release_installer(root / 'releases' / commit, config)",
      "    os._exit(0)",
      "assert os.WTERMSIG(os.waitpid(child, 0)[1]) == 9",
      "assert targets[0].read_bytes() == installer, 'the repairing deployer must be first'",
      "import contextlib",
      "class Owner:",
      "    profile = {'release_root': root / 'releases', 'bound': None}",
      "    receipt = {'phase': 'accepted', 'activeCommit': commit}",
      "    def read(self): return self.receipt",
      "owner = Owner()",
      "module.handoff_deployment_lock = lambda production: contextlib.nullcontext(owner)",
      "module.read_transaction_profile = lambda path: {**Owner.profile, 'bound': hashlib.sha256(path.read_bytes()).hexdigest()}",
      "def pinned(*args):",
      "    assert 'release_stage_sha256=' + hashlib.sha256(targets[1].read_bytes()).hexdigest() in config.read_text(), 'pin mismatch'",
      "    assert owner.profile['bound'] == hashlib.sha256(config.read_bytes()).hexdigest(), 'stale profile'",
      "    return True",
      "module.require_managed_handoff_target = pinned",
      "module.handoff_readback = pinned",
      "assert module.resume_pending_handoff().startswith('verified ' + commit)",
      "assert [target.read_bytes() for target in targets] == [installer, stage]",
      "for target in targets: target.write_bytes(b'kept')",
      "owner.receipt = {'phase': 'accepted', 'activeCommit': 'b' * 40}",
      "module.repair_release_installer(owner, commit)",
      "owner.receipt = {'phase': 'verifying', 'activeCommit': commit}",
      "module.repair_release_installer(owner, commit)",
      "assert [target.read_bytes() for target in targets] == [b'kept', b'kept'], 'published an unaccepted release'",
      "print('checked')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("checked");
  });
});

describe("terminally failed handoff retirement", () => {
  it("refuses a replacement while a failed receipt remains unless explicitly superseded", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "directory = root / 'handoffs' / (commit + '-' + sha256)",
      "module.update_handoff_result(directory, 'failed', commit, sha256, 'action_required')",
      "other = root / 'other.tar.gz'",
      "other.write_bytes(b'second release')",
      "other_sha = hashlib.sha256(other.read_bytes()).hexdigest()",
      "module.validate_archive = lambda *args: ('b' * 40, other_sha, None)",
      "try:",
      "    module.accept_handoff(other, None, None)",
      "    raise AssertionError('failed receipt was silently replaced')",
      "except RuntimeError as error:",
      "    assert 'unresolved' in str(error)",
      "assert directory.exists()",
      "print('blocked')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("blocked");
  });

  it("retires a terminally failed handoff with an audit record and then accepts the replacement", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "directory = root / 'handoffs' / (commit + '-' + sha256)",
      "module.update_handoff_result(directory, 'failed', commit, sha256, 'action_required')",
      "other = root / 'other.tar.gz'",
      "other.write_bytes(b'second release')",
      "other_sha = hashlib.sha256(other.read_bytes()).hexdigest()",
      "other_commit = 'b' * 40",
      "def fake_other_validate(path, *args):",
      "    module.VERIFIED_MANIFESTS[other_sha] = {'commit': other_commit, '_staging_footprint': (4096, 2, path.stat().st_size)}",
      "    return (other_commit, other_sha, None)",
      "module.validate_archive = fake_other_validate",
      "receipt = module.accept_handoff(other, None, None, supersede_failed=True)",
      "assert receipt.startswith('accepted ' + other_commit)",
      "assert not directory.exists()",
      "retired = list((root / 'retired').iterdir())",
      "assert len(retired) == 1",
      "audit = json.loads((retired[0] / 'retirement.json').read_text())",
      "assert audit['originalIdentity'] == commit + '-' + sha256",
      "assert audit['originalStatus'] == 'failed'",
      "assert audit['originalDetail'] == 'action_required'",
      "assert audit['supersededBy'] == other_commit + '-' + other_sha",
      "assert audit['reason'] == 'terminally_failed_handoff_superseded'",
      "assert (retired[0] / 'result.json').exists()",
      "print('superseded')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("superseded");
  });

  it("keeps the failed receipt when supersede admission fails so a later accept stays closed", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "directory = root / 'handoffs' / (commit + '-' + sha256)",
      "module.update_handoff_result(directory, 'failed', commit, sha256, 'action_required')",
      "other = root / 'other.tar.gz'",
      "other.write_bytes(b'second release')",
      "other_sha = hashlib.sha256(other.read_bytes()).hexdigest()",
      "other_commit = 'b' * 40",
      "def fake_other_validate(path, *args):",
      "    module.VERIFIED_MANIFESTS[other_sha] = {'commit': other_commit, '_staging_footprint': (4096, 2, path.stat().st_size)}",
      "    return (other_commit, other_sha, None)",
      "module.validate_archive = fake_other_validate",
      "module.admit_staging = lambda *args: (_ for _ in ()).throw(RuntimeError('disk_headroom_insufficient'))",
      "try:",
      "    module.accept_handoff(other, None, None, supersede_failed=True)",
      "    raise AssertionError('failed admission still superseded')",
      "except RuntimeError as error:",
      "    assert 'disk_headroom_insufficient' in str(error)",
      "assert directory.exists()",
      "assert json.loads((directory / 'result.json').read_text())['status'] == 'failed'",
      "assert not (root / 'retired').exists() or list((root / 'retired').iterdir()) == []",
      "module.admit_staging = lambda *args: None",
      "try:",
      "    module.accept_handoff(other, None, None)",
      "    raise AssertionError('failed receipt was silently replaced after a partial supersede')",
      "except RuntimeError as error:",
      "    assert 'unresolved' in str(error)",
      "print('interlock-held')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("interlock-held");
  });

  it("refuses to supersede an accepted, deferred, or active failed handoff", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "directory = root / 'handoffs' / (commit + '-' + sha256)",
      "other = root / 'other.tar.gz'",
      "other.write_bytes(b'second release')",
      "other_sha = hashlib.sha256(other.read_bytes()).hexdigest()",
      "module.validate_archive = lambda *args: ('b' * 40, other_sha, None)",
      "try:",
      "    module.accept_handoff(other, None, None, supersede_failed=True)",
      "    raise AssertionError('accepted receipt was superseded')",
      "except RuntimeError as error:",
      "    assert 'unresolved' in str(error)",
      "module.update_handoff_result(directory, 'deferred', commit, sha256, 'disk_headroom_insufficient')",
      "try:",
      "    module.accept_handoff(other, None, None, supersede_failed=True)",
      "    raise AssertionError('deferred receipt was superseded')",
      "except RuntimeError as error:",
      "    assert 'unresolved' in str(error)",
      "module.update_handoff_result(directory, 'failed', commit, sha256, 'action_required')",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE'] = module.handoff_unit(commit, sha256)",
      "try:",
      "    module.accept_handoff(other, None, None, supersede_failed=True)",
      "    raise AssertionError('active failed worker was superseded')",
      "except RuntimeError as error:",
      "    assert 'still active' in str(error)",
      "assert directory.exists()",
      "print('protected')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("protected");
  });

  it("refuses to supersede when more than one failed receipt is present", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "first = root / 'handoffs' / (commit + '-' + sha256)",
      "module.update_handoff_result(first, 'failed', commit, sha256, 'action_required')",
      "second_commit = 'c' * 40",
      "second_sha = 'd' * 64",
      "second = root / 'handoffs' / (second_commit + '-' + second_sha)",
      "second.mkdir(mode=0o700)",
      "(second / 'result.json').write_text(json.dumps({'status':'failed','targetCommit':second_commit,'archiveSha256':second_sha,'detail':'action_required'}) + '\\n')",
      "(second / 'result.json').chmod(0o600)",
      "other = root / 'other.tar.gz'",
      "other.write_bytes(b'third release')",
      "other_sha = hashlib.sha256(other.read_bytes()).hexdigest()",
      "def fake_other_validate(path, *args):",
      "    module.VERIFIED_MANIFESTS[other_sha] = {'commit': 'b' * 40, '_staging_footprint': (4096, 2, path.stat().st_size)}",
      "    return ('b' * 40, other_sha, None)",
      "module.validate_archive = fake_other_validate",
      "try:",
      "    module.accept_handoff(other, None, None, supersede_failed=True)",
      "    raise AssertionError('two failed receipts were superseded')",
      "except RuntimeError as error:",
      "    assert 'bounded recovery audit' in str(error)",
      "assert first.exists() and second.exists()",
      "print('audit')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("audit");
  });

  it("retires a failed handoff through --retire-failed without accepting a replacement", () => {
    const result = probe([
      "module.accept_handoff(archive, None, None)",
      "directory = root / 'handoffs' / (commit + '-' + sha256)",
      "module.update_handoff_result(directory, 'failed', commit, sha256, 'action_required')",
      "outcome = module.retire_failed_handoff()",
      "assert outcome.startswith('retired ' + commit + '-' + sha256)",
      "assert not directory.exists()",
      "retired = list((root / 'retired').iterdir())",
      "assert len(retired) == 1",
      "audit = json.loads((retired[0] / 'retirement.json').read_text())",
      "assert audit['supersededBy'] is None",
      "assert audit['reason'] == 'terminally_failed_handoff_retired'",
      "print(outcome)",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("retired ");
  });

  it("refuses to retire an ambiguous or live handoff through --retire-failed", () => {
    const result = probe([
      "try:",
      "    module.retire_failed_handoff()",
      "    raise AssertionError('empty spool was retired')",
      "except RuntimeError as error:",
      "    assert 'no terminally failed' in str(error)",
      "module.accept_handoff(archive, None, None)",
      "directory = root / 'handoffs' / (commit + '-' + sha256)",
      "try:",
      "    module.retire_failed_handoff()",
      "    raise AssertionError('accepted receipt was retired')",
      "except RuntimeError as error:",
      "    assert 'unresolved' in str(error)",
      "(directory / 'result.json').write_text('{')",
      "try:",
      "    module.retire_failed_handoff()",
      "    raise AssertionError('ambiguous receipt was retired')",
      "except RuntimeError as error:",
      "    assert 'cannot be safely inventoried' in str(error) or 'invalid' in str(error).lower()",
      "print('refused')",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("refused");
  });
});

describe("handoff staging disk admission (#1100)", () => {
  it("does not accept or copy a handoff when the existing current is unavailable", () => {
    const result=probe([
      "releases=root/'releases'; releases.mkdir()",
      "config=root/'rollout.conf'; helper=pathlib.Path(module.__file__).with_name('release-activate.py')",
      "config.write_text(f'release_root={releases}\\ncurrent_pointer={releases}/current\\nactivation_helper_sha256={module.digest(helper)}\\n')",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT']=str(releases)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG']=str(config)",
      "try: module.accept_handoff(archive,None,None)",
      "except RuntimeError as error: assert 'upgrade requires an existing verified current release' in str(error), error",
      "else: raise AssertionError('handoff accepted without current')",
      "assert not (root/'handoffs').exists() and calls==[]",
    ].join("\n"));
    expect(result.status,result.stdout+result.stderr).toBe(0);
  });

  it("rechecks existing current under deployment ownership when the accepted worker begins", () => {
    const result=probe([
      "releases=root/'releases'; releases.mkdir()",
      "prior='b'*40; previous=releases/prior; previous.mkdir()",
      "(previous/'manifest.json').write_text(json.dumps({'schema_version':1,'commit':prior}))",
      "(previous/'manifest.json').chmod(0o444); previous.chmod(0o555)",
      "current=releases/'current'; current.symlink_to(prior)",
      "config=root/'rollout.conf'",
      "helper=pathlib.Path(module.__file__).with_name('release-activate.py')",
      "config.write_text(f'release_root={releases}\\ncurrent_pointer={current}\\nactivation_helper_sha256={module.digest(helper)}\\n')",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT']=str(releases)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG']=str(config)",
      "try:",
      "    module.accept_handoff(archive,None,None)",
      "    identity=module.handoff_identity(commit,sha256); directory=root/'handoffs'/identity; durable=directory/'release.tar.gz'",
      "    assert durable.exists()",
      "    current.unlink(); before=len(calls)",
      "    try: module.resume_pending_handoff()",
      "    except RuntimeError as error: assert 'upgrade requires an existing verified current release' in str(error), error",
      "    else: raise AssertionError('accepted worker relaunched without current')",
      "    assert durable.exists() and len(calls)==before",
      "    assert json.loads((directory/'result.json').read_text())['status']=='accepted'",
      "    try: module.finish_handoff_worker(identity,durable,None,None)",
      "    except RuntimeError as error: assert 'upgrade requires an existing verified current release' in str(error), error",
      "    else: raise AssertionError('accepted worker started without a current release')",
      "    assert durable.exists() and len(calls)==before, calls[before:]",
      "    assert json.loads((directory/'result.json').read_text())['status']=='failed'",
      "finally: previous.chmod(0o755)",
    ].join("\n"));
    expect(result.status,result.stdout+result.stderr).toBe(0);
  });

  it("refuses before writing the durable archive copy when staging would not fit", () => {
    const result = probe([
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_BYTES'] = str(268435456)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT'] = str(root / 'releases')",
      "try:",
      "    module.accept_handoff(archive, None, None)",
      "except RuntimeError as error:",
      "    print(error)",
      "else:",
      "    raise SystemExit('handoff unexpectedly accepted')",
      "handoffs = root / 'handoffs'",
      "assert not handoffs.exists(), list(handoffs.iterdir()) if handoffs.exists() else []",
      "assert calls == []",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/staging disk admission refused/);
  });

  it("refuses an archive whose size changed after verification", () => {
    const result = probe([
      "module.validate_archive(archive)",
      "archive.write_bytes(b'replaced after verification with more bytes')",
      "try:",
      "    module.admit_staging(archive, commit, sha256, root / 'releases', False)",
      "except RuntimeError as error:",
      "    print(error)",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("release archive changed after verification");
  });
});

describe("bounded archive copies (#1100)", () => {
  it("refuses a source that grew after admission without copying the excess", () => {
    const result = probe([
      "real_admit = module.admit_staging",
      "def admit_then_grow(*args, **kwargs):",
      "    real_admit(*args, **kwargs)",
      "    with archive.open('ab') as grow:",
      "        grow.write(b'x' * (4 * 1024 * 1024))",
      "module.admit_staging = admit_then_grow",
      "try:",
      "    module.accept_handoff(archive, None, None)",
      "except RuntimeError as error:",
      "    print(error)",
      "copied = root / 'handoffs' / (commit + '-' + sha256) / 'release.tar.gz'",
      "assert not copied.exists()",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("release archive changed during handoff");
  });

  it("fails closed when an old stage helper cannot bound a caller-writable archive in production", () => {
    const result = probe([
      "module.validate_archive(archive)",
      "helper = root / 'old-release-stage.py'",
      "helper.write_text('def stage(*args):\\n    pass\\n')",
      "try:",
      "    module.snapshot_limit_args(helper, archive, sha256, True)",
      "except RuntimeError as error:",
      "    print(error)",
      "print('limit', module.snapshot_limit_args(pathlib.Path(" + JSON.stringify(resolve("scripts/release-stage.py")) + "), archive, sha256, True))",
    ].join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("installed release-stage cannot bound its archive snapshot");
    expect(result.stdout).toMatch(/limit \['--max-archive-bytes', '\d+'\]/);
  });
});

describe("accepted idle fence release self-heal", () => {
  // An accepted rollout whose exact-token fence release failed: the sentinel,
  // phase ledger and owner record it leaves behind, plus seams for the
  // health readback, the root recovery helper and the guarded sentinel clear.
  const accepted = [
    "module.accept_handoff(archive, None, None)",
    "identity = commit + '-' + sha256",
    "directory = root / 'handoffs' / identity",
    "durable = directory / 'release.tar.gz'",
    "logs = root / 'logs'",
    "logs.mkdir(mode=0o700)",
    // The sentinel directory must belong to the deployer: match the fixture owner,
    // which differs from the faked uid on CI runners.
    "module.os.geteuid = lambda: logs.stat().st_uid",
    "artifact = logs / ('20261225T000000Z-' + commit)",
    "artifact.mkdir(mode=0o700)",
    "ledger = artifact / 'phase-ledger.log'",
    "ledger.write_text('phase=PREFLIGHT timestamp=t\\nphase=CONTAINED timestamp=t\\nphase=ACCEPTED timestamp=t\\n')",
    "ledger.chmod(0o600)",
    "sentinel = logs / '.rollout-in-progress'",
    "sentinel.write_text(f'expected_commit={commit}\\nartifact_dir={artifact}\\ncreated_at=t\\nhostname=h\\npid=1\\nphase_ledger={ledger}\\n')",
    "sentinel.chmod(0o600)",
    "def write_record(identity_value=None):",
    "    s = sentinel.stat()",
    "    record = artifact / 'idle-fence-owner.json'",
    "    record.write_text(json.dumps({'schemaVersion': 1, 'targetCommit': commit, 'owner': {'bootId': '11111111-2222-4333-8444-555555555555', 'pid': 7, 'startTicks': '9'}, 'roles': ['/db/a'], 'sentinel': {'path': str(sentinel), 'identity': identity_value or f'{s.st_dev}:{s.st_ino}'}}))",
    "    record.chmod(0o600)",
    "write_record()",
    "module.rollout_log_dir = lambda production: logs",
    "health = {'ok': True}",
    "module.release_health_readback = lambda c: health['ok']",
    "helper = []",
    "helper_calls = []",
    "def fake_helper(c, archive_sha, record):",
    "    assert archive_sha == sha256",
    "    helper_calls.append(record)",
    "    return helper.pop(0)",
    "real_helper, real_clear = module.run_fence_recovery_helper, module.clear_rollout_sentinel",
    "module.run_fence_recovery_helper = fake_helper",
    "cleared = []",
    "clear_ok = {'ok': True}",
    "def fake_clear(c, artifact_dir, production):",
    "    cleared.append((c, artifact_dir))",
    "    if not clear_ok['ok']:",
    "        return False",
    "    sentinel.unlink()",
    "    return True",
    "module.clear_rollout_sentinel = fake_clear",
    "STATE = ['rollout-agent-bridge: accepted release idle fence needs trusted recovery', 'STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED — healthy release accepted, fence release unverified; sentinel retained for trusted recovery']",
    "module.run_deployment = lambda *args: module.raise_rollout_failure(1, STATE)",
    "receipt = lambda: json.loads((directory / 'result.json').read_text())",
    "timers = lambda: [c for c in calls if any(str(a).startswith('--on-active=') for a in c)]",
    "def worker():",
    "    try:",
    "        return module.finish_handoff_worker(identity, durable, None, None)",
    "    except RuntimeError as error:",
    "        return 'raised: ' + str(error)",
  ];
  function run(lines: string[]) {
    const result = probe([...accepted, ...lines, "print('checked')"].join("\n"));
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("checked");
    return result;
  }

  it("finishes an eligible accepted release as verified with detail fence_recovered", () => {
    const result = run([
      "helper.append(None)",
      "outcome = worker()",
      "assert outcome == f'verified {commit} {sha256} detail=fence_recovered attempts=1', outcome",
      "assert receipt()['status'] == 'verified' and receipt()['detail'] == 'fence_recovered' and receipt()['recoveryAttempts'] == 1, receipt()",
      "assert helper_calls == [artifact / 'idle-fence-owner.json']",
      "assert cleared == [(commit, artifact)] and not sentinel.exists()",
      "assert not timers()",
      "assert json.loads((directory / 'fence-recovery.json').read_text()) == {'attempts': 1, 'reasons': ['fence_recovered'], 'sentinelRemoved': True}",
      "assert not durable.exists()",
    ]);
    expect(result.stderr).toContain("agent-bridge-deploy: fence_recovery status=verified detail=fence_recovered attempts=1");
  });

  it("leaves an ineligible rollout failure exactly as today", () => {
    run([
      "module.run_deployment = lambda *args: module.raise_rollout_failure(1, ['rollout-agent-bridge: rollback_ambiguous'])",
      "assert worker().startswith('raised: ')",
      "assert receipt() == {'status': 'failed', 'targetCommit': commit, 'archiveSha256': sha256, 'approvalReference': 'control-plane-pinned-release', 'detail': 'action_required'}, receipt()",
      "assert not helper_calls and not cleared and not timers()",
      "assert not (directory / 'fence-recovery.json').exists() and sentinel.exists()",
    ]);
  });

  it("refuses as recovery_ineligible when the phase ledger is not at ACCEPTED", () => {
    run([
      "ledger.write_text('phase=PREFLIGHT timestamp=t\\nphase=CONTAINED timestamp=t\\n')",
      "assert worker() == 'raised: fence_recovery_action_required reason=recovery_ineligible'",
      "assert receipt()['status'] == 'failed' and receipt()['detail'] == 'action_required' and receipt()['recoveryReason'] == 'recovery_ineligible'",
      "assert not helper_calls and not cleared and not timers() and sentinel.exists()",
    ]);
  });

  it("recovers busy then success over two attempts and ends verified with attempts=2", () => {
    const result = run([
      "helper.extend(['busy_exhausted', None])",
      "assert worker() == f'recovering {commit} {sha256} detail=busy_exhausted attempts=1'",
      "assert receipt()['status'] == 'recovering' and receipt()['detail'] == 'busy_exhausted' and receipt()['recoveryAttempts'] == 1",
      "assert sentinel.exists() and not cleared",
      "[timer] = timers()",
      "assert '--on-active=15min' in timer and '--recover-accepted' in timer and timer[-1] == identity, timer",
      "assert any(str(a).startswith('--unit=agent-bridge-fence-recovery-') and str(a).endswith('-1') for a in timer), timer",
      "assert module.recover_accepted_handoff(identity) == f'verified {commit} {sha256} detail=fence_recovered attempts=2'",
      "assert receipt()['status'] == 'verified' and receipt()['detail'] == 'fence_recovered' and receipt()['recoveryAttempts'] == 2",
      "assert json.loads((directory / 'fence-recovery.json').read_text())['reasons'] == ['busy_exhausted', 'fence_recovered']",
      "assert len(timers()) == 1",
      "assert module.recover_accepted_handoff(identity).startswith('verified ' + commit)",
      "assert len(helper_calls) == 2",
    ]);
    expect(result.stderr).toContain("agent-bridge-deploy: fence_recovery status=recovering detail=busy_exhausted attempts=1 next_attempt=15min unit=agent-bridge-fence-recovery-");
  });

  it("keeps recovering while the owner is alive or the release is not yet healthy", () => {
    run([
      "helper.append('owner_alive')",
      "assert worker() == f'recovering {commit} {sha256} detail=owner_alive attempts=1'",
      "health['ok'] = False",
      "assert module.recover_accepted_handoff(identity) == f'recovering {commit} {sha256} detail=readback_pending attempts=2'",
      "assert len(helper_calls) == 1, 'helper must not run before the release is healthy'",
      "assert len(timers()) == 2",
    ]);
  });

  it("retries a failed guarded sentinel clear after the fences are released", () => {
    run([
      "opens=[]",
      "def reopen(production):",
      "    assert not sentinel.exists() and health['ok'] and len(helper_calls)==2",
      "    opens.append(production)",
      "module.reopen_recovered_desk_socket=reopen",
      "helper.extend([None, None])",
      "clear_ok['ok'] = False",
      "assert worker() == f'recovering {commit} {sha256} detail=readback_pending attempts=1'",
      "assert sentinel.exists() and len(timers()) == 1 and not opens",
      "clear_ok['ok'] = True",
      "assert module.recover_accepted_handoff(identity) == f'verified {commit} {sha256} detail=fence_recovered attempts=2'",
      "assert len(cleared) == 2 and not sentinel.exists() and len(opens)==1",
    ]);
  });

  it("ends action_required on an ownership conflict with no sentinel change and no timer", () => {
    const result = run([
      "helper.append('ownership_conflict')",
      "assert worker() == 'raised: fence_recovery_action_required reason=ownership_conflict'",
      "assert receipt()['status'] == 'failed' and receipt()['detail'] == 'action_required' and receipt()['recoveryReason'] == 'ownership_conflict' and receipt()['recoveryAttempts'] == 1",
      "assert sentinel.exists() and not cleared and not timers()",
      "assert module.recover_accepted_handoff(identity).startswith('failed ' + commit)",
      "assert len(helper_calls) == 1",
    ]);
    expect(result.stderr).toContain("agent-bridge-deploy: fence_recovery status=failed detail=action_required reason=ownership_conflict attempts=1");
  });

  it("refuses to remove a sentinel this rollout did not create", () => {
    run([
      "write_record('1:2')",
      "assert worker() == 'raised: fence_recovery_action_required reason=sentinel_mismatch'",
      "assert receipt()['recoveryReason'] == 'sentinel_mismatch' and not helper_calls and not cleared and sentinel.exists()",
    ]);
  });

  it("does not release a recovering fence while its prior exact worker remains unquiescent", () => {
    run([
      "helper.extend(['busy_exhausted', None])",
      "assert worker().startswith('recovering ')",
      "unit=module.handoff_unit(commit,sha256)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE']=unit",
      "os.environ[module.DEPLOY_UNIT_ENV]=unit",
      "module.current_cgroup_has_unit=lambda actual:False",
      "assert module.resume_pending_handoff()==f'recovering {commit} {sha256} detail=readback_pending attempts=2'",
      "assert module.recover_accepted_handoff(identity)==f'recovering {commit} {sha256} detail=readback_pending attempts=3'",
      "assert receipt()['status']=='recovering' and receipt()['recoveryAttempts']==3",
      "assert len(helper_calls)==1 and not cleared and sentinel.exists() and durable.exists()",
      "assert len(timers())==3",
      "os.environ.pop('AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE')",
      "assert module.recover_accepted_handoff(identity)==f'verified {commit} {sha256} detail=fence_recovered attempts=4'",
      "assert len(helper_calls)==2 and len(cleared)==1 and not durable.exists()",
    ]);
  });

  it("defers both external recovery entries while a prior different verified worker is not quiescent", () => {
    run([
      "helper.extend(['busy_exhausted',None])",
      "assert worker().startswith('recovering ')",
      "prior_commit='b'*40; prior_sha='d'*64",
      "prior=root/'handoffs'/module.handoff_identity(prior_commit,prior_sha)",
      "prior.mkdir(mode=0o700)",
      "module.update_handoff_result(prior,'verified',prior_commit,prior_sha)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE']=module.handoff_unit(prior_commit,prior_sha)",
      "assert module.recover_accepted_handoff(identity)==f'recovering {commit} {sha256} detail=readback_pending attempts=2'",
      "assert module.resume_pending_handoff()==f'recovering {commit} {sha256} detail=readback_pending attempts=3'",
      "assert len(helper_calls)==1 and not cleared and sentinel.exists() and durable.exists()",
      "assert len(timers())==3 and receipt()['status']=='recovering'",
      "os.environ.pop('AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE')",
      "assert module.resume_pending_handoff()==f'verified {commit} {sha256} detail=fence_recovered attempts=4'",
    ]);
  });

  it("preserves immediate fence recovery by the exact executing handoff worker", () => {
    run([
      "unit=module.handoff_unit(commit,sha256)",
      "os.environ['AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE']=unit",
      "os.environ[module.DEPLOY_UNIT_ENV]=unit",
      "module.current_cgroup_has_unit=lambda actual:actual==unit",
      "helper.append(None)",
      "assert worker()==f'verified {commit} {sha256} detail=fence_recovered attempts=1'",
      "assert len(helper_calls)==1 and len(cleared)==1 and not timers() and not durable.exists()",
    ]);
  });

  it("re-attempts a recovering receipt from --resume-pending", () => {
    run([
      "helper.extend(['busy_exhausted', None])",
      "worker()",
      "assert module.resume_pending_handoff() == f'verified {commit} {sha256} detail=fence_recovered attempts=2'",
      "assert receipt()['status'] == 'verified'",
      "assert module.resume_pending_handoff() == 'none'",
    ]);
  });

  it("refuses a new handoff, a repeat handoff and --retire-failed while recovering", () => {
    run([
      "helper.append('busy_exhausted')",
      "worker()",
      "other = root / 'other.tar.gz'",
      "other.write_bytes(b'second release')",
      "other_sha = hashlib.sha256(other.read_bytes()).hexdigest()",
      "def other_validate(path, *args):",
      "    module.VERIFIED_MANIFESTS[other_sha] = {'commit': 'b' * 40, '_staging_footprint': (4096, 2, path.stat().st_size)}",
      "    return ('b' * 40, other_sha, None)",
      "module.validate_archive = other_validate",
      "for supersede in (False, True):",
      "    try:",
      "        module.accept_handoff(other, None, None, supersede_failed=supersede)",
      "        raise AssertionError('handoff accepted while recovering')",
      "    except RuntimeError as error:",
      "        assert 'recovering' in str(error), error",
      "module.validate_archive = fake_validate",
      "launched = len(calls)",
      "try:",
      "    module.accept_handoff(archive, None, None)",
      "    raise AssertionError('same release relaunched while recovering')",
      "except RuntimeError as error:",
      "    assert 'recovering' in str(error), error",
      "assert len(calls) == launched",
      "try:",
      "    module.retire_failed_handoff()",
      "    raise AssertionError('recovering receipt retired')",
      "except RuntimeError as error:",
      "    assert 'recovering' in str(error), error",
      "assert receipt()['status'] == 'recovering'",
    ]);
  });

  it("stops with reason error rather than leaving the receipt activating if recovery progress is unreadable", () => {
    run([
      "helper.append('busy_exhausted')",
      "worker()",
      "(directory / 'fence-recovery.json').write_text('not json')",
      "try:",
      "    module.recover_accepted_handoff(identity)",
      "    raise AssertionError('unreadable progress was retried')",
      "except module.FenceRecoveryRefused as error:",
      "    assert str(error) == 'fence_recovery_action_required reason=error'",
      "assert receipt()['status'] == 'failed' and receipt()['recoveryReason'] == 'error'",
      "assert len(helper_calls) == 1 and sentinel.exists()",
    ]);
  });

  it("does not launch recovery when accepted release provenance is unavailable", () => {
    run([
      "conf = root / 'rollout.conf'",
      "conf.write_text(f'release_root={root}/releases\\nnode_bin={root}/runtime-node\\nlog_dir={logs}\\n')",
      "module.ROLLOUT_CONFIG = conf",
      "module.run_fence_recovery_helper = real_helper",
      "before = len(calls)",
      "assert worker() == 'raised: fence_recovery_action_required reason=error'",
      "assert not any(str(root / 'runtime-node') in c for c in calls[before:])",
      "assert sentinel.exists() and not cleared and durable.exists()",
    ]);
  });

  it("invokes the release's recover-accepted helper and the guarded sentinel clear, trusting only stable markers", () => {
    run([
      "conf = root / 'rollout.conf'",
      "conf.write_text(f'release_root={root}/releases\\nnode_bin=/usr/bin/node\\nlog_dir={logs}\\n')",
      "module.ROLLOUT_CONFIG = conf",
      "module.verified_recovery_release = lambda c, sha: root / 'releases' / c",
      "module.trusted_recovery_node = lambda: pathlib.Path('/usr/bin/node')",
      "module.validate_private_file = lambda *args: None",
      "module.staging_module = lambda p: types.SimpleNamespace(node_version_admitted=lambda version: version == '24.22.1')",
      "results = []",
      "def fake_run(argv, **kwargs):",
      "    if argv[-2:] == ['-p', 'process.versions.node']: return types.SimpleNamespace(stdout='24.22.1')",
      "    if 'recover-accepted' in argv: assert kwargs['env'] == {'PATH': '/usr/local/bin:/usr/bin:/bin'}",
      "    calls.append(argv)",
      "    return results.pop(0)",
      "module.subprocess.run = fake_run",
      "R = lambda code, err: types.SimpleNamespace(returncode=code, stderr=err, stdout='{}')",
      "cases = [",
      "    (R(0, 'idle_fence_recovered attempts=3 elapsed_ms=40\\n'), None),",
      "    (R(75, 'idle_fence_recovery_failed reason=busy_exhausted attempts=9 elapsed_ms=600000 code=SQLITE_BUSY\\n'), 'busy_exhausted'),",
      "    (R(75, 'idle_fence_recovery_failed reason=owner_alive attempts=1 elapsed_ms=2\\n'), 'owner_alive'),",
      "    (R(2, 'idle_fence_recovery_failed reason=ownership_conflict attempts=1 elapsed_ms=2\\n'), 'ownership_conflict'),",
      "    (R(2, 'idle_fence_recovery_failed reason=identity_invalid attempts=0 elapsed_ms=0\\n'), 'identity_invalid'),",
      "    (R(2, 'idle_fence_recovery_failed reason=something_new attempts=0 elapsed_ms=0\\n'), 'error'),",
      "    (R(2, 'idle_fence_recovered attempts=1 elapsed_ms=1\\n'), 'error'),",
      "    (R(2, 'root-owned containment verification is required\\n'), 'error'),",
      "]",
      "for result, expected in cases:",
      "    results.append(result)",
      "    assert real_helper(commit, sha256, artifact / 'idle-fence-owner.json') == expected, (result, expected)",
      "argv = calls[-1]",
      "assert argv[0] == '/usr/bin/node' and argv[1] == f'{root}/releases/{commit}/node_modules/tsx/dist/cli.mjs'",
      "assert argv[2:] == [f'{root}/releases/{commit}/scripts/idle-maintenance.ts', 'recover-accepted', '--identity', str(artifact / 'idle-fence-owner.json'), '--containment-verified']",
      "results.append(types.SimpleNamespace(returncode=0))",
      "assert real_clear(commit, artifact, False) is True",
      "assert calls[-1] == ['/usr/local/sbin/rollout-sentinel-clear', '--expected-commit', commit, '--artifact-dir', str(artifact)]",
      "results.append(types.SimpleNamespace(returncode=1))",
      "assert real_clear(commit, artifact, False) is False",
    ]);
  });

  it("still retires an unrecoverable receipt through --retire-failed", () => {
    run([
      "helper.append('identity_invalid')",
      "worker()",
      "assert receipt()['status'] == 'failed' and receipt()['recoveryReason'] == 'identity_invalid'",
      "assert module.retire_failed_handoff().startswith('retired ' + identity)",
      "assert not directory.exists()",
    ]);
  });
});
