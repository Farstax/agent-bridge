import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const COMMIT = "a".repeat(40);
const ACTIVATE = join(process.cwd(), "scripts", "release-activate.py");
const CANONICAL_STT_ROOT = "/opt/agent-bridge/host-components/voice-stt";

function fileEntry(path: string) {
  const bytes = readFileSync(path);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

function releaseFixture(options: { declared?: boolean; installer?: boolean; componentId?: string; phaseProtocol?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agent-bridge-host-components-"));
  const release = join(root, COMMIT);
  const scripts = join(release, "scripts");
  const current = join(root, "current");
  const state = join(root, "component-state");
  mkdirSync(scripts, { recursive: true });

  const rolloutDb = join(scripts, "rollout-db.ts");
  const rolloutImpl = join(scripts, "rollout-db-impl.ts");
  const installer = join(scripts, "install-test-component.sh");
  writeFileSync(rolloutDb, "export {};\n");
  writeFileSync(rolloutImpl, "export {};\n");
  if (options.installer !== false) {
  writeFileSync(installer, `#!/bin/sh\nset -eu\nif [ "\${AGENT_BRIDGE_HOST_COMPONENT_PHASE:-}" = verify ]; then\n  [ "\${HOST_COMPONENT_VERIFY_FAIL:-}" != 1 ] || exit 5\n  [ -f "$HOST_COMPONENT_STATE" ] || exit 4\n  echo host_component_health=healthy\n  exit 0\nfi\nif [ "\${AGENT_BRIDGE_HOST_COMPONENT_PHASE:-}" = prepare ] && [ "\${HOST_COMPONENT_PREPARE_FAIL:-}" = 1 ]; then exit 8; fi\nif [ -z "\${AGENT_BRIDGE_HOST_COMPONENT_PHASE:-}" ] && [ "\${HOST_COMPONENT_CONVERGE_FAIL:-}" = 1 ]; then exit 9; fi\nprintf '%s\\n' "\${AGENT_BRIDGE_STT_ROOT:-}" > "\${HOST_COMPONENT_STATE}.stt-root"\nif [ "\${AGENT_BRIDGE_HOST_COMPONENT_PHASE:-}" = commit ] && [ ! -f "$HOST_COMPONENT_STATE" ]; then exit 7; fi\nif [ -f "$HOST_COMPONENT_STATE" ]; then\n  echo host_component_status=no_op\nelse\n  : > "$HOST_COMPONENT_STATE"\n  echo host_component_status=converged\nfi\n`);
  }

  const files = [
    { path: "scripts/rollout-db.ts", ...fileEntry(rolloutDb) },
    { path: "scripts/rollout-db-impl.ts", ...fileEntry(rolloutImpl) },
  ];
  if (options.installer !== false) {
    files.push({ path: "scripts/install-test-component.sh", ...fileEntry(installer) });
  } else if (options.declared !== false) {
    files.push({ path: "scripts/install-test-component.sh", sha256: "0".repeat(64), size: 0 });
  }

  const manifest: Record<string, unknown> = {
    schema_version: 1,
    commit: COMMIT,
    build_strategy: "compiled",
    files,
  };
  if (options.declared !== false) {
    manifest.host_components = [{ id: options.componentId ?? "test-component", installer: "scripts/install-test-component.sh", ...(options.phaseProtocol === false ? {} : { phase_protocol: 1 }) }];
  }
  const manifestPath = join(release, "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);

  for (const path of [rolloutDb, rolloutImpl, manifestPath]) chmodSync(path, 0o444);
  if (options.installer !== false) chmodSync(installer, 0o444);
  chmodSync(scripts, 0o555);
  chmodSync(release, 0o555);
  symlinkSync(COMMIT, current);
  return { root, current, state };
}

function converge(root: string, current: string, state: string, extraEnv: Record<string, string> = {}) {
  const program = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("release_activate", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
production_calls = iter((False, True))
module.production_mode = lambda: next(production_calls)
result = module.converge_active_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]))
print(json.dumps(result, sort_keys=True))
`;
  const output = execFileSync("python3", ["-c", program, ACTIVATE, root, current], {
    encoding: "utf8",
    env: { ...process.env, HOST_COMPONENT_STATE: state, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(output.trim()) as { status: string; release: string; components: Array<{ id: string; status: string }> };
}

function check(root: string, current: string, state: string) {
  const program = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("release_activate", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.production_mode = lambda: False
result = module.check_active_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]))
print(json.dumps(result, sort_keys=True))
`;
  const output = execFileSync("python3", ["-c", program, ACTIVATE, root, current], {
    encoding: "utf8", env: { ...process.env, HOST_COMPONENT_STATE: state },
  });
  return JSON.parse(output.trim()) as { status: string; release?: string; components: Array<{ id: string; status: string }> };
}

describe("active release host-component convergence", () => {
  it("direct CLI keeps legacy convergence but refuses any managed receipt owner before component effects", () => {
    const fixture = releaseFixture();
    const program = String.raw`
import importlib.util,sys,os
from pathlib import Path
spec=importlib.util.spec_from_file_location("activate",sys.argv[1]); m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
root=Path(sys.argv[2]); parent=root/"etc"; parent.mkdir(mode=0o700)
gate=m.require_legacy_active_convergence; uid=os.getuid()
# Exercise the production CLI branch with only the root identity/location
# substituted for this isolated unprivileged fixture.
m.require_legacy_active_convergence=lambda:gate(parent,uid)
m.os.geteuid=lambda:0
sys.argv=[sys.argv[1],"--release-root",str(root),"--current",sys.argv[3],"--converge-active-host-components"]
calls=iter((False,True)); m.production_mode=lambda:next(calls)
assert m.main()==0
state=Path(os.environ["HOST_COMPONENT_STATE"]); assert state.is_file(); state.unlink()
marker=parent/"rollout-transaction"
for state_kind in ("directory","dangling"):
    if state_kind=="directory": marker.mkdir()
    else: marker.symlink_to(root/"missing")
    try:
        m.main()
    except RuntimeError as error: assert "managed rollout owner requires component convergence" in str(error)
    else: raise AssertionError("direct managed convergence permitted")
    assert not state.exists()
    if state_kind=="directory": marker.rmdir()
    else: marker.unlink()
print("direct managed convergence refused before effect")
`;
    const result=spawnSync("python3",["-B","-c",program,ACTIVATE,fixture.root,fixture.current],{
      encoding:"utf8",env:{...process.env,HOST_COMPONENT_STATE:fixture.state},timeout:10_000,
    });
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.stdout).toContain("direct managed convergence refused before effect");
  },15_000);

  it("repairs once, preserves the active release pointer, then becomes a component no-op", () => {
    const fixture = releaseFixture();
    const before = readlinkSync(fixture.current);

    expect(converge(fixture.root, fixture.current, fixture.state)).toEqual({
      schema_version: 1,
      release: COMMIT,
      status: "converged",
      components: [{ id: "test-component", status: "converged" }],
    });
    expect(readlinkSync(fixture.current)).toBe(before);
    expect(statSync(fixture.state).isFile()).toBe(true);

    expect(converge(fixture.root, fixture.current, fixture.state)).toEqual({
      schema_version: 1,
      release: COMMIT,
      status: "no_op",
      components: [{ id: "test-component", status: "no_op" }],
    });
    expect(readlinkSync(fixture.current)).toBe(before);
  });

  it("forces the canonical STT root when converging a voice-stt release during rollback", () => {
    const fixture = releaseFixture({ componentId: "voice-stt" });
    expect(converge(fixture.root, fixture.current, fixture.state, {
      AGENT_BRIDGE_STT_ROOT: "/var/lib/agent-bridge/stt",
    })).toMatchObject({
      status: "converged",
      components: [{ id: "voice-stt", status: "converged" }],
    });
    expect(readFileSync(`${fixture.state}.stt-root`, "utf8").trim()).toBe(CANONICAL_STT_ROOT);
  });

  it("isolates component PATH from the caller-selected runtime", () => {
    const fixture = releaseFixture();
    const runtime = join(fixture.root,"runtime-tools");
    mkdirSync(runtime);
    writeFileSync(join(runtime,"node"),"#!/bin/sh\nexit 99\n",{mode:0o755});
    const before=readlinkSync(fixture.current);
    const program=`
import importlib.util, json, os, sys
from pathlib import Path
spec=importlib.util.spec_from_file_location("activate",sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
production=iter((False,True))
m.production_mode=lambda: next(production)
real=m.subprocess.run; calls=[]
def traced(command,**kwargs):
    calls.append(kwargs.get("env",{}))
    return real(command,**kwargs)
m.subprocess.run=traced
result=m.converge_active_release_host_components(Path(sys.argv[2]),Path(sys.argv[3]))
print(json.dumps({"result":result,"path":calls[-1]["PATH"],"runtime":calls[-1].get("NODE_BIN")}))
`;
    const output=JSON.parse(execFileSync("python3",["-c",program,ACTIVATE,fixture.root,fixture.current],{
      encoding:"utf8",env:{...process.env,HOST_COMPONENT_STATE:fixture.state,PATH:`${runtime}:${process.env.PATH}`,NODE_BIN:join(runtime,"node")},
    }));
    expect(output.result.status).toBe("converged");
    expect(output.path).not.toContain(runtime);
    expect(output.runtime).toBeNull();
    expect(readlinkSync(fixture.current)).toBe(before);
  });

  it("resolves Cursor ACP's runtime user from the live bot unit outside rollout", () => {
    const fixture = releaseFixture({ componentId: "cursor-acp" });
    chmodSync(fixture.root, 0o755);
    const program = `
import importlib.util, json, sys
from pathlib import Path
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.pwd.getpwnam = lambda user: SimpleNamespace(pw_dir='/home/live-bot-user',pw_uid=1000)
calls = []
def fake_run(command, **kwargs):
    calls.append(command)
    if command[0] == '/usr/bin/systemctl':
        return SimpleNamespace(stdout='live-bot-user\\n')
    return SimpleNamespace(stdout='host_component_status=no_op\\n')
m.subprocess.run = fake_run
result = m.converge_active_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]))
print(json.dumps({'result': result, 'calls': calls}, sort_keys=True))
`;
    const output = JSON.parse(execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, fixture.current], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_RUNTIME_USER: "" },
    })) as { result: { components: Array<{ id: string; status: string }> }; calls: string[][] };
    expect(output.result.components).toEqual([{ id: "cursor-acp", status: "no_op" }]);
    expect(output.calls).toContainEqual(["/usr/bin/systemctl", "show", "agent-bridge-bot.service", "--property=User", "--value"]);
    expect(output.calls.at(-1)).toContain("live-bot-user");
  });

  it("fails strict active-release validation when a declared installer is missing", () => {
    const fixture = releaseFixture({ installer: false });
    const before = readlinkSync(fixture.current);
    expect(() => converge(fixture.root, fixture.current, fixture.state)).toThrow();
    expect(readlinkSync(fixture.current)).toBe(before);
  });

  it("keeps a genuine undeclared historical release valid without fabricating a component", () => {
    const fixture = releaseFixture({ declared: false, installer: false });
    expect(converge(fixture.root, fixture.current, fixture.state)).toEqual({
      schema_version: 1,
      release: COMMIT,
      status: "no_op",
      components: [],
    });
  });
});

