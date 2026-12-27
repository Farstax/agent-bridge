import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { abortCliProcessAndWait, runSupervisedProcess, runSupervisedStdioSession } from "../src/cliSupervisor.js";
import { toUserMessage } from "../src/cli.js";
import { buildAcpFailureDiagnosticEvent } from "../src/providers/acpFailureDiagnostic.js";
import type { BridgeEvent } from "../src/events/types.js";

const fixture = vi.hoisted(() => ({ eventsFile: "", cgroup: "/fixture" }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (args[0] === "/proc/self/cgroup") return "0::" + fixture.cgroup + "\n";
      return (actual.readFileSync as any)(...args);
    },
    openSync: (path: Parameters<typeof actual.openSync>[0], ...args: any[]) =>
      (actual.openSync as any)(path === "/sys/fs/cgroup/fixture/memory.events" ? fixture.eventsFile : path, ...args),
  };
});

let root: string;
function setup() {
  root = mkdtempSync(join(tmpdir(), "bridge-oom-"));
  fixture.eventsFile = join(root, "memory.events");
  writeFileSync(fixture.eventsFile, "oom 0\noom_kill 4\n");
}
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); fixture.cgroup = "/fixture"; });
const command = "process.stdout.write('ready');setTimeout(()=>process.kill(process.pid,'SIGKILL'),150)";
const update = (mode: string) => {
  if (mode === "increment") writeFileSync(fixture.eventsFile, "oom 1\noom_kill 5\n");
  if (mode === "counter reset") writeFileSync(fixture.eventsFile, "oom 0\noom_kill 0\n");
  if (mode === "bad counter") writeFileSync(fixture.eventsFile, "oom_kill unknown\n");
  if (mode === "attempt only") writeFileSync(fixture.eventsFile, "oom 1\noom_kill 4\n");
  if (mode === "replaced") {
    renameSync(fixture.eventsFile, fixture.eventsFile + ".old");
    writeFileSync(fixture.eventsFile, "oom 1\noom_kill 100\n");
  }
  if (mode === "unavailable") renameSync(fixture.eventsFile, fixture.eventsFile + ".old");
  if (mode === "different group") fixture.cgroup = "/different";
};
describe("shared supervisor OOM evidence", () => {
  it.each(["increment", "attempt only", "replaced", "unavailable", "different group", "no delta", "counter reset", "bad counter"])(
    "labels an unexpected CLI SIGKILL only as possible OOM on a same-counter increment (%s)", async mode => {
      setup();
      const events: BridgeEvent[] = [];
      const sibling = mode === "increment" ? runSupervisedProcess(process.execPath,
        ["-e", "setTimeout(()=>process.stdout.write('sibling done'),300)"], root, { bypassWorkspaceLock: true }) : null;
      const error = await runSupervisedProcess(process.execPath, ["-e", command], root,
        { bypassWorkspaceLock: true, eventContext: { runId: "oom-run", bot: "codex", chatId: "test" },
          onEvent: event => events.push(event) }, () => update(mode)).catch(e => e as Error);
      expect(error).toBeInstanceOf(Error);
      if (mode === "increment") {
        expect(error).toMatchObject({ oomKillDelta: 1, message: expect.stringContaining("CLI killed by signal SIGKILL") });
        expect(toUserMessage(error as Error)).toMatch(/Possible out-of-memory kill/);
        expect(events.find(e => e.type === "run.failed")).toMatchObject({ category: "possible_oom", error: expect.stringContaining("victim unconfirmed") });
        await expect(sibling).resolves.toEqual({ stdout: "sibling done" });
      } else {
        expect(error).toMatchObject({ message: expect.stringContaining("CLI killed by signal SIGKILL") });
        expect(events.find(e => e.type === "run.failed")).toMatchObject({ category: "cli" });
      }
    });
  it("does not turn an explicit Stop into an OOM failure even when the shared counter changes", async () => {
    setup();
    const events: BridgeEvent[] = [];
    let abort: Promise<boolean> | undefined;
    const execution = runSupervisedProcess(process.execPath,
      ["-e", "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"], root,
      { bypassWorkspaceLock: true, chatId: "stop-oom", eventContext: { runId: "stop-oom", bot: "codex", chatId: "test" },
        onEvent: e => events.push(e) }, () => {
        update("increment");
        abort = abortCliProcessAndWait("stop-oom", 25);
      });
    await execution;
    await abort;
    expect(events.find(e => e.type === "run.cancelled")).toBeDefined();
    expect(events.find(e => e.type === "run.failed")).toBeUndefined();
  });
  it("preserves possible OOM evidence on the ACP stdio close path", async () => {
    setup();
    const error = await runSupervisedStdioSession(process.execPath, ["-e", command], root, { bypassWorkspaceLock: true }, async io => {
      io.stdout.once("data", () => update("increment"));
      await new Promise<void>((_, reject) => io.stdout.once("end", () => reject(new Error("ACP connection closed"))));
    }).catch(e => e as Error);
    expect(error).toMatchObject({ oomKillDelta: 1, message: "ACP connection closed" });
    const context = { runId: "acp-run", bot: "codex" as const, chatId: "test", chatKey: "test" };
    expect(buildAcpFailureDiagnosticEvent("codex", error, context, {})).toMatchObject({
      errorName: "Error", hostOom: { kind: "possible_oom", oomKillDelta: 1 }, message: expect.stringContaining("victim unconfirmed"), classification: "unknown",
    });
    expect(toUserMessage(error as Error)).toContain("Possible out-of-memory kill");
  });
});

