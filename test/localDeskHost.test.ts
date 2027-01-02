import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createLocalDeskCoreFixture, fixtureAssetRoot } from "./support/localDeskCoreFixture.js";
import { ownerRequest } from "../src/desk/localAuth.js";
import { loadDeskAssets } from "../src/desk/localAssets.js";
import { waitFor } from "./support/stdioRpc.js";
import { openDb } from "../src/db.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";

function distFixture(root: string){
  const dist=join(root,"dist");mkdirSync(join(dist,"assets"),{recursive:true});
  writeFileSync(join(dist,"index.html"),'<html><div id="root"></div><script src="./assets/index-test.js"></script></html>');
  writeFileSync(join(dist,"assets/index-test.js"),'console.log("fixture")');writeFileSync(join(dist,"THIRD-PARTY-NOTICES.txt"),"fixture notices");return dist;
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
      expect((await read(api)).status).toBe(401);expect((await read(prefix+"/assets/index-test.js")).status).toBe(401);
      await pair();expect((await read(prefix)).status).toBe(200);
      const listed=await read(api);expect(listed.status, f.stderr()).toBe(200);expect((await listed.json() as {providers:unknown[]}).providers).toContainEqual({id:"codex",label:"Codex",available:true});
      const created=await post(api,"{}",{"Content-Type":"application/json"});expect(created.status,f.stderr()).toBe(201);const {id}=await created.json() as {id:string};
      const operation=randomUUID();const body=new FormData();body.set("text","WAIT_FOR_RELEASE");
      const send=await post(api+"/"+id+"/prompt",body,{"Idempotency-Key":operation});expect(send.status,f.stderr()).toBe(200);
      const reader=send.body!.getReader();let data="";
      await waitFor(async()=>{const part=await reader.read();if(part.value)data+=new TextDecoder().decode(part.value);return data.includes('"queueAccepted":true')||false},15000);
      await waitFor(()=>existsSync(f.started),15000);
      const evidence=await read(api+"/"+id+"/request-evidence/"+operation);expect(await evidence.json()).toEqual({operationId:operation,admission:"accepted"});
      await desk.close();await reader.cancel().catch(()=>undefined);
      desk=await f.startDesk(desk.port);expect((await read(api)).status).toBe(401);await pair();
      const still=await read(api+"/"+id+"/request-evidence/"+operation);expect(await still.json()).toEqual({operationId:operation,admission:"accepted"});
      writeFileSync(f.release,"continue");
      const history=await waitFor(async()=>{const r=await read(api+"/"+id+"/history");if(!r.ok)return false;const h=await r.json() as {messages: Array<{role:string;text:string;operationId?:string}>};return h.messages.some(m=>m.role==="assistant"&&m.text.includes("WAIT_FOR_RELEASE"))?h:false},20000);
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
      const me=await (await read(prefix+"/api/auth/session")).json() as {sessionId:string};await ownerRequest(f.ownerSocket,"revoke",me.sessionId);expect((await read(api)).status).toBe(401);
      // Existing 5-second authorization heartbeat closes the idle stream; no
      // newer provider event and no cancellation are needed to revoke delivery.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const eof=await Promise.race([(async()=>{for(;;){const part=await live.read();if(part.done)return true}})(),new Promise<boolean>(resolve=>{deadline=setTimeout(()=>resolve(false),8000)})]);
        expect(eof).toBe(true);
      } finally { if(deadline!==undefined)clearTimeout(deadline); }
      const running=openDb(f.dbPath,{databaseRole:"interactive"});try{const chat=new OutwardAcpSessionRepository(running.raw).get(id)!.conversationId;
        expect(running.raw.prepare("SELECT COUNT(*) AS n FROM bridge_runs WHERE chat_id=? AND status='running'").get(chat)).toEqual({n:1});}finally{running.close()}
      await pair();writeFileSync(f.release,"continue");
      const retained=await waitFor(async()=>{const r=await read(api+"/"+id+"/history");if(!r.ok)return false;const h=await r.json() as {messages:Array<{role:string;text:string;operationId?:string}>};return h.messages.some(m=>m.role==="assistant"&&m.text.includes("WAIT_FOR_RELEASE second"))?h:false},20000);
      expect(retained.messages.filter(m=>m.role==="user"&&m.operationId===second)).toHaveLength(1);
    }finally{await f.close();rmSync(root,{recursive:true,force:true})}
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
      expect((await read(api)).status).toBe(401);expect((await read(base+"/assets/index-test.js")).status).toBe(401);
      expect(await (await read(base)).text()).toContain("Fixture managed sign-in");
      const credential=desk.issueCredential();const invalid=credential.slice(0,-1)+(credential.endsWith("0")?"1":"0");
      expect((await signIn(invalid)).status).toBe(401);
      const signed=await signIn(credential);expect(signed.status).toBe(200);
      const issuedCookie=signed.headers.get("set-cookie")!;expect(issuedCookie).toContain("HttpOnly");expect(issuedCookie).toContain("Path=/managed/desk");cookie=issuedCookie.split(";")[0]!;
      expect((await signIn(credential)).status).toBe(401);expect((await read(api,cookie+"0")).status).toBe(401);
      const page=await read(base);expect(await page.text()).toContain('data-api-base="/managed/desk"');expect((await read(base+"/assets/index-test.js")).status).toBe(200);
      const listed=await read(api);expect(listed.status,f.stderr()).toBe(200);
      const created=await post(api,"{}",{"Content-Type":"application/json"});expect(created.status).toBe(201);const {id}=await created.json() as {id:string};
      const operation=randomUUID(),form=new FormData();form.set("text","managed fixture message");
      const response=await post(api+"/"+id+"/prompt",form,{"Idempotency-Key":operation});expect(response.status).toBe(200);await response.text();
      const history=await waitFor(async()=>{const result=await read(api+"/"+id+"/history");if(!result.ok)return false;const h=await result.json() as {messages:Array<{role:string;text:string;operationId?:string}>};return h.messages.some(m=>m.role==="assistant"&&m.text.includes("managed fixture message"))?h:false},20000);
      expect(history.messages.filter(m=>m.operationId===operation&&m.role==="user")).toHaveLength(1);
      const me=await (await read(base+"/api/auth/session")).json() as {sessionId:string};desk.revoke(me.sessionId);expect((await read(api)).status).toBe(401);
      const fresh=await signIn(desk.issueCredential());expect(fresh.status).toBe(200);cookie=fresh.headers.get("set-cookie")!.split(";")[0]!;
      now+=5*60_000+1;expect((await read(api)).status).toBe(401);
    } finally { await f.close();rmSync(root,{recursive:true,force:true}) }
  },60000);
});