describe("active release host-component health", () => {
  it("reports a declared, checksum-backed component as healthy without mutating it", () => {
    const fixture = releaseFixture();
    writeFileSync(fixture.state, "ready\n");
    const before = readFileSync(fixture.state, "utf8");
    expect(check(fixture.root, fixture.current, fixture.state)).toEqual({
      schema_version: 1,
      release: COMMIT,
      declared: true,
      status: "healthy",
      components: [{ id: "test-component", status: "healthy" }],
    });
    expect(readFileSync(fixture.state, "utf8")).toBe(before);
  });

  it("fails closed for missing or unhealthy declared components", () => {
    const fixture = releaseFixture();
    expect(check(fixture.root, fixture.current, fixture.state)).toEqual({
      schema_version: 1,
      release: COMMIT,
      declared: true,
      status: "unhealthy",
      components: [{ id: "test-component", status: "unhealthy" }],
    });
    const malformed = releaseFixture({ installer: false });
    expect(check(malformed.root, malformed.current, malformed.state)).toMatchObject({
      schema_version: 1,
      declared: false,
      status: "unverifiable",
      components: [],
    });
  });

  it("emits a newline from each production installer health marker", () => {
    for (const script of [
      "scripts/install-voice-stt.sh",
      "scripts/install-agy-acp.sh",
      "scripts/install-cursor-acp.sh",
    ]) {
      const line = readFileSync(script, "utf8").split("\n").find((entry) => entry.includes("host_component_health="));
      expect(line?.trim()).toBe("printf 'host_component_health=healthy\\n'");
      const stdout = execFileSync("bash", ["-c", line!.trim()]);
      expect(stdout).toEqual(Buffer.from("host_component_health=healthy\n"));
    }
  });
});

