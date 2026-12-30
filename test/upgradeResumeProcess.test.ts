/**
 * Real messaging services stopped mid-Run by an upgrade. The database steps are
 * the commands both installers run, in their order: arm, reconcile, checkpoint,
 * backup, migrate, and on failure restore.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { FakeSlackServer } from "./support/fakeSlackServer.js";
import { managedRolloutGateFixture } from "./support/managedRolloutGateFixture.js";

type Surface = "telegram" | "discord" | "slack";
type Crash = "none" | "after-arm" | "after-settle" | "after-backup";

const loader = join(process.cwd(), "node_modules/tsx/dist/loader.mjs");
const agent = `--import ${loader} ${join(process.cwd(), "test/support/fakeAcpAgent.ts")}`;
const PROMPT = "WAIT_FOR_RELEASE and then tidy the fixture";

/** Each wire stand-in delivers the one user message once, ever. */
function wire(root: string, surface: "telegram" | "discord"): string {
  const path = join(root, "wire.cjs"), sent = join(root, "sent");
  writeFileSync(path, surface === "telegram" ? `
const fs=require("node:fs");
const json=result=>new Response(JSON.stringify({ok:true,result}),{headers:{"content-type":"application/json"}});
global.fetch=async (url)=>{const p=String(url);
 if(p.includes("/getUpdates")){await new Promise(r=>setTimeout(r,50));
  if(fs.existsSync(${JSON.stringify(sent)}))return json([]);
  fs.writeFileSync(${JSON.stringify(sent)},"1");
  return json([{update_id:1,message:{message_id:1,chat:{id:100,type:"private"},from:{id:42,first_name:"Fixture"},text:${JSON.stringify(PROMPT)}}}]);}
 if(p.includes("/getMe"))return json({id:1,username:"fixturebot",is_bot:true});
 if(p.includes("/sendMessage"))return json({message_id:2,chat:{id:100}});
 return json(true);};
` : `
const fs=require("node:fs");
class Wire{static OPEN=1;readyState=1;listeners=new Map();
 constructor(){setTimeout(()=>this.emit("message",{data:JSON.stringify({op:10,d:{heartbeat_interval:300000}})}),0);}
 addEventListener(n,f){const r=this.listeners.get(n)||[];r.push(f);this.listeners.set(n,r);}
 emit(n,d){for(const f of this.listeners.get(n)||[])f(d);}
 send(t){const f=JSON.parse(t);
  if(f.op===1)this.emit("message",{data:JSON.stringify({op:11})});
  if(f.op!==2)return;
  this.emit("message",{data:JSON.stringify({op:0,t:"READY",s:1,d:{session_id:"fixture",resume_gateway_url:"wss://fixture.invalid"}})});
  if(fs.existsSync(${JSON.stringify(sent)}))return;
  fs.writeFileSync(${JSON.stringify(sent)},"1");
  setTimeout(()=>this.emit("message",{data:JSON.stringify({op:0,t:"MESSAGE_CREATE",s:2,d:{id:"m1",channel_id:"100",author:{id:"42",username:"fixture"},content:${JSON.stringify(PROMPT)}}})}),200);}
 close(){this.readyState=3;this.emit("close",{code:1000,reason:"fixture"});}}
global.WebSocket=Wire;
global.fetch=async (url,options)=>new Response(JSON.stringify((options?.method||"GET")==="GET"?[]:{id:"fixture",channel_id:"100"}),{headers:{"content-type":"application/json"}});
`);
  return path;
}

