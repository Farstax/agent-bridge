import { execFileSync } from "node:child_process";
import { request as requestHttp, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer, request as requestHttps } from "node:https";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync, unlinkSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createLocalDeskCoreFixture, fixtureAssetRoot } from "./support/localDeskCoreFixture.js";
import { ownerRequest } from "../src/desk/localAuth.js";
import { loadDeskAssets } from "../src/desk/localAssets.js";
import { waitFor } from "./support/stdioRpc.js";
import { openDb } from "../src/db.js";
import type { DeskSnapshot, DeskCommandResult } from "../src/desk/types.js";
import { createScheduledRoutine, outwardRoutineOwnerKey } from "../src/scheduledRoutines.js";
import { OUTWARD_ACP_SURFACE } from "../src/acpServer/execution.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";

function distFixture(root: string){
  const dist=join(root,"dist");mkdirSync(join(dist,"assets"),{recursive:true});
  writeFileSync(join(dist,"index.html"),'<html><div id="root"></div><script src="./assets/index-test.js"></script></html>');
  writeFileSync(join(dist,"assets/index-test.js"),'console.log("fixture")');writeFileSync(join(dist,"THIRD-PARTY-NOTICES.txt"),"fixture notices");return dist;
}

async function responseStatus(response: Promise<Response>): Promise<number> {
  const result=await response;
  await result.arrayBuffer();
  return result.status;
}