describe("prepared host-component receipts", () => {
  it("accepts an already-healthy rollback component when its obsolete prepare phase fails", () => {
    const fixture = releaseFixture();
    writeFileSync(fixture.state, "ready\n");
    chmodSync(fixture.root, 0o755);
    const previous = "b".repeat(40);
    mkdirSync(join(fixture.root, previous));
    unlinkSync(fixture.current);
    symlinkSync(previous, fixture.current);
    const program = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.os.chown = lambda *args: None
prepared = m.prepare_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]), '${COMMIT}')
activated = m.activate(Path(sys.argv[2]), Path(sys.argv[4]), '${COMMIT}')
print(json.dumps([prepared, activated], sort_keys=True))
`;
    const result = JSON.parse(execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT), fixture.current], {
      encoding: "utf8", env: { ...process.env, HOST_COMPONENT_STATE: fixture.state, HOST_COMPONENT_PREPARE_FAIL: "1" },
    })) as [{ status: string; components: string[] }, string];
    expect(result).toEqual([
      { status: "prepared", components: ["test-component"] },
      `activated ${COMMIT} (previous ${previous})`,
    ]);
    expect(readlinkSync(fixture.current)).toBe(COMMIT);
  });

  it("does not create a rollback receipt when prepare and health verification both fail", () => {
    const fixture = releaseFixture();
    chmodSync(fixture.root, 0o755);
    const program = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.os.chown = lambda *args: None
m.prepare_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]), '${COMMIT}')
`;
    expect(() => execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT)], {
      encoding: "utf8", env: { ...process.env, HOST_COMPONENT_STATE: fixture.state, HOST_COMPONENT_PREPARE_FAIL: "1" },
    })).toThrow();
    expect(existsSync(join(fixture.root, ".host-components-prepared", `${COMMIT}.json`))).toBe(false);
  });

  it("allows an active rollback release whose obsolete prepare, verify, and converge fail when commit validates its installed payload", () => {
    const fixture = releaseFixture();
    writeFileSync(fixture.state, "ready\n");
    chmodSync(fixture.root, 0o755);
    const target = "b".repeat(40);
    mkdirSync(join(fixture.root, target));
    const program = `
import importlib.util, json, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.os.chown = lambda *args: None
root, release, current = map(Path, sys.argv[2:])
prepared = m.prepare_release_host_components(root, release, '${COMMIT}', current)
converged = m.converge_active_release_host_components(root, current)
os.unlink(current)
os.symlink('${target}', current)
rolled_back = m.activate(root, current, '${COMMIT}')
print(json.dumps([prepared, converged, rolled_back], sort_keys=True))
`;
    const result = JSON.parse(execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT), fixture.current], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOST_COMPONENT_STATE: fixture.state,
        HOST_COMPONENT_PREPARE_FAIL: "1",
        HOST_COMPONENT_VERIFY_FAIL: "1",
        HOST_COMPONENT_CONVERGE_FAIL: "1",
      },
    })) as [{ status: string; components: string[] }, { status: string; release: string }, string];
    expect(result[0]).toEqual({ status: "prepared", components: ["test-component"] });
    expect(result[1]).toMatchObject({ status: "no_op", release: COMMIT });
    expect(result[2]).toBe(`activated ${COMMIT} (previous ${target})`);
    expect(readlinkSync(fixture.current)).toBe(COMMIT);
  });

  it("refuses commit fallback for a non-active target release when prepare and verify fail", () => {
    const fixture = releaseFixture();
    writeFileSync(fixture.state, "ready\n");
    chmodSync(fixture.root, 0o755);
    const active = "b".repeat(40);
    mkdirSync(join(fixture.root, active));
    unlinkSync(fixture.current);
    symlinkSync(active, fixture.current);
    const program = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.os.chown = lambda *args: None
m.prepare_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]), '${COMMIT}', Path(sys.argv[4]))
`;
    expect(() => execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT), fixture.current], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOST_COMPONENT_STATE: fixture.state,
        HOST_COMPONENT_PREPARE_FAIL: "1",
        HOST_COMPONENT_VERIFY_FAIL: "1",
      },
    })).toThrow(/preparation failed/);
    expect(existsSync(join(fixture.root, ".host-components-prepared", `${COMMIT}.json`))).toBe(false);
  });

  it("fails closed for an active rollback release when prepare, verify, converge, and commit all fail", () => {
    const fixture = releaseFixture();
    chmodSync(fixture.root, 0o755);
    const env = {
      ...process.env,
      HOST_COMPONENT_STATE: fixture.state,
      HOST_COMPONENT_PREPARE_FAIL: "1",
      HOST_COMPONENT_VERIFY_FAIL: "1",
      HOST_COMPONENT_CONVERGE_FAIL: "1",
    };
    const prepareProgram = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.os.chown = lambda *args: None
m.prepare_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]), '${COMMIT}', Path(sys.argv[4]))
`;
    expect(() => execFileSync("python3", ["-c", prepareProgram, ACTIVATE, fixture.root, join(fixture.root, COMMIT), fixture.current], {
      encoding: "utf8",
      env,
    })).toThrow(/preparation failed/);
    expect(existsSync(join(fixture.root, ".host-components-prepared", `${COMMIT}.json`))).toBe(false);

    const convergeProgram = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.converge_active_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]))
