import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, chmod, lstat, mkdir, writeFile, rm, readFile, symlink, rename, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { createLocalDeskPreview, ownerRequest, readLocalDeskConfig, readDeskRegistrationAuthorityForTest } from "../src/desk/localAuth.js";

const fsyncFault = vi.hoisted(() => ({ remaining: 0 }));
vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, fsyncSync(fd: number) {
    if (fsyncFault.remaining > 0 && --fsyncFault.remaining === 0) {
      throw Object.assign(new Error("injected fsync failure"), { code: "EIO" });
    }
    return real.fsyncSync(fd);
  } };
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { fsyncFault.remaining = 0; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function start(now = () => Date.now(), basePath = "/desk") {
  const dir = await mkdtemp(join(tmpdir(), "desk-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "owner.sock");
  const config = { installationId: "install-test-001", basePath, port: 0, socketPath };
  const desk = await createLocalDeskPreview(config, {
    now, sessionCustody: { statePath: join(dir, "auth", "sessions.json"), authority: "fixture" },
    authenticatedHandler(req, res, access) {
      res.end(JSON.stringify({ allowed: access.allows(req) }));
    },
  });
  cleanups.push(() => desk.close());
  return { ...desk, config, socketPath };
}
const json = { "content-type": "application/json", "x-desk-request": "1" };
async function mint(desk: Awaited<ReturnType<typeof start>>) {
  return ownerRequest(desk.socketPath, "pair") as Promise<{ code: string; expiresAt: number; url: string }>;
}
async function pair(desk: Awaited<ReturnType<typeof start>>, code: string, headers: Record<string,string> = {}) {
  return fetch(desk.origin + desk.config.basePath + "/api/auth/pair", {
    method: "POST", headers: { ...json, origin: desk.origin, ...headers },
    body: JSON.stringify({ code }),
  });
}
function rawRequest(origin: string, path: string, headers: string[]) {
  return new Promise<number>((resolve, reject) => {
    const r = request(origin, { path, headers }, res => {
      res.resume(); res.on("end", () => resolve(res.statusCode!));
    });
    r.on("error", reject); r.end();
  });
}
describe("standalone local Desk authority", () => {
  it("requires explicit opt-in and installation identity", () => {
    expect(() => readLocalDeskConfig({})).toThrow();
    expect(() => readLocalDeskConfig({ BRIDGE_DESK_ENABLED: "1" })).toThrow();
  });
  it("accepts only an explicit canonical HTTPS DNS origin while preserving default loopback configuration", () => {
    const env = { BRIDGE_DESK_ENABLED: "1", BRIDGE_DESK_INSTALLATION_ID: "fixture", BRIDGE_DESK_SOCKET: "/run/desk/owner.sock" };
    expect(readLocalDeskConfig(env)).not.toHaveProperty("publicOrigin");
    expect(readLocalDeskConfig({...env,BRIDGE_DESK_PUBLIC_ORIGIN:""})).toEqual(readLocalDeskConfig(env));
    for (const origin of ["https://desk.example.test", "https://team-1.example.test:8443", "https://localhost"]) {
      expect(readLocalDeskConfig({ ...env, BRIDGE_DESK_PUBLIC_ORIGIN: origin })).toMatchObject({ publicOrigin: origin });
    }
    for (const origin of ["http://desk.example.test", "HTTPS://desk.example.test", "https://Desk.example.test",
      "https://desk.example.test/", "https://desk.example.test/desk", "https://desk.example.test?x", "https://desk.example.test#x",
      "https://user:pass@desk.example.test", "https://desk.example.test:443", "https://desk.example.test:08443",
      "https://desk.example.test:0", "https://desk.example.test:65536", "https://desk.example.test.", "https://127.1",
      "https://0x7f000001", "https://desk..test", "https://-desk.test", "https://desk.test\nBAD=1",
      "https://café.example.test", "https://xn--caf-dma.example.test"]) {
      expect(() => readLocalDeskConfig({ ...env, BRIDGE_DESK_PUBLIC_ORIGIN: origin })).toThrow("Invalid Desk public HTTPS origin");
    }
  });
  it("prints help without credentials or listener configuration", () => {
    for (const flag of ["--help", "-h"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", "src/desk/localAuthCli.ts", "serve", flag], {
        env: { ...process.env, BRIDGE_DESK_ENABLED: "", BRIDGE_DESK_INSTALLATION_ID: "", BRIDGE_DESK_SOCKET: "" },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Usage: agent-bridge-desk-auth");
      expect(result.stderr).toBe("");
    }
  });
  it("pairs once over real HTTP with owner-only socket, rejects foreign origins and host aliases", async () => {
    const desk = await start();
    expect((await lstat(desk.socketPath)).mode & 0o777).toBe(0o600);
    const grant = await mint(desk);
    expect(grant.url).toBe(desk.origin + "/desk");
    const host = new URL(desk.origin).host;
    const sessionPath = "/desk/api/auth/session";
    expect(await rawRequest(desk.origin, sessionPath, ["Host", "localhost"])).toBe(403);
    expect(await rawRequest(desk.origin, sessionPath, ["Host", host, "Host", host])).toBe(403);
    expect(await rawRequest(desk.origin, sessionPath, ["Host", host, "Origin", desk.origin, "Origin", desk.origin])).toBe(403);
    expect(await rawRequest(desk.origin, "/desk/%2e%2e/api/auth/session", ["Host", host])).toBe(403);
    expect(await rawRequest(desk.origin, "/desk/%2fapi/auth/session", ["Host", host])).toBe(403);
    expect((await pair(desk, grant.code, { origin: "https://evil.invalid" })).status).toBe(403);
    expect((await pair(desk, grant.code, { "x-desk-request": "" })).status).toBe(403);
    const replies = await Promise.all([pair(desk, grant.code), pair(desk, grant.code)]);
    expect(replies.map(r => r.status).sort()).toEqual([200,401]);
    const accepted = replies.find(r => r.status === 200)!;
    const fullCookie = accepted.headers.get("set-cookie")!;
    expect(fullCookie).toContain("HttpOnly");
    expect(fullCookie).toContain("SameSite=Strict");
    expect(fullCookie).toContain("Path=/desk");
    const cookie = fullCookie.split(";")[0];
    const sessionUrl = desk.origin + "/desk/api/auth/session";
    expect((await fetch(sessionUrl)).status).toBe(401);
    const session = await (await fetch(sessionUrl, { headers: { cookie } })).json();
    expect(session.installationId).toBe("install-test-001");
    expect(await (await fetch(desk.origin + "/desk/api/work", { headers: { cookie } })).json()).toEqual({ allowed: true });
    expect((await fetch(desk.origin + "/pair", { method: "POST", headers: { ...json, origin: desk.origin }, body: "{}" })).status).toBe(404);
    const visible = JSON.stringify(await ownerRequest(desk.socketPath, "sessions"));
    expect(visible).toContain(session.sessionId);
    expect(visible).not.toContain(cookie.split("=")[1]);
    expect(visible).not.toContain(grant.code);
    const signOutUrl = desk.origin + "/desk/api/auth/sign-out";
    expect((await fetch(signOutUrl, { method: "POST", headers: { ...json, cookie }, body: "{}" })).status).toBe(403);
    expect((await fetch(signOutUrl, { method: "POST", headers: { ...json, cookie, origin: "http://127.0.0.1:9999" }, body: "{}" })).status).toBe(403);
    const signedOut = await fetch(signOutUrl, { method: "POST", headers: { ...json, cookie, origin: desk.origin }, body: "{}" });
    expect(signedOut.status).toBe(200);
    expect(signedOut.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await fetch(sessionUrl, { headers: { cookie } })).status).toBe(401);
    const second = await pair(desk, (await mint(desk)).code);
    const secondCookie = second.headers.get("set-cookie")!.split(";")[0];
    const secondSession = await second.json();
    await ownerRequest(desk.socketPath, "revoke", secondSession.sessionId);
    expect((await fetch(sessionUrl, { headers: { cookie: secondCookie } })).status).toBe(401);
  });
  it("remembers the same device across restarts, renews on use, and persists sign-out/revocation", async () => {
    const parent = await mkdtemp(join(tmpdir(), "desk-durable-"));
    cleanups.push(() => rm(parent, { recursive: true, force: true }));
    const statePath = join(parent, "auth", "sessions.json");
    const socketPath = join(parent, "owner.sock");
    let now = 100_000;
    const DAY = 24 * 60 * 60_000;
    const HOUR = 60 * 60_000;
    const opts = { now: () => now, sessionCustody: { statePath, authority: "fixture-host-and-registration" } };
    const config = { installationId: "durable-001", basePath: "/desk", port: 0, socketPath };
    let desk = await createLocalDeskPreview(config, opts);
    cleanups.push(() => desk.close());
    config.port = desk.port;
    function owner() { return ownerRequest(socketPath, "pair") as Promise<{code: string; expiresAt: number}>; }
    const approve = async (code: string) => fetch(desk.origin + "/desk/api/auth/pair", {
      method: "POST", headers: { ...json, origin: desk.origin }, body: JSON.stringify({ code }),
    });
    const read = (cookie: string) => fetch(desk.origin + "/desk/api/auth/session", { headers: { cookie } });
    const restart = async () => { await desk.close(); desk = await createLocalDeskPreview(config, opts); };
    const expired = await owner();
    now = expired.expiresAt + 1;
    expect((await approve(expired.code)).status).toBe(401);
    const grant = await owner();
    const first = await approve(grant.code);
    expect(first.status).toBe(200);
    const cookie = first.headers.get("set-cookie")!.split(";")[0];
    const firstSession = await first.json();
    expect(firstSession.expiresAt - now).toBe(30 * DAY);
    const original = await readFile(statePath, "utf8");
    expect(original).not.toContain(cookie.split("=")[1]);
    expect(original).not.toContain(grant.code);
    expect((await lstat(statePath)).mode & 0o777).toBe(0o600);
    expect((await lstat(join(parent, "auth"))).mode & 0o777).toBe(0o700);
    const inode = (await lstat(statePath)).ino;
    now += HOUR / 2;
    expect((await read(cookie)).status).toBe(200);
    expect((await lstat(statePath)).ino).toBe(inode);
    now += 9 * HOUR;
    const renewed = await read(cookie);
    expect(renewed.status).toBe(200);
    expect(renewed.headers.get("set-cookie")).toContain("Max-Age=2592000");
    const renewedSession = await renewed.json();
    expect(renewedSession.expiresAt - now).toBe(30 * DAY);
    expect((await lstat(statePath)).ino).not.toBe(inode);
    await restart();
    expect((await read(cookie)).status).toBe(200);
    const second = await approve((await owner()).code);
    const secondCookie = second.headers.get("set-cookie")!.split(";")[0];
    const secondSession = await second.json();
    await ownerRequest(socketPath, "revoke", secondSession.sessionId);
    await restart();
    expect((await read(secondCookie)).status).toBe(401);
    expect((await read(cookie)).status).toBe(200);
    const signedOut = await fetch(desk.origin + "/desk/api/auth/sign-out", {
      method: "POST", headers: { ...json, cookie, origin: desk.origin }, body: "{}",
    });
    expect(signedOut.status).toBe(200);
    await restart();
    expect((await read(cookie)).status).toBe(401);
    const third = await approve((await owner()).code);
    const thirdCookie = third.headers.get("set-cookie")!.split(";")[0];
    const thirdSession = await third.json();
    now = thirdSession.expiresAt + 1;
    await restart();
    expect((await read(thirdCookie)).status).toBe(401);
  });
  it("binds remembered devices to exact host, installation, origin and every root authority publication", async () => {
    const parent = await mkdtemp(join(tmpdir(), "desk-authority-"));
    cleanups.push(() => rm(parent, { recursive: true, force: true }));
    const socketPath = join(parent, "owner.sock"), statePath = join(parent, "auth", "sessions.json");
    const registration = join(parent, "defaults"), machine = join(parent, "machine-id");
    await writeFile(registration, "authority A", { mode: 0o600 });
    await writeFile(machine, "a".repeat(32) + "\n", { mode: 0o644 });
    const authority = () => readDeskRegistrationAuthorityForTest(registration, machine, process.getuid!());
    const config = { installationId: "scope-001", basePath: "/desk", port: 0, socketPath };
    const open = async () => createLocalDeskPreview(config, { sessionCustody: { statePath, authority: await authority() } });
    let desk = await open(); cleanups.push(() => desk.close()); config.port = desk.port;
    const pair = async () => {
      const {code} = await ownerRequest(socketPath,"pair") as {code:string};
      const result = await fetch(desk.origin + config.basePath + "/api/auth/pair", { method:"POST",
        headers:{...json,origin:desk.origin},body:JSON.stringify({code}) });
      expect(result.status).toBe(200);
      return result.headers.get("set-cookie")!.split(";")[0];
    };
    const read = (cookie:string) => fetch(desk.origin + config.basePath + "/api/auth/session",{headers:{cookie}});
    const restart = async () => { await desk.close(); desk = await open(); };
    const first = await pair();
    const initialAuthority = await authority();
    // Ordinary release switch and DB-only backup/restore don't rewrite the
    // root registration or its separate auth state.
    const db = join(parent, "bridge.sqlite"), backup = join(parent, "backup.sqlite");
    await writeFile(db, "old database"); await copyFile(db, backup);
    await writeFile(db, "new database"); await copyFile(backup, db);
    await restart();
    expect(await authority()).toBe(initialAuthority);
    expect((await read(first)).status).toBe(200);
    // Root atomically replaces the private defaults on A->B->A. B can fail
    // before its HTTP process ever starts, so no in-memory observation of B.
    await desk.close();
    for (const data of ["authority B","authority A"]) {
      await writeFile(registration + ".tmp", data, { mode: 0o600 });
      await rename(registration + ".tmp", registration);
    }
    expect(await authority()).not.toBe(initialAuthority);
    desk = await open();
    expect((await read(first)).status).toBe(401);
    const second = await pair();
    await desk.close();
    await writeFile(machine, "b".repeat(32) + "\n", { mode: 0o644 });
    desk = await open();
    expect((await read(second)).status).toBe(401);
    const third = await pair();
    config.basePath = "/other";
    await restart();
    expect((await read(third)).status).toBe(401);
    config.basePath = "/desk";
    await restart();
    expect((await read(third)).status).toBe(401);
    const fourth = await pair();
    const saved = await readFile(statePath, "utf8");
    // Restoring conversation state cannot restore a revoked sibling auth
    // session. A copied auth file on another installation cannot authorize it.
    const sessions = await ownerRequest(socketPath,"sessions") as Array<{sessionId:string}>;
    await ownerRequest(socketPath,"revoke",sessions[0].sessionId);
    await copyFile(backup, db);
    await restart(); expect((await read(fourth)).status).toBe(401);
    await desk.close();
    await writeFile(statePath,saved,{mode:0o600});
    config.installationId = "scope-002";
    desk = await open();
    expect((await read(fourth)).status).toBe(401);
    expect(await ownerRequest(socketPath,"sessions")).toEqual([]);
  });
  it("does not acknowledge a failed durable pair or revocation; bounds remembered devices", async () => {
    const parent = await mkdtemp(join(tmpdir(), "desk-durable-failure-"));
    cleanups.push(() => rm(parent, { recursive:true,force:true }));
    const statePath = join(parent, "auth", "sessions.json"), socketPath = join(parent, "owner.sock");
    const desk = await createLocalDeskPreview({installationId:"failure",basePath:"/desk",port:0,socketPath},
      {sessionCustody:{statePath,authority:"fixture"}});
    cleanups.push(() => desk.close());
    const approve = async () => {
      const {code} = await ownerRequest(socketPath,"pair") as {code:string};
      return fetch(desk.origin+"/desk/api/auth/pair",{method:"POST",headers:{...json,origin:desk.origin},body:JSON.stringify({code})});
    };
    const first = await approve();
    const cookie = first.headers.get("set-cookie")!.split(";")[0];
    const firstSession = await first.json();
    for(let n=1;n<16;n++) expect((await approve()).status).toBe(200);
    expect((await approve()).status).toBe(429);
    expect((await ownerRequest(socketPath,"sessions") as unknown[]).length).toBe(16);
    // Substitution of the state by another process, even with mode 0600,
    // makes a durable revocation ambiguous; deny all in-memory authority.
    const saved = await readFile(statePath,"utf8");
    await writeFile(statePath+".new",saved,{mode:0o600});
    await rename(statePath+".new",statePath);
    await expect(ownerRequest(socketPath,"revoke",firstSession.sessionId)).rejects.toThrow();
    expect((await fetch(desk.origin+"/desk/api/auth/session",{headers:{cookie}})).status).toBe(503);
    await expect(ownerRequest(socketPath,"pair")).rejects.toThrow();
  });
  it("never issues a bearer when the durable state is substituted before pair", async () => {
    const parent = await mkdtemp(join(tmpdir(), "desk-pair-failure-"));
    cleanups.push(() => rm(parent,{recursive:true,force:true}));
    const socketPath = join(parent,"owner.sock"), statePath=join(parent,"auth","sessions.json");
    const desk=await createLocalDeskPreview({installationId:"pair-failure",basePath:"/desk",port:0,socketPath},
      {sessionCustody:{statePath,authority:"fixture"}});
    cleanups.push(() => desk.close());
    const {code}=await ownerRequest(socketPath,"pair") as {code:string};
    await rename(statePath,statePath+".old");
    const response=await fetch(desk.origin+"/desk/api/auth/pair",{method:"POST",headers:{...json,origin:desk.origin},body:JSON.stringify({code})});
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
    await expect(ownerRequest(socketPath,"sessions")).rejects.toThrow();
  });
  it("never acknowledges pair or revoke before both file and directory fsync", async () => {
    const parent=await mkdtemp(join(tmpdir(),"desk-fsync-"));
    cleanups.push(()=>rm(parent,{recursive:true,force:true}));
    const socketPath=join(parent,"owner.sock"),statePath=join(parent,"auth","sessions.json");
    const opts={sessionCustody:{statePath,authority:"fixture"}};
    const config={installationId:"fsync-failure",basePath:"/desk",port:0,socketPath};
    let desk=await createLocalDeskPreview(config,opts);config.port=desk.port;
    cleanups.push(()=>desk.close());
    const pair=async()=>{
      const {code}=await ownerRequest(socketPath,"pair") as {code:string};
      return fetch(desk.origin+"/desk/api/auth/pair",{method:"POST",headers:{...json,origin:desk.origin},body:JSON.stringify({code})});
    };
    const read=(cookie:string)=>fetch(desk.origin+"/desk/api/auth/session",{headers:{cookie}});
    const restart=async()=>{await desk.close();desk=await createLocalDeskPreview(config,opts)};
    // Fail before rename: no bearer, no admitted hash, fail closed until
    // restart. Normal previously committed sessions would survive.
    const before=await readFile(statePath,"utf8");
    fsyncFault.remaining=1;
    const failed=await pair();
    expect(failed.ok).toBe(false);
    expect(failed.headers.get("set-cookie")).toBeNull();
    expect(await readFile(statePath,"utf8")).toBe(before);
    await expect(ownerRequest(socketPath,"sessions")).rejects.toThrow();
    // Simulate a previous killed writer's unpublished stage. The next
    // exclusive owner discards it and never adopts its bytes as authority.
    await writeFile(statePath+".new","unpublished",{mode:0o600});
    await restart();
    await expect(lstat(statePath+".new")).rejects.toThrow();
    expect(await ownerRequest(socketPath,"sessions")).toEqual([]);
    const accepted=await pair();expect(accepted.ok).toBe(true);
    const cookie=accepted.headers.get("set-cookie")!.split(";")[0];
    const session=await accepted.json();
    // Fail after rename: the outcome is unacknowledged, not asserted durable.
    // In this fixture the rename is visible after a normal process restart;
    // following a power loss it might not survive, hence owner must retry.
    fsyncFault.remaining=2;
    await expect(ownerRequest(socketPath,"revoke",session.sessionId)).rejects.toThrow();
    expect((await read(cookie)).status).toBe(503);
    await restart();
    expect((await read(cookie)).status).toBe(401);
    await ownerRequest(socketPath,"revoke",session.sessionId);
  });
  it("refuses corrupt or unsafe remembered-device state before serving", async () => {
    const parent = await mkdtemp(join(tmpdir(), "desk-durable-corrupt-"));
    cleanups.push(() => rm(parent, { recursive: true, force: true }));
    const stateDir = join(parent, "auth");
    const statePath = join(stateDir, "sessions.json");
    const socketPath = join(parent, "owner.sock");
    await mkdir(stateDir, { mode: 0o700 });
    const opts = { sessionCustody: { statePath, authority: "fixture" } };
    const config = { installationId: "corrupt-001", basePath: "/desk", port: 0, socketPath };
    await writeFile(statePath, "{broken", { mode: 0o600 });
    await expect(createLocalDeskPreview(config, opts).then(async preview => { await preview.close(); return preview; })).rejects.toThrow();
    await rm(statePath);
    await writeFile(join(parent, "sentinel"), "untouched", { mode: 0o600 });
    await symlink(join(parent, "sentinel"), statePath);
    await expect(createLocalDeskPreview(config, opts).then(async preview => { await preview.close(); return preview; })).rejects.toThrow();
    expect(await readFile(join(parent, "sentinel"), "utf8")).toBe("untouched");
  });
  it("refuses an owner-only directory under a writable nonsticky ancestor before opening the socket", async () => {
    const ancestor = await mkdtemp(join(tmpdir(), "desk-auth-"));
    cleanups.push(() => rm(ancestor, { recursive: true, force: true }));
    await chmod(ancestor, 0o777);
    const dir = join(ancestor, "private");
    await mkdir(dir, { mode: 0o700 });
    const socketPath = join(dir, "owner.sock");
    await writeFile(socketPath, "sentinel", { mode: 0o600 });
    await expect(ownerRequest(socketPath, "sessions")).rejects.toThrow("trusted ancestors");
    await expect(createLocalDeskPreview({ installationId: "test-001", basePath: "/desk", port: 0, socketPath }, { sessionCustody: { statePath: join(dir, "auth", "sessions.json"), authority: "fixture" } })).rejects.toThrow("trusted ancestors");
  });
  it("leaves a pre-existing real owner socket and its listener intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "desk-auth-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "owner.sock");
    const existing = createServer((_req, res) => res.end(JSON.stringify({ original: true })));
    await new Promise<void>((resolve, reject) => {
      existing.once("error", reject);
      existing.listen(socketPath, resolve);
    });
    cleanups.push(() => new Promise<void>(resolve => existing.close(() => resolve())));
    await chmod(socketPath, 0o600);
    const before = await lstat(socketPath);
    await expect(createLocalDeskPreview({ installationId: "test-001", basePath: "/desk", port: 0, socketPath }, { sessionCustody: { statePath: join(dir, "auth", "sessions.json"), authority: "fixture" } })).rejects.toThrow();
    const after = await lstat(socketPath);
    expect(after.ino).toBe(before.ino);
    expect(after.dev).toBe(before.dev);
    expect(await ownerRequest(socketPath, "sessions")).toEqual({ original: true });
  });
  it("rejects unsafe owner directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "desk-auth-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o755);
    await expect(createLocalDeskPreview({ installationId: "test-001", basePath: "/desk", port: 0, socketPath: join(dir,"owner.sock") }, { sessionCustody: { statePath: join(dir, "auth", "sessions.json"), authority: "fixture" } })).rejects.toThrow();
  });
});