// Hosted qualification uses its existing opt-in real systemd runtime. Never
// allocate memory on the outer host; the probe independently checks the
// actual transient unit, limit, no swap and OOM group policy before allocation.
it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "observes a real bounded kernel OOM kill while a sibling supervised Run survives", async () => {
    const { execFileSync } = await import("node:child_process");
    const { randomUUID } = await import("node:crypto");
    const unit = "agent-bridge-oom-test-" + randomUUID();
    const limit = 256 * 1024 * 1024;
    const probe = `
      import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { tmpdir } from "node:os";
      import { runSupervisedProcess, possibleOomKill } from "./src/cliSupervisor.ts";
      const group = readFileSync("/proc/self/cgroup", "utf8").split("\\n").find(line => line.startsWith("0::"))?.slice(3);
      if (!group?.endsWith("/" + ${JSON.stringify(unit)} + ".service")) throw Error("probe is outside its transient unit");
      const read = name => readFileSync(join("/sys/fs/cgroup", group, name), "utf8").trim();
      if (read("memory.max") !== "${limit}" || read("memory.swap.max") !== "0" || read("memory.oom.group") !== "0")
        throw Error("probe has no exact memory containment");
      const fixture = mkdtempSync(join(tmpdir(), "oom-probe-"));
      const marker = join(fixture, "killed");
      let ready;
      const started = new Promise(resolve => { ready = resolve; });
      const sibling = runSupervisedProcess(process.execPath, ["-e",
        "process.stdout.write('ready');const timer=setInterval(()=>{if(require('fs').existsSync(process.argv[1])){clearInterval(timer);process.stdout.write(' sibling survived')}},25)", marker],
        process.cwd(), { bypassWorkspaceLock: true }, ready);
      await started;
      const events = [];
      const killed = await runSupervisedProcess(process.execPath, ["-e",
        "require('fs').writeFileSync('/proc/self/oom_score_adj','1000');const data=[];for(let i=0;i<64;i++)data.push(Buffer.alloc(8*1024*1024,1));"],
        process.cwd(), { bypassWorkspaceLock: true, eventContext: { runId: "oom", bot: "codex", chatId: "probe" }, onEvent: e => events.push(e) })
        .catch(error => error);
      writeFileSync(marker, "kill observed");
      const survived = await sibling;
      rmSync(fixture, { recursive: true, force: true });
      const evidence = possibleOomKill(killed);
      if (!evidence || killed.signal !== "SIGKILL" || !survived.stdout.includes("sibling survived") ||
          !events.some(event => event.type === "run.failed" && event.category === "possible_oom"))
        throw Error("bounded kernel kill or sibling survival was not observed");
      console.log("BOUNDED_OOM_PASS " + evidence.delta);
    `;
    const output = execFileSync("sudo", ["-n", "systemd-run", "--quiet", "--wait", "--pipe", "--collect",
      "--unit=" + unit, "--uid=" + process.getuid!(), "--working-directory=" + process.cwd(),
      "--property=MemoryMax=" + limit, "--property=MemorySwapMax=0", "--property=OOMPolicy=continue",
      "--property=RuntimeMaxSec=30s", "--property=PrivateTmp=true", process.execPath, "--import", "tsx", "--input-type=module", "-e", probe],
    { encoding: "utf8", timeout: 40_000, maxBuffer: 1024 * 1024 });
    expect(output).toMatch(/BOUNDED_OOM_PASS [1-9][0-9]*/);
  }, 45_000);