`;
    expect(() => execFileSync("python3", ["-c", convergeProgram, ACTIVATE, fixture.root, fixture.current], {
      encoding: "utf8",
      env,
    })).toThrow(/convergence failed/);
  });

  it("passes Cursor preparation the configured runtime user's home despite a preserved root HOME", () => {
    const fixture = releaseFixture({ componentId: "cursor-acp" });
    chmodSync(fixture.root, 0o755);
    const program = `
import importlib.util, json, sys
from pathlib import Path
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.pwd.getpwnam = lambda user: SimpleNamespace(pw_dir='/home/rollout-test',pw_uid=1000)
m.os.chown = lambda *args: None
captured = {}
def fake_run(command, **kwargs):
    captured['command'] = command
    captured['home'] = kwargs['env'].get('HOME')
    captured['runtime_user'] = kwargs['env'].get('AGENT_BRIDGE_CURSOR_ACP_USER')
    return SimpleNamespace(stdout='host_component_status=no_op\\n')
m.subprocess.run = fake_run
m.prepare_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]), '${COMMIT}')
print(json.dumps(captured, sort_keys=True))
`;
    const result = JSON.parse(execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT)], {
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_BRIDGE_RUNTIME_USER: "rollout-test",
        HOME: "/root",
      },
    })) as { command: string[]; home: string; runtime_user: string };

    expect(result.runtime_user).toBe("rollout-test");
    expect(result.home).toBe("/home/rollout-test");
    expect(result.command).toContain("--preserve-environment");
  });

  it("re-commits the prepared previous component when candidate commit failed before the pointer moved", () => {
    const fixture = releaseFixture();
    const prior = COMMIT;
    const candidate = "b".repeat(40);
    for (const commit of [prior, candidate]) {
      const directory = join(fixture.root, commit);
      const scripts = join(directory, "scripts");
      if (commit === prior) {
        chmodSync(directory, 0o755); chmodSync(scripts, 0o755);
        chmodSync(join(scripts, "install-test-component.sh"), 0o644);
        chmodSync(join(directory, "manifest.json"), 0o644);
      } else {
        mkdirSync(scripts, { recursive: true });
        writeFileSync(join(scripts, "rollout-db.ts"), "export {};\n");
        writeFileSync(join(scripts, "rollout-db-impl.ts"), "export {};\n");
      }
      const installer = join(scripts, "install-test-component.sh");
      writeFileSync(installer, `#!/bin/sh
