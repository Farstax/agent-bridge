#!/usr/bin/env python3
"""Real-systemd proof of the requester path of a managed rollout.

Disposable GitHub-hosted VMs only: it installs Bridge units under their real
names. It runs a real outward ACP Run and the real resident worker, then drives
the deployer's own drain, the rollout helper's own containment and reconcile,
and restarts the worker. The receipt and release preparation around them are
stood in for; the controller fixture in agentBridgeDeploy.test.ts covers those.
"""
import importlib.util
import json
import os
import pwd
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

CHECKOUT = Path(__file__).resolve().parents[2]
BASE = Path("/opt/agent-bridge-initiator-qualification")
COMMIT = "a" * 40
WORKER = "agent-bridge-outward-capacity.service"
CLIENT = "agent-bridge-acp-initiator-qualification.service"
UNRELATED = "initiator-qualification-unrelated.service"
INSTALLATION = "11111111-1111-4111-8111-111111111111"


def deployer(path: Path):
    spec = importlib.util.spec_from_file_location("deployer", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def request(evidence: Path) -> None:
    # What `--handoff` records, called through sudo from inside the live Run.
    m = deployer(BASE / "releases" / COMMIT / "scripts/agent-bridge-deploy.py")
    m.record_initiator(evidence, m.calling_process_chain())
    with (evidence / "installs.log").open("a") as log:
        log.write("requested\n")


def check(condition, message: str) -> None:
    if not condition:
        raise AssertionError(message)
    print("ok:", message, flush=True)


def wait_for(probe, seconds: float, message: str):
    deadline = time.monotonic() + seconds
    while True:
        value = probe()
        if value:
            return value
        if time.monotonic() >= deadline:
            raise AssertionError("timed out: " + message)
        time.sleep(0.5)


def lines(path: Path) -> list[str]:
    return path.read_text().splitlines() if path.exists() else []


def alive(pid: int) -> bool:
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] not in ("Z", "X")
    except FileNotFoundError:
        return False


def property_of(unit: str, name: str) -> str:
    return subprocess.run(["systemctl", "show", unit, f"--property={name}", "--value"],
                          check=True, capture_output=True, text=True).stdout.strip()


class Client:
    """A Desk-like ACP client of the real outward server, in its own unit."""

    def __init__(self, user: str, release: Path, environment: dict):
        setenv = [f"--setenv={key}={value}" for key, value in environment.items()]
        self.process = subprocess.Popen(
            ["systemd-run", "--pipe", "--wait", "--collect", f"--unit={CLIENT}", f"--property=User={user}",
             f"--property=WorkingDirectory={release}", *setenv, environment["NODE_BIN"],
             str(release / "node_modules/tsx/dist/cli.mjs"), str(release / "src/acpServer/stdio.ts")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.replies: dict = {}
        self.next_id = 0
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for line in self.process.stdout:
            message = json.loads(line)
            if "id" in message and "method" not in message:
                self.replies[message["id"]] = message

    def send(self, method: str, params: dict) -> int:
        self.next_id += 1
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}) + "\n")
        self.process.stdin.flush()
        return self.next_id

    def call(self, method: str, params: dict) -> dict:
        identity = self.send(method, params)
        reply = wait_for(lambda: self.replies.get(identity), 90, method)
        check("error" not in reply, f"{method} accepted: {reply.get('error')}")
        return reply["result"]