// #2045 isolated transport spike ONLY. This executes the actual compiled ACP
// server in legacy/absent-receipt mode on a disposable hosted runner. It does
// NOT introduce or prove a verifying-receipt admission path, and is not a
// production rollout command. A finite input must receive its reply before
// EOF closes the ACP stream.
it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "spike: observes root-owned read-only anonymous stdin and finite initialize through systemd-run", async () => {
    const { execFileSync, spawnSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync, symlinkSync, rmSync } = await import("node:fs");
    const { randomUUID } = await import("node:crypto");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { openDb } = await import("../src/db.js");
    const { PROTOCOL_VERSION } = await import("@agentclientprotocol/sdk/unstable");
    const root = mkdtempSync(join(tmpdir(), "private-acp-transport-spike-"));
    const dbPath = join(root, "interactive.sqlite");
    try {
      writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
      openDb(dbPath, { databaseRole: "interactive" }).close();
      // Compile real source, never use a test implementation of initialize.
      execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "--outDir", join(root, "dist"),
        "--declaration", "false", "--declarationMap", "false", "--sourceMap", "false"],
      { cwd: process.cwd(), timeout: 90_000, encoding: "utf8" });
      const entry = join(root, "dist/acpServer/stdio.js");
      const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} } }) + "\n";
      // Actual descriptor observed by the same Node process, before importing
      // the real compiled server. Test-only wrapper; no production branch.
      const guard = String.raw`
        import { fstatSync, readFileSync } from "node:fs";
        const s = fstatSync(0);
        const flags = /^flags:\s*([0-7]+)/m.exec(readFileSync("/proc/self/fdinfo/0","utf8"));
        const group = readFileSync("/proc/self/cgroup","utf8").split("\n").find(l => l.startsWith("0::"));
        if (!s.isFile() || s.uid !== 0 || (s.mode & 0o777) !== 0o600 || s.nlink !== 0 ||
            !flags || (parseInt(flags[1], 8) & 3) !== 0 ||
            group !== "0::/system.slice/" + process.env.SPIKE_UNIT) {
          console.error("PRIVATE_STDIN_REFUSED");
          process.exit(77);
        }
        console.error("PRIVATE_STDIN_OBSERVED");
        await import(process.env.SPIKE_ENTRY);
      `;
      const python = String.raw`
import json, os, re, subprocess, sys, tempfile
node, root, entry, uid, unit, guard, request, mode = sys.argv[1:]
if not re.fullmatch(r"agent-bridge-desk-acp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.service",unit):
    raise SystemExit("invalid fixture unit")
# Never touch or qualify an actual installed managed workspace.
if os.path.lexists("/etc/agent-bridge"):
    raise SystemExit("fixture requires an absent managed receipt parent")
command = ["/usr/bin/systemd-run","--quiet","--wait","--pipe","--collect",
    "--uid="+uid, "--unit="+unit, "--working-directory="+root,
    "--property=RuntimeMaxSec=30s","--property=TimeoutStopSec=5s",
    "--property=PrivateNetwork=yes",
    "--property=UnsetEnvironment=CODEX_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN GEMINI_API_KEY GOOGLE_API_KEY XAI_API_KEY GROK_CODE_XAI_API_KEY CURSOR_API_KEY CURSOR_AUTH_TOKEN OPENROUTER_API_KEY CREDENTIALS_DIRECTORY TELEGRAM_BOT_TOKEN_INTERACTIVE TELEGRAM_BOT_TOKEN_WORKER DISCORD_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN AGENT_BRIDGE_DESK_ROLLOUT_GENERATION",
    "--setenv=NODE_ENV=production","--setenv=HOME="+root,
    "--setenv=BRIDGE_PROJECT_DIR="+root,"--setenv=BRIDGE_ACP_WORKSPACE_ROOT="+root,
    "--setenv=DB_PATH="+os.path.join(root,"interactive.sqlite"),
    "--setenv=AGENT_BRIDGE_INSTALLATION_ID=", "--setenv=SPIKE_UNIT="+unit,
    "--setenv=SPIKE_ENTRY="+entry, node,"--input-type=module","-e",guard]
try:
    if mode=="pipe":
        result=subprocess.run(command,input=request.encode(),capture_output=True,timeout=40)
    else:
        with tempfile.TemporaryFile() as f:
            os.fchmod(f.fileno(),0o600)
            if mode=="runtime-owner": os.fchown(f.fileno(),int(uid),-1)
            f.write(request.encode());f.flush();f.seek(0)
            # Child receives a new read-only open file description, not O_RDWR.
            fd=os.open("/proc/self/fd/"+str(f.fileno()),os.O_RDONLY|os.O_CLOEXEC)
            try: result=subprocess.run(command,stdin=fd,capture_output=True,timeout=40)
            finally: os.close(fd)
finally:
    # The exact generated fixture unit may already be collected; still stop
    # it on every failed/timed-out launch, never another unit.
    subprocess.run(["/usr/bin/systemctl","stop",unit],capture_output=True,timeout=10,check=False)
    if subprocess.run(["/usr/bin/systemctl","is-active","--quiet",unit],timeout=5,check=False).returncode==0:
        raise SystemExit("fixture unit still active after stop")
print(json.dumps({"status":result.returncode,"stdout":result.stdout.decode(),"stderr":result.stderr.decode()}))
      `;
      function launch(mode: "root-owner" | "runtime-owner" | "pipe") {
        const unit = "agent-bridge-desk-acp-" + randomUUID() + ".service";
        const result = spawnSync("sudo", ["-n", "/usr/bin/python3", "-c", python,
          process.execPath, root, entry, String(process.getuid!()), unit, guard, request, mode],
        { encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 });
        expect(result.status, JSON.stringify({ stdout: result.stdout, stderr: result.stderr, error: result.error?.message })).toBe(0);
        return JSON.parse(result.stdout) as { status: number; stdout: string; stderr: string };
      }
      const allowed = launch("root-owner");
      expect(allowed.stderr).toContain("PRIVATE_STDIN_OBSERVED");
      expect(allowed.status, JSON.stringify(allowed)).toBe(0);
      const response = JSON.parse(allowed.stdout.trim());
      expect(response).toMatchObject({ jsonrpc: "2.0", id: 1, result: {
        protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "agent-bridge" },
        agentCapabilities: { loadSession: true },
      } });
      for (const mode of ["runtime-owner", "pipe"] as const) {
        const refused = launch(mode);
        expect(refused.status, JSON.stringify(refused)).not.toBe(0);
        expect(refused.stderr).toContain("PRIVATE_STDIN_REFUSED");
        expect(refused.stdout).toBe("");
      }
      const readback = openDb(dbPath, { databaseRole: "interactive" });
      try {
        expect(readback.raw.prepare("SELECT count(*) AS n FROM bridge_runs").get()).toEqual({ n: 0 });
        expect(readback.raw.prepare("SELECT count(*) AS n FROM outward_acp_sessions").get()).toEqual({ n: 0 });
      } finally { readback.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 300_000);
