import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("waits for supervised termination before the Telegram runtime exits its poll", async () => {
  const root = mkdtempSync(join(tmpdir(), "telegram-shutdown-"));
  const db = join(root, "bridge.sqlite");
  const denied = join(root, "denied");
  const started = join(root, "child.pid");
  const preload = join(root, "preload.cjs");
  const bootstrap = spawnSync(process.execPath, ["--import", "tsx", "scripts/rollout-db.ts", "bootstrap", "--db", db, "--role", "interactive", "--confirm-new-role", db], { cwd: process.cwd(), encoding: "utf8" });
  expect(bootstrap.status, bootstrap.stderr).toBe(0);
  writeFileSync(denied, "1");
  writeFileSync(preload, `const fs=require('node:fs'),cp=require('node:child_process');
const denied=${JSON.stringify(denied)},started=${JSON.stringify(started)},kill=process.kill.bind(process),childKill=cp.ChildProcess.prototype.kill;
process.kill=function(pid,sig){if(pid<0 && fs.existsSync(denied))throw Object.assign(new Error('denied'),{code:'EPERM'});return kill(pid,sig)};
cp.ChildProcess.prototype.kill=function(sig){if(this.pid && fs.existsSync(denied)){this.emit('error',Object.assign(new Error('denied'),{code:'EPERM'}));return false}return childKill.call(this,sig)};
let launched=false;
global.fetch=async function(url,options){
 if(String(url).includes('/getUpdates')){
  if(!launched){launched=true;setTimeout(async()=>{const cli=await import(${JSON.stringify(`file://${process.cwd()}/src/cli.ts`)});void cli.runCliAsync(process.execPath,['-e',\`require('node:fs').writeFileSync(\${JSON.stringify(started)},String(process.pid));setInterval(()=>{},1000)\`],${JSON.stringify(root)},{chatId:'telegram-test',eventContext:{runId:'telegram-test-run',bot:'codex',chatId:'telegram-test'}}).catch(()=>{});},0)}
  return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));
 }
 return {ok:true,status:200,json:async()=>({ok:true,result:[]})};
};`);
  const child = spawn(process.execPath, ["--import", "tsx", "src/index-interactive.ts"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", HOME: root, BRIDGE_PROJECT_DIR: root, BRIDGE_ENV_FILE: join(root, "missing"), DB_PATH: db, TELEGRAM_BOT_TOKEN_INTERACTIVE: "test-token", TELEGRAM_ALLOWED_USER_IDS: "42", INTERACTIVE_CLI_CHAIN: "codex", NODE_OPTIONS: `--require=${preload}`, AGENT_BRIDGE_KILL_GRACE_MS: "100" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout?.on("data", (data) => { output += data; }); child.stderr?.on("data", (data) => { output += data; });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  let provider = 0;
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(started) && child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(started), output).toBe(true);
    provider = Number(readFileSync(started, "utf8"));
    child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(child.exitCode).toBeNull();
    rmSync(denied);
    await expect(Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error(`shutdown did not finish: ${output}`)), 8000))])).resolves.toBe(0);
    expect(() => process.kill(provider, 0)).toThrow();
  } finally {
    rmSync(denied, { force: true });
    if (child.exitCode === null) child.kill("SIGKILL");
    if (provider) { try { process.kill(-provider, "SIGKILL"); } catch { /* gone */ } }
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