set -eu
printf '%s:%s\n' "$AGENT_BRIDGE_HOST_COMPONENT_PHASE" "${commit}" >> "$HOST_COMPONENT_STATE.log"
case "$AGENT_BRIDGE_HOST_COMPONENT_PHASE" in
  prepare) echo host_component_status=converged ;;
  commit)
    printf '%s' "${commit}" > "$HOST_COMPONENT_STATE"
    [ "\${HOST_COMPONENT_COMMIT_FAIL:-}" != "${commit}" ] || exit 8
    echo host_component_status=converged ;;
  *) exit 9 ;;
esac
`);
      const paths = ["scripts/rollout-db.ts", "scripts/rollout-db-impl.ts", "scripts/install-test-component.sh"];
      writeFileSync(join(directory, "manifest.json"), JSON.stringify({
        schema_version: 1, commit, build_strategy: "compiled",
        files: paths.map(path => ({ path, ...fileEntry(join(directory, path)) })),
        host_components: [{ id: "test-component", installer: "scripts/install-test-component.sh", phase_protocol: 1 }],
      }));
      for (const path of [...paths, "manifest.json"]) chmodSync(join(directory, path), 0o444);
      chmodSync(scripts, 0o555); chmodSync(directory, 0o555);
    }
    writeFileSync(fixture.state, prior);
    const program = `
