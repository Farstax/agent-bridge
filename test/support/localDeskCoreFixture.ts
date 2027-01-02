import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { openDb } from "../../src/db.js";
import { connectLocalAcpForTest, currentLocalAcpSocketIdentityForTest, sameLocalAcpSocketIdentity, type LocalDeskAcpTransport } from "../../src/desk/localAcpTransport.js";
import { createLocalDeskHostForTest, createDeskConversationHandlerForTest } from "../../src/desk/localHost.js";
import { loadDeskAssets } from "../../src/desk/localAssets.js";
import { createPretendManagedDesk } from "./pretendManagedDesk.js";

/** Test-only build artifact from actual dist output, using the production asset verifier. */
export function fixtureAssetRoot(root: string, builtDeskDist: string) {
  const dir = join(root,"desk","dist"); mkdirSync(join(root,"desk"),{recursive:true});
  cpSync(builtDeskDist,dir,{recursive:true});
  const names = ["index.html", "THIRD-PARTY-NOTICES.txt", ...readdirSync(join(dir,"assets")).map(name=>"assets/"+name)];
  writeFileSync(join(root,"manifest.json"),JSON.stringify({schema_version:1,files:names.map(name=>{
    const bytes=readFileSync(join(dir,name));return {path:"desk/dist/"+name,size:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),type:"file"};
  })}));
  return root;
}

/** Real Core outward stdio, actual AF_UNIX transport, fake native provider.
 * The independent socket listener owns ACP child processes, not Desk. Closing a
 * browser/Desk transport closes the FD; never kill accepted work on that path. */
export async function createLocalDeskCoreFixture(builtDeskDist: string, options: { models?: boolean; schedules?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"desk-core-fixture-")));
  const cwd = join(root,"workspace"), auth = join(root,"auth"), home = join(root,"home"), assetsRoot=join(root,"release");
  for(const dir of [cwd,auth,home,assetsRoot])mkdirSync(dir,{mode:0o700});
  const dbPath=join(root,"bridge.sqlite"), started=join(root,"provider-started"), release=join(root,"provider-release"), providerStore=join(root,"provider-sessions.json");
  openDb(dbPath,{databaseRole:"interactive"}).close();
  mkdirSync(join(home,".codex"));writeFileSync(join(home,".codex","auth.json"),"{}");
  const assets=loadDeskAssets(fixtureAssetRoot(assetsRoot,builtDeskDist));
  const socketPath=join(root,"acp.sock"), ownerSocket=join(auth,"owner.sock"), uid=process.getuid?.();
  if(uid===undefined)throw new Error("Unix fixture requires uid");
  const custody={path:socketPath,directoryRoot:root,directoryUid:uid,runtimeUid:uid};
  const children=new Set<ChildProcessWithoutNullStreams>(); const sockets=new Set<Socket>(); let stderr="";
  const server=createServer(socket=>{
    sockets.add(socket);
    const child=spawn(process.execPath,["--import","tsx","src/acpServer/stdio.ts"],{cwd:process.cwd(),env:{
      PATH:process.env.PATH,HOME:home,NODE_ENV:"test",DB_PATH:dbPath,BRIDGE_PROJECT_DIR:cwd,
      BRIDGE_PROVIDER_LOCK:"codex",INTERACTIVE_CLI_CHAIN:"codex",CODEX_ACP_COMMAND:process.execPath,
      CODEX_ACP_ARGS:`${join(process.cwd(),"node_modules/tsx/dist/cli.mjs")} ${join(process.cwd(),"test/support/fakeAcpAgent.ts")}`,
      ...(options.schedules ? { BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED:"1" } : {}),
      ...(options.models ? { FAKE_ACP_MODELS:"1",FAKE_ACP_CONFIG_LOG:join(root,"config.jsonl") } : {}),
      FAKE_ACP_STORE:providerStore,FAKE_ACP_STARTED_FILE:started,FAKE_ACP_RELEASE_FILE:release,FAKE_ACP_DESK_ARTIFACT:"1",
    },stdio:["pipe","pipe","pipe"]});
    children.add(child);child.once("exit",()=>{children.delete(child);socket.end()});
    child.stderr.on("data",c=>{stderr=(stderr+String(c)).slice(-8192)});
    child.stdin.on("error",()=>{});socket.on("error",()=>{});
    socket.pipe(child.stdin);child.stdout.pipe(socket);
    socket.once("close",()=>{sockets.delete(socket);socket.unpipe(child.stdin);child.stdin.end();child.stdout.unpipe(socket);child.stdout.resume()});
  });
  try {
    await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(socketPath,()=>{server.off("error",reject);resolve()})});chmodSync(socketPath,0o600);
  } catch(error) { server.close(); rmSync(root,{recursive:true,force:true}); throw error; }
  const currentSocket=()=>currentLocalAcpSocketIdentityForTest(custody,path=>lstatSync(path,{bigint:true}));
  const installationId="isolated-desk-fixture";
  const desks=new Set<{close():Promise<void>}>();
  const hostOptions = {assets,cwd,sessionCustody:{statePath:join(root,"desk-sessions","sessions.json"),authority:"fixture-host-registration"},captureRuntime(){
    const identity=currentSocket();if(!identity)return null;
    return {current:()=>sameLocalAcpSocketIdentity(identity,currentSocket()),
      openTransport:()=>connectLocalAcpForTest({...custody,timeoutMs:5000,readStat:path=>lstat(path,{bigint:true}),createSocket:()=>new Socket()}),
      // Source fixture is deliberately unstamped. Production verifies the
      // actual release stamp; this fixture proves exact socket and real Core.
      verifyInitialized:(transport: import("../../src/desk/deskAcpClient.js").DeskAcpTransport,stamp:unknown)=>(stamp===undefined || (stamp && typeof stamp==="object" && (stamp as {status?:unknown}).status==="unavailable")) === true && sameLocalAcpSocketIdentity(identity,(transport as LocalDeskAcpTransport).socketIdentity),
    };
  }};
  return {root,cwd,dbPath,started,release,providerStore,ownerSocket,installationId, stderr:()=>stderr,
    async startDesk(port=0,basePath="/desk",options: { publicOrigin?: string; now?: () => number } = {}) {
      const desk=await createLocalDeskHostForTest({installationId,basePath,port,socketPath:ownerSocket,publicOrigin:options.publicOrigin},{...hostOptions,now:options.now});
      desks.add(desk);return desk;
    },
    async startPretendManagedDesk(port=0,basePath="/managed/desk",now=Date.now) {
      const handler=createDeskConversationHandlerForTest({installationId:"fixture-managed-installation",basePath},hostOptions);
      const desk=await createPretendManagedDesk(handler,basePath,port,now);
      desks.add(desk);return desk;
    },
    async close(){
      if(!existsSync(release))writeFileSync(release,"continue");
      await Promise.all([...desks].map(desk=>desk.close()));
      for(const socket of sockets)socket.destroy();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      await Promise.all([...children].map(async child=>{
        if(child.exitCode!==null||child.signalCode!==null)return;
        child.stdin.end();const timer=setTimeout(()=>child.kill("SIGTERM"),5000);await once(child,"exit");clearTimeout(timer);
      }));
      rmSync(root,{recursive:true,force:true});
    },
  };
}
