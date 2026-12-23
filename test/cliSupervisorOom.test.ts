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
