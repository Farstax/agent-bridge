import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const DEPLOYER = resolve("scripts/agent-bridge-deploy.py");

// The real guest entry guards under real root and systemd, on a private lock,
// record and receipt. Only those three paths differ from the guest.
const ENTRY = String.raw`
import fcntl, importlib.util, os, pathlib, subprocess, sys, time
spec = importlib.util.spec_from_file_location("deployer", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root = pathlib.Path(sys.argv[2])
m.GUEST_BRIDGE_ENV = root / "bridge.env"
m.GUEST_ROLLOUT_LOCK = root / "lock"
m.GUEST_RUN_RECORD = root / "record"
fd = os.open(m.GUEST_ROLLOUT_LOCK, os.O_CREAT | os.O_RDWR, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    custody = ((root / "incoming", root / "retained"),) if (root / "incoming").exists() else ()
    m.claim_guest_run(fd, custody)
except (OSError, m.RolloutReceiptError) as error:
    group = pathlib.Path("/sys/fs/cgroup") / pathlib.Path("/proc/self/cgroup").read_text().strip().split("::/", 1)[1]
    others = [pid for pid in (group / "cgroup.procs").read_text().split() if pid != str(os.getpid())]
    seen = []
    for pid in others:
        try:
            seen.append(pid + " " + pathlib.Path(f"/proc/{pid}/stat").read_text().strip()[:120])
        except OSError as missing:
            seen.append(f"{pid} {type(missing).__name__}")
    sys.exit(f"refused: {error}; kernel {os.uname().release}; others {seen}")
if sys.argv[3] == "claim":
    print("claimed"); raise SystemExit
m.supervise_guest_descendants()
# A tool that never inherits the lock descriptor and ignores the unit's SIGTERM.
tool = subprocess.Popen(["/bin/sh", "-c", "trap '' TERM; exec sleep 120"])
(root / "pids").write_text(f"{os.getppid()} {os.getpid()} {tool.pid}")
time.sleep(120)
`;

// Feeds the guard a chosen /proc/self/cgroup over a stand-in unified tree.
const MEMBERSHIP = String.raw`
import importlib.util, os, pathlib, sys, tempfile
spec = importlib.util.spec_from_file_location("deployer", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root = pathlib.Path(tempfile.mkdtemp())
m.GUEST_BRIDGE_ENV, m.GUEST_RUN_RECORD, m.DEPLOY_CGROUP_PARENT = root / "bridge.env", root / "record", root
(root / "run-u51.service").mkdir()
(root / "run-u51.service/cgroup.procs").write_text(f"{os.getpid()} {sys.argv[3]}")
read = pathlib.Path.read_text
pathlib.Path.read_text = lambda path, *a, **k: sys.argv[2] if str(path) == "/proc/self/cgroup" else read(path, *a, **k)
m.require_rollout_lock_identity = lambda *a, **k: None
try:
    m.claim_guest_run(3)
    print("claimed " + (root / "record").read_bytes().decode())
except m.RolloutReceiptError as error:
    print(error)
`;

const guard = (membership: string, others = "") => execFileSync(
  "/usr/bin/python3", ["-I", "-B", "-c", MEMBERSHIP, DEPLOYER, membership, others], { encoding: "utf8" }).trimEnd();
const UNIFIED = "0::/system.slice/run-u51.service\n";
// Read inside the guest on a hosted 7.0 kernel (qualification run 52313776406).
const WITH_NAMED_V1 = `1:name=systemd:/\n${UNIFIED}`;

it.runIf(process.platform === "linux")("admits its own unit beside a root name=systemd v1 hierarchy", () => {
  expect(guard(UNIFIED)).toBe("claimed run-u51.service");
  expect(guard(WITH_NAMED_V1)).toBe("claimed run-u51.service");
  expect(guard(WITH_NAMED_V1, "1")).toBe("guest rollout unit has other processes");
});

it.runIf(process.platform === "linux")("refuses any other membership and reports what it read, bounded", () => {
  const prefix = "guest rollout must run in its own service unit (/proc/self/cgroup read ";
  for (const membership of [
    "0::/user.slice/session-1.scope\n",
    "1:name=systemd:/\n",
    "1:name=systemd:/\n0::/user.slice/session-1.scope\n",
    `1:name=systemd:/system.slice/run-u51.service\n${UNIFIED}`,
    `2:memory:/\n${UNIFIED}`,
    `${UNIFIED}${UNIFIED}`,
  ]) expect(guard(membership), membership).toContain(prefix);
  expect(guard("0::/user.slice/session-1.scope\n")).toBe(`${prefix}'0::/user.slice/session-1.scope\\n')`);
  expect(guard(`0::/${"a".repeat(4000)}\n`)).toBe(`${prefix}'0::/${"a".repeat(252)}')`);
});

const sudo = (...args: string[]) => execFileSync("sudo", ["-n", ...args], { encoding: "utf8" }).trim();
const attempt = (...args: string[]) => spawnSync("sudo", ["-n", ...args], { encoding: "utf8", timeout: 30_000 });
const alive = (pid: string) => attempt("/bin/kill", "-0", pid).status === 0;

