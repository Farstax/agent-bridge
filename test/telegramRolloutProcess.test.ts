import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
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
  const notifySocket = join(root, "notify.sock"), runSocket = join(root, "run.sock");
  const notifyStarted = join(root, "notify-started"), notifyRelease = join(root, "notify-release"), refusedSend = join(root, "refused-send");
  const runRequest = (key: string) => ({ requestId: key, idempotencyKey: `fixture:${key}`, scopeKey: "fixture", prompt: "hello", token: "fixture-ingress" });
  function run(key: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(runSocket); let body = "";
      socket.setEncoding("utf8"); socket.on("data", chunk => body += chunk);
      socket.once("error", reject); socket.once("end", () => resolve(JSON.parse(body)));
      socket.end(JSON.stringify(runRequest(key)));
    });
  }
  function notify(text: string) {
    const body = JSON.stringify({ text, recordInConversation: true });
    return new Promise<number>((resolve, reject) => {
      const req = httpRequest({ socketPath: notifySocket, path: "/notify", method: "POST", headers: { "content-length": Buffer.byteLength(body) } }, res => {
        res.resume(); res.once("end", () => resolve(res.statusCode!));
      });
      req.once("error", reject); req.end(body);
    });
  }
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
 if(path.includes("/sendMessage")) {
   const text=JSON.parse(options.body||"{}").text;
   if(text==="closed owner notification" || text==="body race") fs.writeFileSync(${JSON.stringify(refusedSend)}, "unexpected send");
   if(text==="held owner notification") {
     fs.writeFileSync(${JSON.stringify(notifyStarted)},"started");
     while(!fs.existsSync(${JSON.stringify(notifyRelease)})) await delay(20);
   }
   return json({message_id:1,chat:{id:100}});
 }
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
    BRIDGE_OWNER_NOTIFICATION_SOCKET: notifySocket, BRIDGE_RUN_INGRESS_SOCKET: runSocket, BRIDGE_RUN_INGRESS_TOKEN: "fixture-ingress",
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
    expect(await notify("closed owner notification")).toBe(503);
    expect(existsSync(refusedSend)).toBe(false);
    expect(await run("closed")).toEqual({ ok: false, error: "workspace_rollout_in_progress" });
    expect(runCount()).toBe(0);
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
    expect(read<{ n: number }>("SELECT COUNT(*) AS n FROM bridge_runs WHERE outcome_status = 'complete'").n).toBe(3);
    expect(child.pid).toBe(pid);
    gate.publish("accepted");
    expect(await notify("open owner notification")).toBe(202);
    // Connection/body began while accepted; the final pre-send check must use
    // the newly published gate, not a cached connection/startup decision.
    const raceBody = JSON.stringify({ text: "body race" });
    const race = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ socketPath: notifySocket, path: "/notify", method: "POST", headers: { "content-length": Buffer.byteLength(raceBody) } }, res => {
        res.resume(); res.once("end", () => resolve(res.statusCode!));
      });
      req.once("error", reject);
      req.write(raceBody.slice(0, -1), () => { gate.publish("verifying"); req.end(raceBody.slice(-1)); });
    });
    expect(race).toBe(503);
    expect(existsSync(refusedSend)).toBe(false);
    gate.publish("accepted");
    gate.closeAfterNextRunCreated();
    const refused = await run("race");
    expect(refused).toMatchObject({ ok: true, response: { status: "failed", errorClass: "rollout_in_progress" } });
    const refusedRun = refused.response.runId;
    expect(read<{ error: string }>("SELECT error FROM bridge_runs WHERE run_id = ?", refusedRun).error).toBe("workspace_rollout_in_progress");
    expect(await run("race")).toEqual({ ok: false, error: "workspace_rollout_in_progress" });
    gate.publish("accepted");
    expect(await run("race")).toEqual(refused);
    expect(runCount()).toBe(4);
    const reopened = await run("new-after-reopen");
    expect(reopened, output + JSON.stringify(reopened)).toMatchObject({ ok: true, response: { status: "done" } });
    expect(read<{ outcome_status: string | null }>("SELECT outcome_status FROM bridge_runs WHERE run_id = ?", reopened.response.runId).outcome_status).toBeNull();
    expect(runCount()).toBe(5);
    // A request whose peer disconnected after the actual Telegram send began
    // still owns its opted-in history write. Shutdown must join that send.
    const body = JSON.stringify({ text: "held owner notification", recordInConversation: true });
    const request = httpRequest({ socketPath: notifySocket, path: "/notify", method: "POST", headers: { "content-length": Buffer.byteLength(body) } });
    request.on("error", () => {}); request.end(body);
    await waitFor(() => existsSync(notifyStarted), "notification send admitted");
    request.destroy();
    gate.publish("verifying");
    child.kill("SIGTERM");
    await new Promise(r => setTimeout(r, 300));
    expect(child.exitCode, output).toBeNull();
    writeFileSync(notifyRelease, "release");
    await exited;
    expect(child.exitCode).toBe(0);
    expect(read<{ n: number }>("SELECT COUNT(*) AS n FROM conversation_turns WHERE text = ?", "held owner notification").n).toBe(1);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    if (child.exitCode === null) { child.kill("SIGKILL"); await exited; }
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
