import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { managedRolloutGateFixture } from "./support/managedRolloutGateFixture.js";

it("Discord refuses closed and preadmission-racing input without stopping an active Run; an explicit Stop still works", async () => {
  const root = mkdtempSync(join(tmpdir(), "discord-rollout-"));
  const dbPath = join(root, "bridge.sqlite"), input = join(root, "gateway.jsonl"), output = join(root, "rest.jsonl");
  const ackHeld = join(root, "ack-held"), ackRelease = join(root, "ack-release");
  const historyHeld = join(root, "history-held"), historyRelease = join(root, "history-release");
  const started = join(root, "provider-started"), release = join(root, "provider-release");
  const shutdownHeld = join(root,"shutdown-held"), shutdownRelease = join(root,"shutdown-release");
  const managementArm=join(root,"management-arm"), managementHeld=join(root,"management-held"), managementRelease=join(root,"management-release");
  const gate = managedRolloutGateFixture(root);
  const preload = join(root, "discord-wire.cjs");
  writeFileSync(input, ""); writeFileSync(output, "");
  writeFileSync(preload, `
const fs=require("node:fs");
const input=${JSON.stringify(input)}, output=${JSON.stringify(output)};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
// Fixture-only WebSocket transport. The actual DiscordGateway and DiscordClient
// parse the native envelope and issue their real REST callback shapes.
class Wire {
 static OPEN=1; readyState=1; listeners=new Map(); cursor=0;
 constructor(){this.timer=setInterval(()=>{const rows=fs.readFileSync(input,"utf8").split("\\n").filter(Boolean);for(;this.cursor<rows.length;this.cursor++)this.emit("message",{data:rows[this.cursor]});},20);setTimeout(()=>this.emit("message",{data:JSON.stringify({op:10,d:{heartbeat_interval:300000}})}),0);}
 addEventListener(name,fn){const rows=this.listeners.get(name)||[];rows.push(fn);this.listeners.set(name,rows);}
 emit(name,data){for(const fn of this.listeners.get(name)||[]) fn(data);}
 send(text){const frame=JSON.parse(text);if(frame.op===2)this.emit("message",{data:JSON.stringify({op:0,t:"READY",s:1,d:{session_id:"fixture",resume_gateway_url:"wss://fixture.invalid"}})});else if(frame.op===1)this.emit("message",{data:JSON.stringify({op:11})});}
 close(){clearInterval(this.timer);this.readyState=3;this.emit("close",{code:1000,reason:"fixture"});}
}
global.WebSocket=Wire;
// Hold the exact actual SQL scalar after the gateway precheck but before
// it reads the receipt. Test-only timing barrier, not a runtime override.
const Db=require("node:module").createRequire(${JSON.stringify(join(process.cwd(),"package.json"))})("better-sqlite3");
const register=Db.prototype.function;
const arm=${JSON.stringify(managementArm)}, held=${JSON.stringify(managementHeld)}, releaseManagement=${JSON.stringify(managementRelease)};
Db.prototype.function=function(name,options,callback){
 if(name!=="bridge_admit"||typeof callback!=="function")return register.apply(this,arguments);
 return register.call(this,name,options,function(value){
  if(fs.existsSync(arm)&&fs.readFileSync(arm,"utf8")===value){
   fs.unlinkSync(arm);fs.writeFileSync(held,"held");
   const deadline=Date.now()+10000;
   while(!fs.existsSync(releaseManagement)&&Date.now()<deadline)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
  }
  return callback(value);
 });
};
global.fetch=async(url,options)=>{
 const path=new URL(String(url)).pathname+new URL(String(url)).search;
 const method=options?.method||"GET", body=options?.body?JSON.parse(options.body):null;
 fs.appendFileSync(output,JSON.stringify({path,method,body})+"\\n");
 if(path.includes("/interactions/reset-race/") && body?.type===4){fs.writeFileSync(${JSON.stringify(ackHeld)},"held");while(!fs.existsSync(${JSON.stringify(ackRelease)}))await delay(20);}
 if(method==="GET"&&path.includes("before=ordinary-race")){fs.writeFileSync(${JSON.stringify(historyHeld)},"held");while(!fs.existsSync(${JSON.stringify(historyRelease)}))await delay(20);}
 if(method==="GET"&&path.includes("before=shutdown-race")){fs.writeFileSync(${JSON.stringify(shutdownHeld)},"held");while(!fs.existsSync(${JSON.stringify(shutdownRelease)}))await delay(20);}
 return new Response(JSON.stringify(method==="GET"?[]:{id:"fixture",channel_id:"100"}),{headers:{"content-type":"application/json"}});
};
`);
  const bootstrap=spawnSync(process.execPath,["--import","tsx","scripts/rollout-db.ts","bootstrap","--db",dbPath,"--role","interactive","--confirm-new-role",dbPath],{cwd:process.cwd(),encoding:"utf8"});
  expect(bootstrap.status, bootstrap.stderr).toBe(0);
  mkdirSync(join(root,".codex"));writeFileSync(join(root,".codex","auth.json"),"{}");
  mkdirSync(join(root,".claude"));writeFileSync(join(root,".claude",".credentials.json"),"{}");
  const child=spawn(process.execPath,["--import","tsx","src/index-discord-interactive.ts"],{cwd:process.cwd(),env:{...process.env,NODE_ENV:"test",HOME:root,BRIDGE_PROJECT_DIR:root,BRIDGE_ENV_FILE:join(root,"missing"),DB_PATH:dbPath,
    DISCORD_BOT_TOKEN:"fixture",DISCORD_APPLICATION_ID:"fixture",DISCORD_ALLOWED_USER_IDS:"42",INTERACTIVE_CLI_CHAIN:"codex,claude",CLAUDE_ACP_COMMAND:process.execPath,CODEX_ACP_COMMAND:process.execPath,
    CODEX_ACP_ARGS:"--import "+join(process.cwd(),"node_modules/tsx/dist/loader.mjs")+" "+join(process.cwd(),"test/support/fakeAcpAgent.ts"),
    FAKE_ACP_MODELS:"1",FAKE_ACP_CONFIG_LOG:join(root,"config.jsonl"),FAKE_ACP_REPORT_OUTCOME:"handler",FAKE_ACP_STORE:join(root,"provider.json"),FAKE_ACP_STARTED_FILE:started,FAKE_ACP_RELEASE_FILE:release,NODE_OPTIONS:`--require=${gate.preload} --require=${preload}`},stdio:["ignore","pipe","pipe"]});
  let processOutput="",seq=1;
  child.stdout?.on("data",c=>processOutput+=c);child.stderr?.on("data",c=>processOutput+=c);
  const exited=new Promise(resolve=>child.once("exit",resolve));
  const push=(type:string,data:object)=>appendFileSync(input,JSON.stringify({op:0,t:type,s:++seq,d:data})+"\n");
  const slash=(id:string,name:string,actor="42")=>push("INTERACTION_CREATE",{type:2,id,token:"fixture",channel_id:"100",user:{id:actor,username:"fixture"},data:{name}});
  const message=(id:string,content:string)=>push("MESSAGE_CREATE",{id,channel_id:"100",author:{id:"42",username:"fixture"},content});
  const calls=()=>readFileSync(output,"utf8").split("\n").filter(Boolean).map(row=>JSON.parse(row) as {path:string;method:string;body:any});
  const callback=(id:string)=>calls().find(call=>call.path.includes(`/interactions/${id}/`));
  const notices=()=>calls().filter(call=>call.method==="POST"&&call.path.endsWith("/channels/100/messages")).map(call=>String(call.body?.content));
  function rows():Array<{status:string;outcome_status:string|null}>{const db=new Database(dbPath,{readonly:true});try{return db.prepare("SELECT status,outcome_status FROM bridge_runs ORDER BY started_at").all() as any;}finally{db.close();}}
  async function waitFor(fn:()=>boolean,label:string,timeout=15000){const deadline=Date.now()+timeout;while(!fn()&&child.exitCode===null&&Date.now()<deadline)await new Promise(r=>setTimeout(r,30));expect(fn(),label+": "+processOutput+"\n"+JSON.stringify(calls())).toBe(true);}
  try{
    await waitFor(()=>processOutput.includes("gateway ready"),"closed gateway ready");
    slash("closed-start","start");
    await waitFor(()=>!!callback("closed-start"),"closed slash refused");
    expect(callback("closed-start")?.body).toMatchObject({type:4,data:{flags:64,content:expect.stringMatching(/updat|rollout/i)}});
    slash("closed-cli","cli");slash("closed-queue","queue_mode");slash("closed-models","models");
    await waitFor(()=>!!callback("closed-cli")&&!!callback("closed-queue")&&!!callback("closed-models"),"closed pure status vs routed settings");
    expect(callback("closed-cli")?.body).toMatchObject({type:4,data:{content:expect.stringContaining("Active CLI")}});
    expect(callback("closed-queue")?.body).toMatchObject({type:4,data:{content:expect.stringContaining("Busy-message mode")}});
    expect(callback("closed-models")?.body).toMatchObject({type:4,data:{flags:64,content:expect.stringMatching(/updat|rollout/i)}});
    slash("closed-foreign","start","99");message("closed-message","closed ordinary");
    await waitFor(()=>notices().some(text=>/updat|rollout/i.test(text)),"closed ordinary refusal");
    expect(callback("closed-foreign")).toBeUndefined(); expect(rows()).toEqual([]);
    const setting=(key:string):unknown=>{const db=new Database(dbPath,{readonly:true});try{return db.prepare("SELECT value FROM settings WHERE key=?").pluck().get(key);}finally{db.close();}};
    const preference=():unknown=>{const db=new Database(dbPath,{readonly:true});try{return db.prepare("SELECT interactive_cli_preference FROM bridge_state WHERE surface_identity=? AND chat_id=?").pluck().get("discord:interactive","100");}finally{db.close();}};
    const beforePreference=preference();
    const beforeBusy=setting("busy_message_mode:discord:interactive:100");
    // Each authorized interaction passes the accepted gateway hint, then
    // closure is published while its actual management SQL is pending.
    const cases=[
      {id:"busy-race",scalar:"busy_message_mode:discord:interactive:100",type:3,data:{custom_id:"queue_mode:interrupt"}},
      {id:"cli-button-race",scalar:"claude",type:3,data:{custom_id:"cli:claude"}},
      {id:"cli-slash-race",scalar:"claude",type:2,data:{name:"cli",options:[{name:"to",value:"claude"}]}},
    ];
    for(const c of cases){
      gate.publish("accepted");rmSync(managementHeld,{force:true});rmSync(managementRelease,{force:true});
      writeFileSync(managementArm,c.scalar);
      push("INTERACTION_CREATE",{type:c.type,id:c.id,token:"fixture",channel_id:"100",user:{id:"42",username:"fixture"},data:c.data});
      await waitFor(()=>existsSync(managementHeld),"management write arrived after gateway hint");
      gate.publish("verifying");writeFileSync(managementRelease,"release");
      await waitFor(()=>!!callback(c.id),"typed management refusal acknowledged");
      expect(callback(c.id)?.body).toMatchObject({type:4,data:{flags:64,content:expect.stringMatching(/updat|rollout/i)}});
      expect(preference()).toBe(beforePreference);
      expect(setting("busy_message_mode:discord:interactive:100")).toBe(beforeBusy);
      expect(setting("handoff_required:discord:interactive:100:claude")).toBeUndefined();
      expect(rows()).toEqual([]);
    }
    gate.publish("accepted");
    message("ordinary-race","ordinary before close");await waitFor(()=>existsSync(historyHeld),"ordinary pre-dispatch await");
    gate.publish("verifying");writeFileSync(historyRelease,"release");
    await waitFor(()=>notices().filter(text=>/updat|rollout/i.test(text)).length>=2,"racing ordinary refused");expect(rows()).toEqual([]);
    gate.publish("accepted");
    slash("open-models","models");
    await waitFor(()=>calls().some(call=>call.method==="PATCH" && call.path.endsWith("/messages/@original")),"model menu completes its original interaction");
    expect(callback("open-models")?.body.type).toBe(5);
    const menu=calls().find(call=>call.method==="PATCH"&&call.path.endsWith("/messages/@original"))!;
    expect(menu.body.content).toContain("Fixture Model 1");
    expect(menu.body.components.length).toBeLessThanOrEqual(5);
    const controls=menu.body.components.flatMap((row:any)=>row.components);
    expect(controls.every((button:any)=>button.custom_id.length<=100 && button.label.length<=80)).toBe(true);
    const selected=controls.find((button:any)=>button.label==="Fixture Model 1").custom_id;
    const click=(id:string,channel:string,custom_id:string)=>push("INTERACTION_CREATE",{type:3,id,token:"fixture",channel_id:channel,user:{id:"42"},data:{custom_id}});
    const modelKey='model:codex:'+JSON.stringify(["discord:interactive","100"]);
    const next=controls.find((button:any)=>button.label.includes("Next")).custom_id;
    click("next-page","100",next);
    await waitFor(()=>!!callback("next-page"),"page selected");
    expect(callback("next-page")?.body.data.content).toContain("page 2/2");
    click("forged-model","100",selected+"changed");
    await waitFor(()=>!!callback("forged-model"),"forged choice rejected");
    expect(callback("forged-model")?.body.type).toBe(4);
    click("cross-channel","999",selected);
    await waitFor(()=>!!callback("cross-channel"),"cross channel rejected");
    expect(callback("cross-channel")?.body.type).toBe(4);
    expect(setting(modelKey)).toBeUndefined();
    gate.publish("verifying");
    click("rollout-model","100",selected);
    await waitFor(()=>!!callback("rollout-model"),"rollout model selection rejected");
    expect(callback("rollout-model")?.body.type).toBe(4);
    expect(setting(modelKey)).toBeUndefined();
    gate.publish("accepted");
    const switchCli=(id:string,to:string)=>push("INTERACTION_CREATE",{type:2,id,token:"fixture",channel_id:"100",user:{id:"42"},data:{name:"cli",options:[{name:"to",value:to}]}});
    switchCli("switch-to-claude","claude");
    await waitFor(()=>!!callback("switch-to-claude"),"provider switched");
    expect(preference()).toBe("claude");
    click("old-provider-model","100",selected);
    await waitFor(()=>!!callback("old-provider-model"),"old provider control refused");
    expect(callback("old-provider-model")?.body.type).toBe(4);
    expect(setting(modelKey)).toBeUndefined();
    switchCli("switch-to-codex","codex");
    await waitFor(()=>!!callback("switch-to-codex"),"provider restored");
    click("model-selected","100",selected);
    await waitFor(()=>!!callback("model-selected"),"model selected");
    expect(callback("model-selected")?.body.type).toBe(7);
    expect(setting(modelKey)).toBe("fixture-model-1");
    expect(setting("codex")).toBeUndefined();
    expect(notices().filter(text=>text.includes("model settings"))).toEqual([]);

    expect(rows()).toEqual([]);
    message("held-run","WAIT_FOR_RELEASE");await waitFor(()=>existsSync(started)&&rows().some(row=>row.status==="running"),"active provider");
    slash("reset-race","reset");await waitFor(()=>existsSync(ackHeld),"reset deferred ACK in flight");
    gate.publish("verifying");writeFileSync(ackRelease,"release");
    await waitFor(()=>notices().filter(text=>/updat|rollout/i.test(text)).length>=3,"racing reset refusal");
    expect(rows()).toEqual([{status:"running",outcome_status:null}]);
    writeFileSync(release,"release");await waitFor(()=>rows()[0]?.status==="done","prior Run settles while closed");
    expect(rows()[0].outcome_status).toBe("complete");
    expect(readFileSync(join(root,"config.jsonl"),"utf8")).toContain("fixture-model-1");
    gate.publish("accepted");rmSync(started);rmSync(release);
    message("stop-run","WAIT_FOR_RELEASE");await waitFor(()=>existsSync(started)&&rows()[1]?.status==="running","second Run admitted");
    gate.publish("verifying");slash("stop-closed","stop");
    await waitFor(()=>rows()[1]?.status==="cancelled","explicit Stop during closure");
    expect(callback("stop-closed")?.body.type).toBe(4);
    expect(rows()).toHaveLength(2);
    gate.publish("accepted");message("shutdown-race","held before shutdown");
    await waitFor(()=>existsSync(shutdownHeld),"update handler joined by shutdown");
    gate.publish("verifying");child.kill("SIGTERM");await new Promise(r=>setTimeout(r,200));
    expect(child.exitCode,processOutput).toBeNull();
    writeFileSync(shutdownRelease,"release");await exited;
    expect(child.exitCode).toBe(0);expect(rows()).toHaveLength(2);
  }finally{
    if(child.exitCode===null)child.kill("SIGTERM");await Promise.race([exited,new Promise(r=>setTimeout(r,3000))]);
    if(child.exitCode===null){child.kill("SIGKILL");await exited;}
    rmSync(root,{recursive:true,force:true});
  }
},60000);
