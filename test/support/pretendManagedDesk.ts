import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { createDeskConversationHandlerForTest } from "../../src/desk/localHost.js";

/** Only a test host: a different sign-in contract, not another production
 * authentication scheme, permission source, or managed receipt owner. */
export async function createPretendManagedDesk(handler: ReturnType<typeof createDeskConversationHandlerForTest>, base: string, port = 0, now = Date.now) {
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(base)) throw new Error("Invalid fixture base");
  const key = randomBytes(32);
  const sign = (purpose: string, value: string) => createHmac("sha256", key).update(purpose+":"+value).digest("hex");
  const token = () => randomBytes(32).toString("hex");
  const credentials = new Set<string>();
  const sessions = new Map<string, number>();
  const ttl=5*60_000;
  const cookieName="fixture_managed_session";
  let origin="",host="",closed=false;
  function encode(purpose:string,id:string,expiresAt:number){const value=id+"."+expiresAt;return value+"."+sign(purpose,value)}
  function decode(purpose:string, value:unknown){
    if(typeof value!=="string")return null;
    const match=/^([a-f0-9]{64})\.(\d{1,16})\.([a-f0-9]{64})$/.exec(value);
    if(!match)return null;
    const [,id,expiry,sig]=match,expiresAt=Number(expiry);
    if(!id || !expiry || !sig || !Number.isSafeInteger(expiresAt) || expiresAt<=now() || !timingSafeEqual(Buffer.from(sig,"hex"),Buffer.from(sign(purpose,id+"."+expiry),"hex")))return null;
    return {id,expiresAt};
  }
  const header=(req:IncomingMessage,name:string)=>{const values=req.headersDistinct[name];return values?.length===1?values[0]:undefined};
  function safe(req:IncomingMessage){
    const path=req.url?.split("?")[0];
    return !closed && header(req,"host")===host && (req.headersDistinct.origin===undefined || header(req,"origin")===origin) &&
      !!path && (path===base || path.startsWith(base+"/")) && !/[\\%]/.test(path) && !path.split("/").some(part=>part==="."||part==="..");
  }
  function session(req:IncomingMessage){
    if(!safe(req))return null;
    const supplied=header(req,"cookie")?.split(";").map(x=>x.trim()).filter(x=>x.startsWith(cookieName+"="))??[];
    if(supplied.length!==1)return null;
    const decoded=decode("session",supplied[0]!.slice(cookieName.length+1));
    return decoded && sessions.get(decoded.id)===decoded.expiresAt ? decoded : null;
  }
  const allows=(req:IncomingMessage)=>session(req)!==null;
  const reply=(res:ServerResponse,status:number,body:unknown)=>{res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});res.end(JSON.stringify(body))};
  async function body(req:IncomingMessage){
    if(header(req,"content-type")?.split(";")[0]!=="application/json")throw new Error("JSON required");
    let bytes=0;const parts:Buffer[]=[];
    for await(const chunk of req){bytes+=chunk.length;if(bytes>2048)throw new Error("body exceeds bound");parts.push(chunk)}
    const value:unknown=JSON.parse(Buffer.concat(parts).toString("utf8"));
    if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("object required");return value as Record<string,unknown>;
  }
  function signInPage(res:ServerResponse){
    const nonce=token();
    // Base was strictly validated above, no user-controlled markup or script.
    res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Content-Security-Policy":`default-src 'none';script-src 'nonce-${nonce}';connect-src 'self';base-uri 'none';form-action 'none';frame-ancestors 'none'`});
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Fixture managed sign-in</title></head><body><h1>Fixture managed sign-in</h1><form id="managed-signin"><label for="managed-credential">One-time sign-in credential</label><input id="managed-credential" type="password" maxlength="160" autocomplete="off" required><button type="submit">Sign in</button></form><p role="status" id="managed-message"></p><script nonce="${nonce}">document.getElementById('managed-signin').addEventListener('submit',async e=>{e.preventDefault();const input=document.getElementById('managed-credential');const r=await fetch('${base}/api/auth/fixture-sign-in',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Desk-Request':'1'},body:JSON.stringify({credential:input.value})});input.value='';if(r.ok)location.replace('${base}');else document.getElementById('managed-message').textContent='Sign-in refused';});</script></body></html>`);
  }
  async function route(req:IncomingMessage,res:ServerResponse){
    res.setHeader("Cache-Control","no-store");res.setHeader("Referrer-Policy","no-referrer");res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("X-Frame-Options","DENY");
    if(!safe(req)){reply(res,403,{error:"Forbidden"});return}
    const path=req.url!.split("?")[0];
    if(req.method!=="GET"&&req.method!=="HEAD"&&(header(req,"origin")!==origin||header(req,"x-desk-request")!=="1")){reply(res,403,{error:"Forbidden"});return}
    if(req.method==="POST"&&path===base+"/api/auth/fixture-sign-in"){
      const decoded=decode("credential",(await body(req)).credential);
      if(!decoded||!credentials.delete(decoded.id)){reply(res,401,{error:"Sign-in refused"});return}
      const id=token(),expiresAt=now()+ttl;sessions.set(id,expiresAt);
      res.setHeader("Set-Cookie",`${cookieName}=${encode("session",id,expiresAt)}; Path=${base}; HttpOnly; SameSite=Strict; Max-Age=${ttl/1000}`);
      reply(res,200,{sessionId:id,expiresAt});return;
    }
    const current=session(req);
    if(req.method==="GET"&&path===base+"/api/auth/session"){
      reply(res,current?200:401,current?{sessionId:current.id,expiresAt:current.expiresAt}:{error:"Sign-in required"});return;
    }
    if(req.method==="POST"&&path===base+"/api/auth/sign-out"){
      await body(req);if(!current||!allows(req)){reply(res,401,{error:"Sign-in required"});return}
      sessions.delete(current.id);res.setHeader("Set-Cookie",`${cookieName}=; Path=${base}; HttpOnly; SameSite=Strict; Max-Age=0`);reply(res,200,{signedOut:true});return;
    }
    if(!current){if(req.method==="GET"&&path===base)signInPage(res);else reply(res,401,{error:"Sign-in required"});return}
    await handler.authenticated(req,res,{allows});
  }
  const server=createServer({maxHeaderSize:8192,headersTimeout:5000,requestTimeout:10000},(req,res)=>{void route(req,res).catch(()=>{if(!res.headersSent)reply(res,400,{error:"Request refused"});else res.destroy()})});
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(port,"127.0.0.1",()=>{server.off("error",reject);resolve()})});
  const actualPort=(server.address() as AddressInfo).port;host="127.0.0.1:"+actualPort;origin="http://"+host;handler.setOrigin(origin);
  return {origin,port:actualPort,
    issueCredential(){const id=token();credentials.add(id);return encode("credential",id,now()+ttl)},
    revoke(sessionId:string){sessions.delete(sessionId)},
    async close(){if(closed)return;closed=true;credentials.clear();sessions.clear();await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections()});await handler.close()},
  };
}
