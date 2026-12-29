import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const deployer = fileURLToPath(new URL("../scripts/agent-bridge-deploy.py", import.meta.url));
const script = `
import importlib.util, json, os, sys, tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location("deployer", sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as temp:
    proc=Path(temp)/"proc"
    def process(pid, parent, environ):
        d=proc/str(pid); d.mkdir(parents=True)
        (d/"environ").write_bytes(environ); (d/"stat").write_text(f"{pid} (a b) S {parent} 0")
    os.getppid=lambda: 30
    process(30, 20, b"PATH=/bin\\0")            # sudo dropped the Run environment
    process(20, 1, b"AGENT_BRIDGE_RUN_ID=run-1\\0")
    found=m.calling_run_id(proc)
    (proc/"20/environ").write_bytes(b"AGENT_BRIDGE_RUN_ID=bad id\\0")
    invalid=m.calling_run_id(proc)
    directory=Path(temp)/"request"; directory.mkdir()
    m.record_initiating_run(directory, "run-1")
    stored=m.read_initiating_run(directory, False)
    m.record_initiating_run(directory, None)
    print(json.dumps([found, invalid, stored, m.read_initiating_run(directory, False)]))
`;

it("binds a request to the calling Run through sudo, and drops a stale binding", () => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-c", script, deployer], { encoding: "utf8", timeout: 20_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(["run-1", null, "run-1", null]);
});
