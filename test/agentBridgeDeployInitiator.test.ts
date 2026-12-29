import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const deployer = fileURLToPath(new URL("../scripts/agent-bridge-deploy.py", import.meta.url));
const script = `
import importlib.util, json, os, sys, tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location("deployer", sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as temp:
    directory=Path(temp)
    chain=m.calling_process_chain()
    parent=os.getppid()
    ticks=Path(f"/proc/{parent}/stat").read_text().rsplit(")",1)[1].split()[19]
    boot=Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    m.record_initiator(directory, chain)
    stored=m.read_initiator(directory, False)
    m.record_initiator(directory, [])
    print(json.dumps([chain[0]==f"{boot}/{parent}/{ticks}", stored==chain, m.read_initiator(directory, False), any("asserted" in item for item in chain)]))
`;

it("records the caller's kernel ancestry, ignoring any asserted identity, and drops a stale record", () => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-c", script, deployer], {
    encoding: "utf8", timeout: 20_000, env: { ...process.env, AGENT_BRIDGE_RUN_ID: "asserted-run" },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([true, true, [], false]);
});
