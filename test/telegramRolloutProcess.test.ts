import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { openDb } from "../src/db.js";
import { admitInteractivePolledUpdate } from "../src/telegramPollAdmission.js";
import type { TelegramUpdate } from "../src/types.js";
import { managedRolloutGateFixture } from "./support/managedRolloutGateFixture.js";

const update = (id: number, document = false) => ({
  update_id: id,
  message: { message_id: id, chat: { id: 100, type: "private" }, from: { id: 42, first_name: "Fixture" },
    ...(document ? { caption: "inspect fixture", document: { file_id: "held-file", file_name: "fixture.txt", file_size: 4 } } : { text: "hello" }) },
}) as TelegramUpdate;

it("Telegram native entrypoint stays alive with received work during a closed rollout and resumes it once after reopening", async () => {
  const root = mkdtempSync(join(tmpdir(), "telegram-rollout-"));
  const dbPath = join(root, "bridge.sqlite");
  const marker = join(root, "poll");
  const incoming = join(root, "incoming.json");
  const held = join(root, "held");
  const release = join(root, "release");
  const providerStarted = join(root, "provider-started");
  const providerRelease = join(root, "provider-release");
  const gate = managedRolloutGateFixture(root);
  const fetchPreload = join(root, "telegram-fetch.cjs");
  writeFileSync(fetchPreload, `
const fs=require("node:fs");
const marker=${JSON.stringify(marker)}, incoming=${JSON.stringify(incoming)}, held=${JSON.stringify(held)}, release=${JSON.stringify(release)};
const json=result=>new Response(JSON.stringify({ok:true,result}), {headers:{"content-type":"application/json"}});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
global.fetch=async function(url,options){
 const path=String(url);
 if(path.includes("/getUpdates")){
   fs.writeFileSync(marker,"poll");
   await delay(25);
   const value=fs.existsSync(incoming)?JSON.parse(fs.readFileSync(incoming,"utf8")):null;
   const offset=JSON.parse(options.body||"{}").offset||0;
   return json(value&&value.update_id>=offset?[value]:[]);
 }
 if(path.includes("/getFile?")){
   fs.writeFileSync(held,"held");
   while(!fs.existsSync(release)) await delay(20);
   return json({file_path:"fixture.txt"});
 }
 if(path.includes("/file/bot")) return new Response("test");
 if(path.includes("/getMe")) return json({id:1,username:"fixturebot",is_bot:true});
 if(path.includes("/sendMessage")) return json({message_id:1,chat:{id:100}});
 return json(true);
};
`);
  const bootstrap = spawnSync(process.execPath, ["--import", "tsx", "scripts/rollout-db.ts", "bootstrap", "--db", dbPath, "--role", "interactive", "--confirm-new-role", dbPath], { cwd: process.cwd(), encoding: "utf8" });
  expect(bootstrap.status, bootstrap.stderr).toBe(0);
  const db = openDb(dbPath);
  const first = admitInteractivePolledUpdate(db, "codex", update(1)).receipt;
  db.close();
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "auth.json"), "{}");
  const child = spawn(process.execPath, ["--import", "tsx", "src/index-interactive.ts"], { cwd: process.cwd(), env: {
    ...process.env, NODE_ENV: "test", HOME: root, BRIDGE_PROJECT_DIR: root, BRIDGE_ENV_FILE: join(root, "missing"),
    DB_PATH: dbPath, TELEGRAM_BOT_TOKEN_INTERACTIVE: "fixture-token", TELEGRAM_ALLOWED_USER_IDS: "42",
    INTERACTIVE_CLI_CHAIN: "codex", CODEX_ACP_COMMAND: process.execPath,
    CODEX_ACP_ARGS: "--import " + join(process.cwd(), "node_modules/tsx/dist/loader.mjs") + " " + join(process.cwd(), "test/support/fakeAcpAgent.ts"),
    FAKE_ACP_REPORT_OUTCOME: "handler", FAKE_ACP_STORE: join(root, "provider.json"),
    FAKE_ACP_STARTED_FILE: providerStarted, FAKE_ACP_RELEASE_FILE: providerRelease,
    NODE_OPTIONS: `--require=${gate.preload} --require=${fetchPreload}`,
  }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", chunk => { output += chunk; }); child.stderr?.on("data", chunk => { output += chunk; });
  const exited = new Promise(resolve => child.once("exit", resolve));
  function read<T>(sql: string, ...args: unknown[]): T {
    const observer = new Database(dbPath, { readonly: true });
    try { return observer.prepare(sql).get(...args) as T; } finally { observer.close(); }
  }
  const status = (id: number) => read<{ status: string }>("SELECT status FROM event_receipts WHERE id = ?", id)?.status;
  const runCount = () => read<{ n: number }>("SELECT COUNT(*) AS n FROM bridge_runs").n;
  async function waitFor(fn: () => boolean, label: string, timeout = 20_000) {
    const deadline = Date.now() + timeout;
    while (!fn() && child.exitCode === null && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    expect(fn(), label + ": " + output).toBe(true);
  }
  try {
    await waitFor(() => output.includes("starting polling"), "entrypoint startup");
    await new Promise(r => setTimeout(r, 250));
    expect(child.exitCode, output).toBeNull();
    expect(status(first.id)).toBe("received");
    expect(runCount()).toBe(0);
    expect(existsSync(marker)).toBe(false);
    gate.publish("accepted");
    await waitFor(() => status(first.id) === "completed", "first retained receipt completed");
    expect(runCount()).toBe(1);
    const pid = child.pid;
    writeFileSync(incoming, JSON.stringify(update(2, true)));
    await waitFor(() => existsSync(held), "second receipt held after claim, before provider");
    const second = read<{ id: number; status: string }>("SELECT id,status FROM event_receipts WHERE idempotency_key = 'telegram:interactive:2'");
    expect(second.status).toBe("dispatching");
    // Independent process, same DB, gate open: only the original exact receipt
    // claimant may proceed. The rival cannot claim a live dispatch.
    const rival = spawnSync(process.execPath, ["--import", "tsx", "-e", `
      import {openDb} from "./src/db.ts";
      const db = openDb(process.argv[1]); console.log(db.claimEventReceiptDispatch(Number(process.argv[2]))); db.close();
    `, dbPath, String(second.id)], { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--require=${gate.preload}` } });
    expect(rival.status, rival.stderr).toBe(0);
    expect(rival.stdout.trim()).toBe("false");
    gate.publish("verifying");
    writeFileSync(release, "release");
    await waitFor(() => status(second.id) === "received", "original dispatch joined and retained");
    expect(runCount()).toBe(1);
    gate.publish("accepted");
    await waitFor(() => status(second.id) === "completed", "reopened receipt completed exactly once");
    expect(runCount()).toBe(2);
    // A Run admitted before closure is not a new admission: let its exact
    // provider settle the already-authorized outcome while the gate is closed.
    const third = update(3);
    third.message!.text = "WAIT_FOR_RELEASE";
    writeFileSync(incoming, JSON.stringify(third));
    await waitFor(() => existsSync(providerStarted), "third provider already admitted");
    const thirdReceipt = read<{ id: number; status: string }>("SELECT id,status FROM event_receipts WHERE idempotency_key = 'telegram:interactive:3'");
    expect(thirdReceipt.status).toBe("run_created");
    gate.publish("verifying");
    writeFileSync(providerRelease, "release");
    await waitFor(() => status(thirdReceipt.id) === "completed", "already admitted Run settled while closed");
    expect(runCount()).toBe(3);
    expect(child.pid).toBe(pid);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    if (child.exitCode === null) { child.kill("SIGKILL"); await exited; }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