describe("actual standalone Desk host",()=>{
  it("verifies the generated index and exact manifest-bound assets",()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),"desk-assets-test-")));
    try{
      const release=join(root,"release");mkdirSync(release);const assets=loadDeskAssets(fixtureAssetRoot(release,distFixture(root)));
      expect(assets.html("one","/desk")).toContain('data-installation-id="one" data-api-base="/desk"');
      expect(assets.html("one","/desk")).toContain('src="/desk/assets/index-test.js"');
      expect(assets.asset("assets/index-test.js")?.bytes.toString()).toBe('console.log("fixture")');
      expect(assets.asset("../manifest.json")).toBeNull();
      writeFileSync(join(release,"desk/dist/assets/index-test.js"),"tampered asset");
      expect(()=>assets.asset("assets/index-test.js")).toThrow();
      expect(()=>loadDeskAssets(release)).toThrow();
    }finally{rmSync(root,{recursive:true,force:true})}
  });
  it("pairs, submits to actual Core, restarts Desk during accepted work, and reads exact retained receipt once",async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),"desk-ui-fixture-")));
    const f=await createLocalDeskCoreFixture(distFixture(root));
    try{
      let desk=await f.startDesk(); const origin=desk.origin; const prefix="/desk";
      const api=prefix+"/api/workstreams";let cookie="";
      async function pair(){const issued=await ownerRequest(f.ownerSocket,"pair") as {code:string};
        const paired=await fetch(origin+prefix+"/api/auth/pair",{method:"POST",headers:{Origin:origin,"X-Desk-Request":"1","Content-Type":"application/json"},body:JSON.stringify({code:issued.code})});
        expect(paired.status).toBe(200);cookie=paired.headers.get("set-cookie")!.split(";")[0]!;return await paired.json() as {sessionId:string};}
      const read=(path:string)=>fetch(origin+path,{headers:{Cookie:cookie}});
      const post=(path:string,body:string|FormData,headers:Record<string,string>={})=>fetch(origin+path,{method:"POST",body,headers:{Cookie:cookie,Origin:origin,"X-Desk-Request":"1",...headers}});
      expect(await responseStatus(read(api))).toBe(401);expect(await responseStatus(read(prefix+"/assets/index-test.js"))).toBe(401);
      await pair();expect(await responseStatus(read(prefix))).toBe(200);
      const listed=await read(api);expect(listed.status, f.stderr()).toBe(200);expect((await listed.json() as {providers:unknown[]}).providers).toContainEqual({id:"codex",label:"Codex",available:true});
      const created=await post(api,"{}",{"Content-Type":"application/json"});expect(created.status,f.stderr()).toBe(201);const {id}=await created.json() as {id:string};
      // An invalid quote is definitely refused before Core admission. The
      // terminal SSE code reaches the browser; no receipt, turn, or Run exists.
      const refusedOperation=randomUUID(), refusedTarget="1.2."+"0".repeat(64);
      const refusedDraft=new FormData();refusedDraft.set("text","unaccepted quote");refusedDraft.set("replyTarget",refusedTarget);
      const refused=await post(api+"/"+id+"/prompt",refusedDraft,{"Idempotency-Key":refusedOperation});
      expect(refused.status).toBe(200);
      const refusedEvents=(await refused.text()).split("\n").filter(line=>line.startsWith("data:"))
        .map(line=>JSON.parse(line.slice(5)));
      expect(refusedEvents).toContainEqual(expect.objectContaining({type:"error",code:"reply_reference_unavailable"}));
      expect(refusedEvents.at(-1)).toMatchObject({type:"complete"});
      expect(await (await read(api+"/"+id+"/request-evidence/"+refusedOperation+"?replyTarget="+refusedTarget)).json())
        .toEqual({operationId:refusedOperation,admission:"unknown"});
      const unadmitted=openDb(f.dbPath,{databaseRole:"interactive"});
      try {
        const chat=new OutwardAcpSessionRepository(unadmitted.raw).get(id)!.conversationId;
        expect(unadmitted.raw.prepare("SELECT COUNT(*) AS n FROM bridge_runs WHERE chat_id=?").get(chat)).toEqual({n:0});
        expect(unadmitted.raw.prepare("SELECT COUNT(*) AS n FROM conversation_turns WHERE chat_key=?").get(chat)).toEqual({n:0});
      } finally { unadmitted.close(); }
      const operation=randomUUID();const body=new FormData();body.set("text","WAIT_FOR_RELEASE");
      const send=await post(api+"/"+id+"/prompt",body,{"Idempotency-Key":operation});expect(send.status,f.stderr()).toBe(200);
      const reader=send.body!.getReader();let data="";
      await waitFor(async()=>{const part=await reader.read();if(part.value)data+=new TextDecoder().decode(part.value);return data.includes('"queueAccepted":true')||false},15000);
      await waitFor(()=>existsSync(f.started),15000);
      const evidence=await read(api+"/"+id+"/request-evidence/"+operation);expect(await evidence.json()).toEqual({operationId:operation,admission:"accepted"});
      await desk.close();await reader.cancel().catch(()=>undefined);
      desk=await f.startDesk(desk.port);expect(await responseStatus(read(api))).toBe(200);
      const still=await read(api+"/"+id+"/request-evidence/"+operation);expect(await still.json()).toEqual({operationId:operation,admission:"accepted"});
      writeFileSync(f.release,"continue");
      const history=await waitFor(async()=>{const r=await read(api+"/"+id+"/history");if(!r.ok){await r.arrayBuffer();return false;}const h=await r.json() as {messages: Array<{role:string;text:string;operationId?:string}>};return h.messages.some(m=>m.role==="assistant"&&m.text.includes("WAIT_FOR_RELEASE"))?h:false},20000);
      expect(history.messages.filter(m=>m.role==="user"&&m.operationId===operation)).toHaveLength(1);
      const db=openDb(f.dbPath,{databaseRole:"interactive"});try{const chat=new OutwardAcpSessionRepository(db.raw).get(id)!.conversationId;expect(db.raw.prepare("SELECT status FROM bridge_runs WHERE chat_id=?").all(chat)).toEqual([{status:"done"}]);}finally{db.close()}
      const unknown=randomUUID();expect(await (await read(api+"/"+id+"/request-evidence/"+unknown)).json()).toEqual({operationId:unknown,admission:"unknown"});
      // Revoke a still-open prompt stream without stopping the accepted Run.
      unlinkSync(f.release);unlinkSync(f.started);
      const second=randomUUID(), pending=new FormData();pending.set("text","WAIT_FOR_RELEASE second");
      const next=await post(api+"/"+id+"/prompt",pending,{"Idempotency-Key":second});expect(next.status).toBe(200);
      const live=next.body!.getReader();let chunks="";
      await waitFor(async()=>{const part=await live.read();if(part.value)chunks+=new TextDecoder().decode(part.value);return chunks.includes('"queueAccepted":true')||false},15000);
      await waitFor(()=>existsSync(f.started),15000);
      const me=await (await read(prefix+"/api/auth/session")).json() as {sessionId:string};await ownerRequest(f.ownerSocket,"revoke",me.sessionId);expect(await responseStatus(read(api))).toBe(401);
      // Existing 5-second authorization heartbeat closes the idle stream; no
      // newer provider event and no cancellation are needed to revoke delivery.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let settleDeadline: ((value:boolean)=>void) | undefined;
      try {
        const eof=await Promise.race([(async()=>{for(;;){const part=await live.read();if(part.done)return true}})(),new Promise<boolean>(resolve=>{settleDeadline=resolve;deadline=setTimeout(()=>resolve(false),8000)})]);
        expect(eof).toBe(true);
      } finally {
        if(deadline!==undefined)clearTimeout(deadline);
        settleDeadline?.(false);
        await live.cancel().catch(()=>undefined);
      }
      const running=openDb(f.dbPath,{databaseRole:"interactive"});try{const chat=new OutwardAcpSessionRepository(running.raw).get(id)!.conversationId;
        expect(running.raw.prepare("SELECT COUNT(*) AS n FROM bridge_runs WHERE chat_id=? AND status='running'").get(chat)).toEqual({n:1});}finally{running.close()}
      await pair();writeFileSync(f.release,"continue");
      const retained=await waitFor(async()=>{const r=await read(api+"/"+id+"/history");if(!r.ok){await r.arrayBuffer();return false;}const h=await r.json() as {messages:Array<{role:string;text:string;operationId?:string}>};return h.messages.some(m=>m.role==="assistant"&&m.text.includes("WAIT_FOR_RELEASE second"))?h:false},20000);
      expect(retained.messages.filter(m=>m.role==="user"&&m.operationId===second)).toHaveLength(1);
    }finally{await f.close();rmSync(root,{recursive:true,force:true})}
  },100000);
  it("admits canonical HTTPS, revokes idle delivery and changes browser authority without replacing an accepted Run",async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),"desk-https-fixture-")));
    let f: Awaited<ReturnType<typeof createLocalDeskCoreFixture>> | undefined;
    const key=join(root,"key.pem"),cert=join(root,"cert.pem");
    let proxy: ReturnType<typeof createHttpsServer> | undefined;
    try {
      execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=desk.test",
        "-addext","subjectAltName=DNS:desk.test","-keyout",key,"-out",cert],{stdio:"ignore"});
      const ca=readFileSync(cert);let upstreamPort=0;
      proxy=createHttpsServer({key:readFileSync(key),cert:ca},(req,res)=>{
        if(!upstreamPort){res.writeHead(503);res.end();return}
        const upstream=requestHttp({hostname:"127.0.0.1",port:upstreamPort,method:req.method,path:req.url,headers:req.headers},incoming=>{
          res.writeHead(incoming.statusCode!,incoming.headers);incoming.pipe(res);
        });
        upstream.on("error",()=>res.destroy());res.once("close",()=>upstream.destroy());req.pipe(upstream);
      });
      const server=proxy;
      await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
      const address=server.address();if(!address||typeof address==="string")throw new Error("Missing proxy address");
      const origin="https://desk.test:"+address.port, host=new URL(origin).host, base="/remote/desk", api=base+"/api/workstreams";
      let now=Date.now();f=await createLocalDeskCoreFixture(distFixture(root));const fixture=f;
      let desk=await fixture.startDesk(0,base,{publicOrigin:origin,now:()=>now});upstreamPort=desk.port;
      expect(desk.origin).toBe(origin);
      // Kernel readback: HTTP is loopback-only and ACP is a filesystem socket.
      const listeners=readFileSync("/proc/net/tcp","utf8").split("\n").slice(1)
        .map(line=>line.trim().split(/\s+/)).filter(fields=>fields[1]?.endsWith(":"+desk.port.toString(16).toUpperCase().padStart(4,"0"))&&fields[3]==="0A");
      expect(listeners.map(fields=>fields[1].split(":")[0])).toEqual(["0100007F"]);
      expect(lstatSync(join(fixture.root,"acp.sock")).isSocket()).toBe(true);
      let cookie="";
      function request(method:string,path:string,body?:string|Buffer,headers:Record<string,string>={}): Promise<IncomingMessage>{
        return new Promise((resolve,reject)=>{
          const req=requestHttps({hostname:"127.0.0.1",port:address.port,servername:"desk.test",ca,method,path,
            headers:{Host:host,Cookie:cookie,...(method!=="GET"?{Origin:origin,"X-Desk-Request":"1"}:{}),...headers}},resolve);
          req.once("error",reject);req.end(body);
        });
      }
      async function readJson(response:IncomingMessage) {
        const parts=[];for await(const part of response)parts.push(Buffer.from(part));
        return JSON.parse(Buffer.concat(parts).toString());
      }
      async function status(response:IncomingMessage,expected:number) {
        expect(response.statusCode).toBe(expected);expect(response.headers["access-control-allow-origin"]).toBeUndefined();await readJson(response);
      }
      async function pair() {
        const issued=await ownerRequest(fixture.ownerSocket,"pair") as {code:string;url:string};
        expect(issued.url).toBe(origin+base);expect(issued.url).not.toContain(issued.code);
        const paired=await request("POST",base+"/api/auth/pair",JSON.stringify({code:issued.code}),{"Content-Type":"application/json"});
        expect(paired.statusCode).toBe(200);
        const token=paired.headers["set-cookie"]![0];expect(token).toContain("; Secure");expect(token).toContain("HttpOnly");
        expect(token).toContain("SameSite=Strict");expect(token).toContain("Path="+base);expect(token.toLowerCase()).not.toContain("domain=");
        cookie=token.split(";")[0];return await readJson(paired) as {sessionId:string;expiresAt:number};
      }
      await status(await request("GET",api),401);
      expect(await responseStatus(fetch("http://127.0.0.1:"+desk.port+base+"/api/auth/session"))).toBe(403);
      // Proxy hints can neither replace raw authority nor grant cross-origin mutation.
      await status(await request("GET",api,undefined,{Host:"evil.test","X-Forwarded-Host":host,"X-Forwarded-Proto":"https",Forwarded:"host="+host+";proto=https"}),403);
      await status(await request("POST",base+"/api/auth/pair","{}",{Origin:"https://evil.test","Content-Type":"application/json","X-Forwarded-Host":host,"X-Forwarded-Proto":"https"}),403);
      await status(await request("POST",base+"/api/auth/pair","{}",{"Content-Type":"application/json","X-Desk-Request":""}),403);
      const session=await pair();await status(await request("GET",api,undefined,{"X-Forwarded-Host":"evil.test","X-Forwarded-Proto":"http"}),200);
      const created=await request("POST",api,"{}",{"Content-Type":"application/json"});expect(created.statusCode).toBe(201);
      const {id}=await readJson(created) as {id:string};
      const operation=randomUUID(),form=new FormData();form.set("text","WAIT_FOR_RELEASE");
      const multipart=new Request(origin+api,{method:"POST",body:form});
      const stream=await request("POST",api+"/"+id+"/prompt",Buffer.from(await multipart.arrayBuffer()),
        {"Content-Type":multipart.headers.get("content-type")!,"Idempotency-Key":operation});
      expect(stream.statusCode).toBe(200);
      let chunks="";stream.setEncoding("utf8");stream.on("data",chunk=>chunks+=chunk);
      await waitFor(()=>chunks.includes('"queueAccepted":true'),15000);await waitFor(()=>existsSync(fixture.started),15000);
      async function idleEof(response:IncomingMessage) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ended=()=>response.readableEnded;
        if (ended()) return true;
        let onEnd:()=>void, onError:(error:Error)=>void, onAborted:()=>void;
        try {
          return await new Promise<boolean>((resolve,reject)=>{
            onEnd=()=>resolve(true);onError=reject;onAborted=()=>reject(new Error("Proxy stream aborted before EOF"));
            response.once("end",onEnd);response.once("error",onError);response.once("aborted",onAborted);
            timer=setTimeout(()=>resolve(false),8000);
          });
        }finally{
          clearTimeout(timer);response.off("end",onEnd!);response.off("error",onError!);response.off("aborted",onAborted!);
        }
      }
      // Advance past the renewal threshold while this existing stream is
      // idle. Heartbeat authorization must not slide the stored expiration.
      now+=2*60*60_000;
      await new Promise(resolve=>setTimeout(resolve,5500));
      expect((await ownerRequest(fixture.ownerSocket,"sessions") as Array<{expiresAt:number}>)[0].expiresAt).toBe(session.expiresAt);
      now=session.expiresAt+1;await status(await request("GET",api),401);expect(await idleEof(stream)).toBe(true);
      const fresh=await pair();
      // Reattach to the same accepted, still-running operation via the normal events path.
      const events=await request("GET",api+"/"+id+"/events");expect(events.statusCode).toBe(200);events.resume();
      await ownerRequest(fixture.ownerSocket,"revoke",fresh.sessionId);await status(await request("GET",api),401);
      expect(await idleEof(events)).toBe(true);
      const running=()=>{
        const db=openDb(fixture.dbPath,{databaseRole:"interactive"});try{
          const chat=new OutwardAcpSessionRepository(db.raw).get(id)!.conversationId;
          return db.raw.prepare("SELECT run_id FROM bridge_runs WHERE chat_id=? AND status='running'").all(chat);
        }finally{db.close()}
      };
      const originalRun=running();expect(originalRun).toHaveLength(1);
      const evidencePath=api+"/"+id+"/request-evidence/"+operation;
      // Same HTTP-only lifecycle as configuration: change authority without
      // closing the independent ACP listener. No accepted prompt is replayed.
      await pair();
      async function localAgain(){
        await desk.close();desk=await fixture.startDesk(upstreamPort,base,{now:()=>now});
        const previousCookie=cookie;
        const read=(path:string)=>fetch(desk.origin+path,{headers:{Cookie:cookie}});
        expect(await responseStatus(read(api))).toBe(401);
        await status(await request("GET",api),403);
        const issued=await ownerRequest(fixture.ownerSocket,"pair") as {code:string;url:string};
        expect(issued.url).toBe(desk.origin+base);
        const paired=await fetch(desk.origin+base+"/api/auth/pair",{method:"POST",
          headers:{Origin:desk.origin,"Content-Type":"application/json","X-Desk-Request":"1"},body:JSON.stringify({code:issued.code})});
        expect(paired.status).toBe(200);
        const localCookie=paired.headers.get("set-cookie")!;expect(localCookie).not.toContain("; Secure");
        cookie=localCookie.split(";")[0];expect(cookie).not.toBe(previousCookie);await paired.arrayBuffer();
        expect(await (await read(evidencePath)).json()).toEqual({operationId:operation,admission:"accepted"});
        expect(running()).toEqual(originalRun);
        return read;
      }
      await localAgain();
      await desk.close();desk=await fixture.startDesk(upstreamPort,base,{publicOrigin:origin,now:()=>now});
      await status(await request("GET",api),401);await pair();
      expect(await readJson(await request("GET",evidencePath))).toEqual({operationId:operation,admission:"accepted"});
      expect(running()).toEqual(originalRun);
      const readLocal=await localAgain();
      writeFileSync(fixture.release,"continue");
      const retained=await waitFor(async()=>{const response=await readLocal(api+"/"+id+"/history");const history=await response.json();return response.ok&&history.messages.some((m:{role:string;text:string})=>m.role==="assistant"&&m.text.includes("WAIT_FOR_RELEASE"))?history:false},20000);
      expect(retained.messages.filter((m:{operationId?:string;role:string})=>m.role==="user"&&m.operationId===operation)).toHaveLength(1);
    }finally{
      if(proxy){proxy.closeAllConnections();await new Promise<void>(resolve=>proxy!.close(()=>resolve()))}
      await f?.close();rmSync(root,{recursive:true,force:true});
    }
  },100000);
  it("manages Workstreams, native model preferences, routines and Stop through paired local HTTP",async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),"desk-controls-fixture-")));
    let f: Awaited<ReturnType<typeof createLocalDeskCoreFixture>> | undefined;
    try {
      f=await createLocalDeskCoreFixture(distFixture(root),{models:true,schedules:true});
      const fixture=f, desk=await fixture.startDesk(), origin=desk.origin, base="/desk", api=base+"/api/workstreams";
      const issued=await ownerRequest(fixture.ownerSocket,"pair") as {code:string};
      const paired=await fetch(origin+base+"/api/auth/pair",{method:"POST",headers:{Origin:origin,"X-Desk-Request":"1","Content-Type":"application/json"},body:JSON.stringify({code:issued.code})});
      expect(paired.status).toBe(200);
      const cookie=paired.headers.get("set-cookie")!.split(";")[0]!;await paired.arrayBuffer();
      const read=(path:string)=>fetch(origin+path,{headers:{Cookie:cookie}});
      const mutate=(path:string,method:string,data:unknown,session=cookie)=>fetch(origin+path,{method,headers:{Cookie:session,Origin:origin,"X-Desk-Request":"1","Content-Type":"application/json"},body:JSON.stringify(data)});
      const snapshot=async(archived=true)=>{
        const r=await read(api+"?includeArchived="+archived);expect(r.status,fixture.stderr()).toBe(200);return await r.json() as DeskSnapshot;
      };
      const created=await mutate(api,"POST",{});expect(created.status,fixture.stderr()).toBe(201);const {id}=await created.json() as {id:string};
      const other=await mutate(api,"POST",{});expect(other.status).toBe(201);const {id:otherId}=await other.json() as {id:string};
      const path=api+"/"+id;
      expect(await responseStatus(mutate(path,"PATCH",{title:"Local control check"}))).toBe(204);
      expect((await snapshot()).workstreams.find(w=>w.id===id)).toMatchObject({title:"Local control check",provider:"codex"});
      expect(await responseStatus(mutate(path+"/provider","PUT",{provider:"not-a-provider"}))).toBe(403);
      expect(await responseStatus(mutate(path+"/provider","PUT",{provider:"codex"}))).toBe(204);
      expect((await snapshot()).workstreams.find(w=>w.id===id)?.provider).toBe("codex");
      const models=async(args:Record<string,unknown>={})=>{
        const r=await mutate(path+"/commands","POST",{command:"/models",args});expect(r.status,fixture.stderr()).toBe(200);return await r.json() as DeskCommandResult;
      };
      const available=await models();
      const choice=available.options?.find(option=>option.label==="Fixture Model 1");
      expect(choice).toBeDefined();
      await models({select:choice!.token});
      expect((await models()).options?.find(option=>option.selected)?.token).toBe(choice!.token);

      expect((await snapshot()).schedules).toEqual({continuations:[],routines:[]});
      // Routines originate in Core, not the Desk transport. Seed via its normal
      // durable owner, then exercise only the authenticated public controls.
      const db=openDb(fixture.dbPath,{databaseRole:"interactive"});
      let chat:string;
      try {
        chat=new OutwardAcpSessionRepository(db.raw).get(id)!.conversationId;
        createScheduledRoutine(db,{id:"local-control-routine",name:"Readback check",instruction:"Check build.",kind:"companion",
          surfaceIdentity:OUTWARD_ACP_SURFACE,chatKey:chat,ownerKey:outwardRoutineOwnerKey(id),timezone:"UTC",
          enabled:true,createdAt:new Date().toISOString(),schedule:{type:"once",localDateTime:"2099-01-01T08:00"},delivery:{chatId:id,chatType:"acp"}});
      } finally {db.close()}
      const routine=async()=>(await snapshot()).schedules?.routines.find(item=>item.id==="local-control-routine");
      expect(await routine()).toMatchObject({sessionId:id,name:"Readback check",enabled:true});
      const manage=(action:string,target=path)=>mutate(target+"/schedule","POST",{id:"local-control-routine",kind:"routine",action});
      expect(await responseStatus(manage("pause",api+"/"+otherId))).toBe(409);
      expect((await routine())?.enabled).toBe(true);
      expect(await responseStatus(manage("pause"))).toBe(204);expect((await routine())?.enabled).toBe(false);
      expect(await responseStatus(manage("resume"))).toBe(204);expect((await routine())?.enabled).toBe(true);

      const operation=randomUUID(), form=new FormData();form.set("text","WAIT_FOR_RELEASE local-stop");
      const response=await fetch(origin+path+"/prompt",{method:"POST",headers:{Cookie:cookie,Origin:origin,"X-Desk-Request":"1","Idempotency-Key":operation},body:form});
      expect(response.status,fixture.stderr()).toBe(200);
      const drain=response.text();void drain.catch(()=>undefined);
      await waitFor(()=>existsSync(fixture.started),15000);
      expect(readFileSync(join(fixture.root,"config.jsonl"),"utf8")).toContain("fixture-model-1");
      expect(await responseStatus(mutate(path+"/cancel","POST",{},""))).toBe(401);
      expect((await snapshot()).workstreams.find(w=>w.id===id)?.status).toBe("running");
      expect(await responseStatus(mutate(path+"/cancel","POST",{})),fixture.stderr()).toBe(204);
      await drain;
      await waitFor(()=>{const db=openDb(fixture.dbPath,{databaseRole:"interactive"});try{return (db.raw.prepare("SELECT status FROM bridge_runs WHERE chat_id=?").get(chat) as {status:string}|undefined)?.status==="cancelled"}finally{db.close()}},15000);
      const stopped=openDb(fixture.dbPath,{databaseRole:"interactive"});
      try {expect(stopped.raw.prepare("SELECT status FROM bridge_runs WHERE chat_id=?").all(chat)).toEqual([{status:"cancelled"}]);}finally{stopped.close()}
      expect(existsSync(fixture.release)).toBe(false);
      expect(await responseStatus(mutate(path,"PATCH",{archived:true}))).toBe(204);
      expect((await snapshot(false)).workstreams.map(w=>w.id)).not.toContain(id);
      expect((await snapshot()).workstreams.find(w=>w.id===id)?.archived).toBe(true);
      expect(await routine()).toMatchObject({enabled:false,archived:true});
      expect(await responseStatus(mutate(path,"PATCH",{archived:false}))).toBe(204);
      expect((await snapshot(false)).workstreams.find(w=>w.id===id)?.title).toBe("Local control check");
      expect((await routine())?.enabled).toBe(false);
      expect(await responseStatus(manage("delete"))).toBe(204);expect(await routine()).toBeUndefined();
    } finally {await f?.close();rmSync(root,{recursive:true,force:true})}
  },100000);
  it("uses the same real Core routes with a distinct authenticated nested-base test host",async()=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),"desk-managed-fixture-")));
    const f=await createLocalDeskCoreFixture(distFixture(root));
    try {
      let now=Date.now();const desk=await f.startPretendManagedDesk(0,"/managed/desk",()=>now);
      const base="/managed/desk", api=base+"/api/workstreams", origin=desk.origin;
      let cookie="";
      const read=(path:string,session=cookie)=>fetch(origin+path,{headers:{Cookie:session}});
      const post=(path:string,body:string|FormData,headers:Record<string,string>={})=>fetch(origin+path,{method:"POST",body,headers:{Cookie:cookie,Origin:origin,"X-Desk-Request":"1",...headers}});
      const signIn=(credential:string)=>post(base+"/api/auth/fixture-sign-in",JSON.stringify({credential}),{"Content-Type":"application/json"});
      expect(await responseStatus(read(api))).toBe(401);expect(await responseStatus(read(base+"/assets/index-test.js"))).toBe(401);
      expect(await (await read(base)).text()).toContain("Fixture managed sign-in");
      const credential=desk.issueCredential();const invalid=credential.slice(0,-1)+(credential.endsWith("0")?"1":"0");
      expect(await responseStatus(signIn(invalid))).toBe(401);
      const signed=await signIn(credential);expect(signed.status).toBe(200);
      const issuedCookie=signed.headers.get("set-cookie")!;expect(issuedCookie).toContain("HttpOnly");expect(issuedCookie).toContain("Path=/managed/desk");cookie=issuedCookie.split(";")[0]!;await signed.arrayBuffer();
      expect(await responseStatus(signIn(credential))).toBe(401);expect(await responseStatus(read(api,cookie+"0"))).toBe(401);
      const page=await read(base);expect(await page.text()).toContain('data-api-base="/managed/desk"');expect(await responseStatus(read(base+"/assets/index-test.js"))).toBe(200);
      const listed=await read(api);expect(listed.status,f.stderr()).toBe(200);await listed.arrayBuffer();
      const created=await post(api,"{}",{"Content-Type":"application/json"});expect(created.status).toBe(201);const {id}=await created.json() as {id:string};
      const operation=randomUUID(),form=new FormData();form.set("text","managed fixture message");
      const response=await post(api+"/"+id+"/prompt",form,{"Idempotency-Key":operation});expect(response.status).toBe(200);await response.text();
      const history=await waitFor(async()=>{const result=await read(api+"/"+id+"/history");if(!result.ok){await result.arrayBuffer();return false;}const h=await result.json() as {messages:Array<{role:string;text:string;operationId?:string}>};return h.messages.some(m=>m.role==="assistant"&&m.text.includes("managed fixture message"))?h:false},20000);
      expect(history.messages.filter(m=>m.operationId===operation&&m.role==="user")).toHaveLength(1);
      const me=await (await read(base+"/api/auth/session")).json() as {sessionId:string};desk.revoke(me.sessionId);expect(await responseStatus(read(api))).toBe(401);
      const fresh=await signIn(desk.issueCredential());expect(fresh.status).toBe(200);cookie=fresh.headers.get("set-cookie")!.split(";")[0]!;await fresh.arrayBuffer();
      now+=5*60_000+1;expect(await responseStatus(read(api))).toBe(401);
    } finally { await f.close();rmSync(root,{recursive:true,force:true}) }
  },60000);
});
