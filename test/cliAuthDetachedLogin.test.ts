import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSupervisedStdioSession } from "../src/cliSupervisor.js";
import { containRunProcesses } from "../src/runOwnedProcesses.js";

// The shipped recipe text is the subject: it runs as a tool of a real supervised
// Run, with fake provider binaries and no credential material.
const skill = readFileSync(join(import.meta.dirname, "../skills/cli-auth-telegram/SKILL.md"), "utf8");
const recipe = (heading: string): string => {
  const section = skill.slice(skill.indexOf(`### ${heading}`));
  return [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]).find((block) => /setsid/i.test(block))!;
};
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const alive = (pid: number) => { try { return !readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].startsWith("Z"); } catch { return false; } };

function fixture(provider: "claude" | "codex" | "grok", seconds: number, delayDetach = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "detached-login-")));
  const bin = join(root, "bin"); const home = join(root, "home"); const login = join(root, "login.pid");
  mkdirSync(bin); mkdirSync(home);
  cleanups.push(() => { try { process.kill(Number(readFileSync(login, "utf8")), "SIGKILL"); } catch { /* gone */ } rmSync(root, { recursive: true, force: true }); });
  // It hides its environment and ignores SIGTERM: the hardest supported login to keep and to expire.
  writeFileSync(join(bin, provider), `#!/usr/bin/env python3
import ctypes,os,signal,sys,time
signal.signal(signal.SIGTERM,signal.SIG_IGN)
ctypes.CDLL(None).prctl(4,0,0,0,0)
open(${JSON.stringify(login)},'w').write(str(os.getpid()))
print('https://login.invalid/device '+' '.join(sys.argv[1:]),flush=True)
while not os.path.exists(${JSON.stringify(join(root, "approved"))}): time.sleep(0.02)
`);
  chmodSync(join(bin, provider), 0o755);
  if (delayDetach) {
    writeFileSync(join(bin, "prlimit"), "#!/bin/sh\n/bin/sleep 0.5\nexec /usr/bin/prlimit \"$@\"\n", { mode: 0o755 });
  }
  const script = recipe(provider === "claude" ? "Claude" : "Detached device login").replace("LOGIN_NAME=grok", `LOGIN_NAME=${provider}`);
  expect(script).toContain(" 900 ");
  const runtime = join(home, ".agent-bridge/runtime", `${provider}-auth`);
  if (delayDetach) {
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, `${provider}-auth.pid`), "2147483647\n");
    if (provider === "claude") writeFileSync(join(runtime, "claude-auth.session.pid"), "2147483647\n");
  }
  return {
    files: () => ["log", "pid", "pipe", "session.pid"].map((name) => join(runtime, `${provider}-auth.${name}`)).filter(existsSync),
    loginPid: () => Number(readFileSync(login, "utf8")), started: () => existsSync(login),
    log: () => readFileSync(join(runtime, `${provider}-auth.log`), "utf8"),
    approve: () => writeFileSync(join(root, "approved"), ""),
    /** The production provider boundary: its end also kills the provider's process group. */
    run: (runId: string) => runSupervisedStdioSession("bash", ["-c", script.replace(" 900 ", ` ${seconds} `).replace("--kill-after=5s", "--kill-after=1s")], root, {
      contextEnv: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
      eventContext: { runId, bot: "codex", chatId: "1", chatKey: "1", acquisitionId: `a-${runId}` },
    }, async (io) => {
      let stderr = "";
      io.stderr.on("data", (chunk) => { stderr += chunk; });
      io.stdout.resume();
      await Promise.all([io.stdout, io.stderr].map((stream) => new Promise((resolve) => stream.once("end", resolve))));
      return stderr;
    }),
  };
}

describe.each(["claude", "codex", "grok"] as const)("detached %s login", (provider) => {
  it("outlives its completed and contained Run, refuses a second attempt, and finishes on approval", async () => {
    const login = fixture(provider, 60); const runId = `login-${provider}-${Date.now()}`;
    await login.run(runId);
    await vi.waitFor(() => expect(login.started() && login.log()).toContain("https://login.invalid/device"), { timeout: 5_000 });
    await containRunProcesses(runId);
    expect(alive(login.loginPid())).toBe(true);
    await expect(login.run(`${runId}-second`)).resolves.toMatch(/already running/);
    const pid = login.loginPid();
    expect(alive(pid)).toBe(true);
    login.approve();
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
    // Claude's attempt files belong to the agent that relays the code; a device login cleans up itself.
    if (provider !== "claude") await vi.waitFor(() => expect(login.files()).toEqual([]), { timeout: 5_000 });
  }, 20_000);

  it("expires by itself after the Run has ended and removes its files, even if the login ignores SIGTERM", async () => {
    const login = fixture(provider, 2); const runId = `expiry-${provider}-${Date.now()}`;
    await login.run(runId);
    await vi.waitFor(() => expect(login.started()).toBe(true), { timeout: 5_000 });
    await containRunProcesses(runId);
    const pid = login.loginPid();
    expect(alive(pid)).toBe(true);
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 8_000 });
    await vi.waitFor(() => expect(login.files()).toEqual([]), { timeout: 3_000 });
  }, 20_000);
});

it.each(["claude", "codex", "grok"] as const)("waits for %s login to leave Run ownership before the starting Run ends", async (provider) => {
  const login = fixture(provider, 60, true); const runId = `detach-race-${provider}-${Date.now()}`;
  await login.run(runId);
  await containRunProcesses(runId);
  await vi.waitFor(() => expect(login.started()).toBe(true), { timeout: 5000 });
  const pid = login.loginPid();
  expect(alive(pid)).toBe(true);
  login.approve();
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
}, 15000);