import importlib.util, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate',sys.argv[1])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode=lambda:True
m.validate_release_root=lambda path:path
m.os.chown=lambda *args:None
root,current,state=map(Path,sys.argv[2:])
prior='${prior}'; candidate='${candidate}'
m.prepare_release_host_components(root,root/prior,prior,current)
m.prepare_release_host_components(root,root/candidate,candidate,current)
os.environ['HOST_COMPONENT_COMMIT_FAIL']=candidate
try: m.activate(root,current,candidate)
except RuntimeError: pass
except m.subprocess.CalledProcessError: pass
else: raise AssertionError('candidate commit did not fail')
assert os.readlink(current)==prior and state.read_text()==candidate
m.require_prepared_host_components(root,prior)
m.commit_prepared_host_components(root,root/prior,prior)
assert os.readlink(current)==prior and state.read_text()==prior
assert Path(str(state)+'.log').read_text().splitlines()==['prepare:'+prior,'prepare:'+candidate,'commit:'+candidate,'commit:'+prior]
print('prepared prior re-commit only')
`;
    expect(execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, fixture.current, fixture.state], {
      encoding: "utf8", env: { ...process.env, HOST_COMPONENT_STATE: fixture.state },
    })).toContain("prepared prior re-commit only");
  });

  it("durably publishes the actual phased preparation receipt before reporting success", () => {
    const fixture = releaseFixture();
    chmodSync(fixture.root, 0o755);
    const program = `
import importlib.util, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.os.chown = lambda *args: None
root, release = map(Path, sys.argv[2:])
receipt = root/'.host-components-prepared'/'${COMMIT}.json'
sync, replace = m.os.fsync, m.os.replace
events=[]
def observe_sync(fd):
    path=Path(os.readlink(f'/proc/self/fd/{fd}'))
    events.append(('sync',path))
    sync(fd)
def observe_replace(source,destination):
    events.append(('replace',Path(destination)))
    replace(source,destination)
m.os.fsync=observe_sync; m.os.replace=observe_replace
assert m.prepare_release_host_components(root,release,'${COMMIT}')['status']=='prepared'
assert events==[('sync',receipt.with_suffix('.tmp')),('replace',receipt),('sync',receipt.parent),('sync',root)],events
assert m.require_prepared_host_components(root,'${COMMIT}')==['test-component']
print('durable phased receipt')
`;
    expect(execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT)], {
      encoding: "utf8", env: { ...process.env, HOST_COMPONENT_STATE: fixture.state },
    })).toContain("durable phased receipt");
  });

  it("re-runs phase preparation when a matching receipt survives but its payload does not", () => {
    const fixture = releaseFixture();
    chmodSync(fixture.root, 0o755);
    const program = `
import importlib.util, json, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.os.chown = lambda *args: None
root, release, state = map(Path, sys.argv[2:])
first = m.prepare_release_host_components(root, release, '${COMMIT}')
state.unlink()
second = m.prepare_release_host_components(root, release, '${COMMIT}')
print(json.dumps([first, second, state.exists()]))
`;
    const result = JSON.parse(execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT), fixture.state], {
      encoding: "utf8", env: { ...process.env, HOST_COMPONENT_STATE: fixture.state },
    })) as Array<{ status: string } | boolean>;
    expect(result[0]).toMatchObject({ status: "prepared" });
    expect(result[1]).toMatchObject({ status: "prepared" });
    expect(result[2]).toBe(true);
  });

  it("refuses a legacy release without an explicit phase protocol before it can be used for rollback preparation", () => {
    const fixture = releaseFixture({ phaseProtocol: false });
    chmodSync(fixture.root, 0o755);
    const program = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('release_activate', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.production_mode = lambda: True
m.validate_release_root = lambda path: path
m.validate_release = lambda *args, **kwargs: None
m.prepare_release_host_components(Path(sys.argv[2]), Path(sys.argv[3]), '${COMMIT}')
`;
    expect(() => execFileSync("python3", ["-c", program, ACTIVATE, fixture.root, join(fixture.root, COMMIT)], { encoding: "utf8" })).toThrow(/does not declare phased/);
  });
});