async function until(what: string, ready: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

it.runIf(process.platform === "linux" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "refuses a successor while a killed guest run still has a process", async () => {
    const root = sudo("/usr/bin/mktemp", "-d", "/tmp/guest-exclusion.XXXXXXXX");
    const id = randomUUID();
    const first = `guest-exclusion-${id}.service`;
    const probe = `agent-bridge-desk-acp-${id}.service`;
    const put = (name: string, text: string) =>
      execFileSync("sudo", ["-n", "/usr/bin/tee", `${root}/${name}`], { input: text, stdio: ["pipe", "ignore", "pipe"] });
    const command = (mode: string) => ["/usr/bin/python3", "-I", "-B", `${root}/entry.py`, DEPLOYER, root, mode];
    const successor = () => attempt("/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect", ...command("claim"));
    const populated = (unit: string) => attempt("/usr/bin/cat", `/sys/fs/cgroup/system.slice/${unit}/cgroup.events`)
      .stdout.includes("populated 1");
    try {
      put("entry.py", ENTRY);

      // The Platform's shape: a shell that runs short-lived helpers under the
      // lock, then becomes the entry inside the same unit.
      const shell = 'set -Eeuo pipefail; exec 9<>"$1/lock"; flock -n 9; '
        + 'state="$(/usr/bin/python3 -I -c "print(1)")"; [ "$state" = 1 ]; '
        + 'install -m 0600 -- "$1/entry.py" "$1/copy"; mv -f -- "$1/copy" "$1/moved"; exec 9>&-; shift; exec "$@"';
      for (let run = 0; run < 10; run += 1) {
        const claimed = attempt("/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect",
          "/bin/bash", "-c", shell.replaceAll("$", () => "$$"), "shell", root, ...command("claim"));
        expect(claimed.status, `run ${run}: ${claimed.stdout}${claimed.stderr}`).toBe(0);
      }

      // A caller outside a dedicated unit has nothing a successor could inspect.
      const outside = attempt(...command("claim"));
      expect(outside.status, outside.stdout + outside.stderr).toBe(1);
      expect(outside.stderr).toMatch(/refused: guest rollout (must run in its own service unit|unit has other processes)/);

      sudo("/usr/bin/systemd-run", "--quiet", "--collect", `--unit=${first}`,
        "--property=TimeoutStopSec=60s", ...command("run"));
      await until("the first run", () => attempt("/usr/bin/test", "-s", `${root}/pids`).status === 0);
      const [supervisor, worker, tool] = sudo("/usr/bin/cat", `${root}/pids`).split(" ");

      sudo("/bin/kill", "-KILL", supervisor, worker);
      await until("supervisor and worker to die", () =>
        [supervisor, worker].every((pid) => attempt("/usr/bin/test", "-e", `/proc/${pid}`).status !== 0));
      // The review's scenario: the lock is free although the run is not over.
      expect(alive(tool)).toBe(true);
      expect(attempt("/usr/bin/flock", "-n", `${root}/lock`, "/bin/true").status).toBe(0);
      // No receipt yet: the retained custody is still the live run's.
      put("retained", "predecessor");
      put("incoming", "successor");
      const custody = () => sudo("/usr/bin/cat", `${root}/retained`);
      const refused = successor();
      expect(custody()).toBe("predecessor");
      // An accepted receipt does not make a surviving child safe to overtake.
      sudo("/usr/bin/mkdir", "-m", "0700", `${root}/rollout-transaction`);
      put("rollout-transaction/receipt.json", JSON.stringify({ transactionId: id, phase: "accepted" }));
      expect(successor().stderr).toContain(`previous guest rollout is still running in ${first}`);
      expect(custody()).toBe("predecessor");
      sudo("/usr/bin/rm", "-rf", `${root}/rollout-transaction`);
      expect(refused.status, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stderr).toContain(`previous guest rollout is still running in ${first}`);
      expect(sudo("/usr/bin/cat", `${root}/record`)).toBe(first);

      sudo("/bin/kill", "-KILL", tool);
      await until("the first unit to empty", () => !populated(first));
      const admitted = successor();
      expect(admitted.status, admitted.stdout + admitted.stderr).toBe(0);
      expect(admitted.stdout).toContain("claimed");
      expect(custody()).toBe("successor");

      // The Desk initialize probe of the receipt's transaction has its own unit.
      sudo("/usr/bin/mkdir", "-m", "0700", `${root}/rollout-transaction`);
      put("rollout-transaction/receipt.json", JSON.stringify({ transactionId: id }));
      sudo("/usr/bin/systemd-run", "--quiet", "--collect", `--unit=${probe}`, "/usr/bin/sleep", "120");
      await until("the probe", () => populated(probe));
      expect(successor().stderr).toContain(`previous guest rollout is still running in ${probe}`);
      sudo("/usr/bin/systemctl", "stop", probe);
      expect(successor().status).toBe(0);
    } finally {
      for (const unit of [first, probe]) {
        attempt("/usr/bin/systemctl", "kill", "--signal=KILL", unit);
        attempt("/usr/bin/systemctl", "stop", unit);
      }
      attempt("/usr/bin/rm", "-rf", "--", root);
    }
  }, 300_000);