def main() -> None:
    if os.geteuid() != 0 or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or Path("/etc/agent-bridge").exists():
        raise SystemExit("refusing: needs root on a disposable GitHub-hosted VM with no Agent Bridge installed")
    os.umask(0o022)
    user = os.environ["SUDO_USER"]
    account = pwd.getpwnam(user)
    node = shutil.which("node")
    release = BASE / "releases" / COMMIT
    state, evidence, home, work = (BASE / name for name in ("state", "evidence", "home", "work"))
    shutil.copytree(CHECKOUT, release, symlinks=True, ignore=shutil.ignore_patterns(".git"))
    (BASE / "current").symlink_to(COMMIT)
    for directory in (state, evidence, home, home / ".codex", work, work / "mine", work / "theirs"):
        directory.mkdir(exist_ok=True)
        directory.chmod(0o755)
        os.chown(directory, account.pw_uid, account.pw_gid)
    (home / ".codex/auth.json").write_text("{}")
    os.chown(home / ".codex/auth.json", account.pw_uid, account.pw_gid)
    for relative in ("node_modules/tsx/dist/cli.mjs", "scripts/idle-maintenance.ts"):
        (release / relative).chmod(0o555)
    database = state / "interactive.sqlite"
    tsx = str(release / "node_modules/tsx/dist/cli.mjs")
    subprocess.run(["runuser", "--user", user, "--", "env", f"HOME={home}", f"AGENT_BRIDGE_INSTALLATION_ID={INSTALLATION}",
                    node, tsx, str(release / "scripts/rollout-db.ts"), "bootstrap", "--db", str(database),
                    "--role", "interactive", "--confirm-new-role", str(database)], check=True, cwd=release)
    environment = {
        "NODE_BIN": node, "PATH": f"{Path(node).parent}:/usr/bin:/bin", "HOME": str(home), "NODE_ENV": "test",
        "DB_PATH": str(database), "BRIDGE_PROJECT_DIR": str(work), "BRIDGE_ACP_WORKSPACE_ROOT": str(work),
        "INTERACTIVE_CLI_CHAIN": "codex", "BRIDGE_PROVIDER_LOCK": "codex",
        "BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED": "1", "CODEX_ACP_COMMAND": node,
        "CODEX_ACP_ARGS": f"{tsx} {release}/test/support/initiatorAcpAgent.ts",
        "INITIATOR_EVIDENCE": str(evidence), "INITIATOR_HARNESS": str(Path(__file__).resolve()),
        # A caller of this qualification may record its own follow-up from the live Run.
        "INITIATOR_FOLLOWUP": os.environ.get("INITIATOR_FOLLOWUP", ""),
    }
    unit_environment = "".join(f'Environment="{key}={value}"\n' for key, value in environment.items())
    Path("/etc/systemd/system", WORKER).write_text(
        f"[Service]\nUser={user}\nWorkingDirectory={release}\n{unit_environment}"
        f"ExecStart={node} {tsx} {release}/src/acpServer/continuationWorker.ts\n")
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "start", WORKER], check=True)
    subprocess.run(["systemd-run", f"--unit={UNRELATED}", "/bin/sleep", "900"], check=True)
    unrelated_pid = property_of(UNRELATED, "MainPID")

    client = Client(user, release, environment)
    client.call("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
    consent = {"agent-bridge/ordinary-continuations": 1}

    def turn(directory: str, text: str) -> int:
        session = client.call("session/new", {"cwd": str(work / directory), "mcpServers": []})["sessionId"]
        return client.send("session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": text}], "_meta": consent})

    def query(sql: str) -> list:
        import sqlite3
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=10)
        try:
            return connection.execute(sql).fetchall()
        finally:
            connection.close()

    turn("mine", "INSTALL-REQUEST: install the new release, then verify it")
    initiator_pid = int(wait_for(lambda: lines(evidence / "initiator.pid"), 90, "initiating Run is live")[0])
    origin = query("SELECT run_id FROM bridge_runs WHERE status = 'running'")[0][0]
    other_turn = turn("theirs", "someone else's work")
    other_pid = int(wait_for(lambda: lines(evidence / "unrelated.pid"), 90, "unrelated Run is live")[0])

    m = deployer(release / "scripts/agent-bridge-deploy.py")
    profile = {"release_root": BASE / "releases", "current": BASE / "current", "databases": [str(database)],
               "units": [WORKER, CLIENT], "values": {"runtime_user": user, "node_bin": node}}
    owner = type("Owner", (), {})()
    owner.profile, owner.uid, owner.locked = profile, 0, ()
    owner._require_lock = lambda: None
    owner.read = lambda: {"phase": "draining", "previousCommit": COMMIT}
    reopened = []
    m.require_untouched_drain = lambda *_: None
    m.abandon_untouched_drain = lambda *_: reopened.append(True)
    initiator = m.read_initiator(evidence, False)
    check(len(initiator) > 2, "the request recorded its kernel ancestry")

    def drain():
        m.wait_managed_drain(owner, budget_seconds=6, poll_seconds=1, initiator=initiator, initiator_seconds=20)

    try:
        drain()
        raise AssertionError("drain proceeded with someone else's Run live")
    except m.DeploymentDeferred:
        pass
    check(reopened == [True], "someone else's Run defers the rollout")
    check(alive(initiator_pid) and alive(other_pid), "deferral stops neither Run")
    check(len(query("SELECT 1 FROM bridge_runs WHERE status = 'running'")) == 2, "both Runs are still running")
    (evidence / f"release-{other_pid}").touch()
    wait_for(lambda: client.replies.get(other_turn), 90, "unrelated Run completes")
    check("error" not in client.replies[other_turn], "unrelated Run completed normally")

    # A console caller, not descended from the provider, is nobody's Run.
    status, value = m.managed_idle_readback(owner, COMMIT, identities=False, timeout=30,
                                            initiator=m.calling_process_chain())
    check((status, value) == (75, {"state": "deferred_busy"}), "an unrelated caller cannot claim the Run")

    started = time.monotonic()
    drain()
    check(time.monotonic() - started >= 18, "the initiating Run is waited for until the bound")
    check(alive(initiator_pid), "it is still live when the bound expires")
    check(len(reopened) == 1, "the requester does not reopen admission")

    artifact = BASE / "artifact"
    artifact.mkdir(mode=0o700)
    helper = str(release / "scripts/rollout-agent-bridge.sh")
    restore = str(release / "scripts/rollout-restore.py")
    modes = str(artifact / "sqlite-modes.json")

    def shell(function: str, *arguments: str, **options) -> None:
        subprocess.run(["bash", "-c", f'set -Eeuo pipefail; source "$1"; shift; {function} "$@"', "bash", helper, *arguments],
                       check=True, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, timeout=180, **options)

    shell("managed_stop_and_contain", str(artifact), restore, modes, "", "containment-evidence.json",
          "2", WORKER, CLIENT, str(database))
    check(not alive(initiator_pid), "containment stopped the initiating Run")
    check(property_of(UNRELATED, "ActiveState") == "active" and property_of(UNRELATED, "MainPID") == unrelated_pid,
          "an unrelated service is untouched")
    descriptors = (os.open("/dev/null", os.O_RDONLY), os.open("/dev/null", os.O_RDONLY))
    shell("managed_offline_database_phase", "migrate", str(artifact), str(release), restore, modes, user, node,
          str(descriptors[0]), str(descriptors[1]), "1", str(database),
          *m.managed_db_args({"roles": [{"path": str(database), "role": "interactive"}],
                              "resolvingUnits": {str(database): [WORKER]}}), pass_fds=descriptors)
    subprocess.run([restore, "--unfence", modes, str(database)], check=True)
    check(query(f"SELECT status, error FROM bridge_runs WHERE run_id = '{origin}'")
          == [("failed", "interrupted_by_controlled_rollout")], "the Run is reconciled as interrupted")

    subprocess.run(["systemctl", "start", WORKER], check=True)
    wait_for(lambda: lines(evidence / "successors.log"), 180, "a successor runs after the restart")
    successor = json.loads(lines(evidence / "successors.log")[0])
    check(successor["verifyOnly"] and successor["noReplay"], "it is told to verify, not to replay")
    wait_for(lambda: query(f"SELECT 1 FROM bridge_runs WHERE run_id = '{successor['runId']}' AND status = 'done'"),
             60, "successor settles")
    time.sleep(45)
    check(len(lines(evidence / "successors.log")) == 1, "exactly one successor ran")
    check(len(query("SELECT 1 FROM bridge_runs")) == 3, "no other Run was created")
    check(lines(evidence / "installs.log") == ["requested"], "the install was requested once")


if __name__ == "__main__":
    if sys.argv[1:2] == ["request"]:
        request(Path(sys.argv[2]))
    else:
        try:
            main()
        finally:
            if os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted":
                subprocess.run(["journalctl", "--no-pager", "-u", WORKER, "-u", CLIENT, "-n", "80"])