async function upgradeMidRun(surface: Surface, outcome: "success" | "rollback", crash: Crash): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `upgrade-resume-${surface}-`));
  const dbPath = join(root, "bridge.sqlite"), started = join(root, "started"), release = join(root, "release");
  const prompts = join(root, "prompts.jsonl"), role = surface === "slack" ? "slack" : "interactive";
  const gate = managedRolloutGateFixture(root, "accepted");
  const slack = surface === "slack" ? new FakeSlackServer({}) : null;
  const slackUrl = slack ? await slack.start() : "";
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "auth.json"), "{}");

  const rolloutDb = (command: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/rollout-db.ts", command,
      "--db", dbPath, "--database-role", `${dbPath}=${role}`, ...args],
    { encoding: "utf8", env: { ...process.env, HOME: root, NODE_OPTIONS: `--require=${gate.preload}` } });
    expect(result.status, `${command}: ${result.stdout}${result.stderr}`).toBe(0);
    return result.stdout;
  };
  const boot = spawnSync(process.execPath, ["--import", "tsx", "scripts/rollout-db.ts", "bootstrap", "--db", dbPath,
    "--role", role, "--confirm-new-role", dbPath], { encoding: "utf8", env: { ...process.env, HOME: root } });
  expect(boot.status, boot.stderr).toBe(0);

  let output = "";
  let child: ChildProcess | undefined;
  let exited: Promise<unknown> = Promise.resolve();
  const preload = slack ? "" : ` --require=${wire(root, surface as "telegram" | "discord")}`;
  if (slack) for (const [name, token] of [["bot", "xoxb-1111-fixture"], ["app", "xapp-1-fixture"]]) {
    writeFileSync(join(root, name), `${token}\n`, { mode: 0o600 });
  }
  const start = () => {
    const entry = surface === "telegram" ? "src/index-interactive.ts" : `src/index-${surface}-interactive.ts`;
    child = spawn(process.execPath, ["--import", "tsx", entry], { stdio: ["ignore", "pipe", "pipe"], env: {
      ...process.env, NODE_ENV: "test", HOME: root, BRIDGE_PROJECT_DIR: root, BRIDGE_ENV_FILE: join(root, "missing"),
      DB_PATH: dbPath, AGENT_BRIDGE_INSTALLATION_ID: "", INTERACTIVE_CLI_CHAIN: "codex", BRIDGE_EXECUTION_MODE: "safe",
      TELEGRAM_BOT_TOKEN_INTERACTIVE: "fixture", TELEGRAM_ALLOWED_USER_IDS: "42",
      DISCORD_BOT_TOKEN: "fixture", DISCORD_APPLICATION_ID: "fixture", DISCORD_ALLOWED_USER_IDS: "42",
      SLACK_BOT_TOKEN_FILE: join(root, "bot"), SLACK_APP_TOKEN_FILE: join(root, "app"), SLACK_BOT_TOKEN: "", SLACK_APP_TOKEN: "",
      SLACK_ALLOWED_USER_IDS: "U0ALLOWED", SLACK_STATUS_FILE: join(root, "status.json"), SLACK_API_URL: slackUrl,
      CODEX_ACP_COMMAND: process.execPath, CODEX_ACP_ARGS: agent, FAKE_ACP_REPORT_OUTCOME: "handler",
      FAKE_ACP_STORE: join(root, "provider.json"), FAKE_ACP_STARTED_FILE: started, FAKE_ACP_RELEASE_FILE: release,
      FAKE_ACP_EXECUTION_LOG: prompts, NODE_OPTIONS: `--require=${gate.preload}${preload}`,
    } });
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    exited = new Promise((resolve) => child!.once("exit", resolve));
  };
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child!.kill("SIGKILL"), 15_000);
    await exited;
    clearTimeout(timer);
  };
  const query = <T>(sql: string): T[] => {
    const db = new Database(dbPath, { readonly: true });
    try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
  };
  const runs = () => query<{ status: string; outcome_status: string | null; error: string | null }>(
    "SELECT status, outcome_status, error FROM bridge_runs ORDER BY started_at, rowid");
  const wakes = () => query<{ value: string }>("SELECT value FROM settings WHERE key LIKE 'run-continuation:v1:%'")
    .map((row) => JSON.parse(row.value) as { state: string });
  const prompted = () => (existsSync(prompts) ? readFileSync(prompts, "utf8").split("\n").filter(Boolean) : []);
  const waitFor = async (ready: () => boolean, label: string, timeout = 40_000) => {
    const deadline = Date.now() + timeout;
    while (!ready() && child!.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(ready(), `${label}: ${output}\n${JSON.stringify(runs())}\n${JSON.stringify(wakes())}`).toBe(true);
  };

  try {
    start();
    if (slack) {
      await waitFor(() => slack.connected && output.includes("native receipt recovery ready"), "Slack connected");
      slack.push({ type: "message", channel_type: "im", channel: "D0DM", user: "U0ALLOWED", text: PROMPT, ts: "1800000100.000100" });
    }
    await waitFor(() => existsSync(started) && runs()[0]?.status === "running", `Run in flight ${slack ? JSON.stringify([slack.posted, query("SELECT status, error_class, payload_json FROM event_receipts")]) : ""}`);

    // The door closes first, then the real service is stopped.
    gate.publish("draining");
    await stop();
    expect(runs(), output).toEqual([{ status: "running", outcome_status: null, error: null }]);

    const armAndSettle = () => {
      rolloutDb("arm");
      if (crash === "after-arm") rolloutDb("arm"); // recovery records it again before settling
      rolloutDb("reconcile", "--reason", "interrupted_by_controlled_rollout");
    };
    armAndSettle();
    if (crash === "after-settle") armAndSettle();
    rolloutDb("checkpoint");
    const backup = join(root, "backup.sqlite");
    copyFileSync(dbPath, backup);
    if (crash === "after-backup") armAndSettle();
    rolloutDb("migrate");
    if (outcome === "rollback") {
      // Whatever the failed candidate did to the database is discarded.
      const db = new Database(dbPath);
      db.prepare("DELETE FROM settings WHERE key LIKE 'run-continuation:v1:%'").run();
      db.close();
      for (const suffix of ["-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
      copyFileSync(backup, dbPath);
    }
    expect(wakes().map((wake) => wake.state)).toEqual(["pending"]);

    writeFileSync(release, "release");
    gate.publish("accepted");
    start();
    await waitFor(() => runs()[1]?.status === "done" && wakes()[0]?.state === "completed", "resumed once");
    // A second restart finds nothing left to resume or replay.
    await stop();
    start();
    await new Promise((r) => setTimeout(r, 3_000));
    expect(runs().map((run) => run.status), output).toEqual(["failed", "done"]);
    expect(runs()[0].error).toBe("interrupted_by_controlled_rollout");
    expect(prompted()).toHaveLength(2);
    expect(prompted()[1]).toContain("Inspect");
    expect(prompted().filter((text) => text.includes(PROMPT)), prompted()[1]).toHaveLength(1);
  } finally {
    await stop();
    await slack?.stop();
    appendFileSync(release, "");
    rmSync(root, { recursive: true, force: true });
  }
}

it.each<[Surface, "success" | "rollback", Crash]>([
  ["telegram", "success", "none"],
  ["telegram", "rollback", "after-backup"],
  ["discord", "success", "after-arm"],
  ["discord", "rollback", "none"],
  ["slack", "success", "after-settle"],
  ["slack", "rollback", "none"],
])("a %s service stopped mid-Run resumes exactly once: %s, crash %s", upgradeMidRun, 120_000);
