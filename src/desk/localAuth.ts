import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, realpath, unlink } from "node:fs/promises";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";

const PAIR_TTL = 5 * 60_000;
const SESSION_TTL = 30 * 24 * 60 * 60_000;
const SESSION_RENEW_INTERVAL = 60 * 60_000;
// The fixed SQLite rollout inventory never backs up/restores this sibling.
const DESK_STATE_PATH = "/var/lib/agent-bridge/interactive/.desk-auth/sessions.json";
const MAX_STATE_BYTES = 16_384;
const MAX_CODES = 8;
const MAX_SESSIONS = 16;
const MAX_BODY = 2048;
const token = () => randomBytes(32).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export interface LocalDeskConfig {
  installationId: string;
  basePath: string;
  port: number;
  socketPath: string;
  /** Optional fixed external HTTPS DNS origin; the listener stays loopback. */
  publicOrigin?: string;
}
interface LocalDeskSession {
  installationId: string;
  sessionId: string;
  expiresAt: number;
}
export interface LocalDeskAccess {
  session(req: IncomingMessage): LocalDeskSession | undefined;
  // Read again on every stream delivery/heartbeat, not just when opened.
  allows(req: IncomingMessage): boolean;
}
type Handler = (req: IncomingMessage, res: ServerResponse, access: LocalDeskAccess) => void | Promise<void>;
export interface LocalDeskSessionCustody {
  statePath: string;
  /** Hash of the trusted host and exact root-owned authority publication. */
  authority: string;
}
interface PreviewOptions {
  sessionCustody: LocalDeskSessionCustody;
  now?: () => number;
  pairingHandler?: Handler;
  authenticatedHandler?: Handler;
}

function validPublicOrigin(origin: string): boolean {
  // Keep the same deliberately narrow ASCII DNS grammar as the root
  // registration owner. No normalization or forwarded-header authority.
  const match = /^https:\/\/([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?$/.exec(origin);
  if (!match || match[0] !== origin) return false;
  const labels = match[1].split(".");
  if (!/^[a-z]/.test(labels.at(-1)!) || labels.some(label =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.startsWith("xn--"))) return false;
  if (match[2] && (Number(match[2]) > 65535 || Number(match[2]) === 443)) return false;
  try { return new URL(origin).origin === origin; } catch { return false; }
}

function validateConfig(config: LocalDeskConfig): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(config.installationId)) throw new Error("Desk requires an installation ID from the installer");
  if (!/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(config.basePath)) throw new Error("Invalid Desk base path");
  if (!Number.isSafeInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error("Invalid Desk port");
  if (!isAbsolute(config.socketPath) || normalize(config.socketPath) !== config.socketPath) throw new Error("Desk requires an absolute owner socket path");
  if (config.publicOrigin !== undefined && !validPublicOrigin(config.publicOrigin)) throw new Error("Invalid Desk public HTTPS origin");
}

export function readLocalDeskConfig(env: NodeJS.ProcessEnv): LocalDeskConfig {
  if (env.BRIDGE_DESK_ENABLED !== "1") throw new Error("Standalone Desk is disabled; set BRIDGE_DESK_ENABLED=1 to opt in");
  const config = {
    installationId: env.BRIDGE_DESK_INSTALLATION_ID ?? "",
    basePath: env.BRIDGE_DESK_BASE_PATH ?? "/desk",
    port: Number(env.BRIDGE_DESK_PORT ?? "8765"),
    socketPath: env.BRIDGE_DESK_SOCKET ?? "",
    ...(env.BRIDGE_DESK_PUBLIC_ORIGIN ? { publicOrigin: env.BRIDGE_DESK_PUBLIC_ORIGIN } : {}),
  };
  validateConfig(config);
  return config;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function respond(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (header(req, "content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new Error("JSON required");
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY) throw new Error("Body too large");
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Object required");
  return value as Record<string, unknown>;
}

function listen(server: Server, options: { port: number; host: string } | { path: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options, () => { server.off("error", reject); resolve(); });
  });
}
async function stop(server: Server): Promise<void> {
  await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function verifyTrustedAncestors(directory: string): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(directory) || normalize(directory) !== directory) {
    throw new Error("Desk requires a canonical private directory");
  }
  const ancestors: string[] = [];
  for (let path = dirname(directory); ; path = dirname(path)) {
    ancestors.unshift(path);
    if (dirname(path) === path) break;
  }
  for (const path of ancestors) {
    const info = await lstat(path);
    const writableByOthers = (info.mode & 0o022) !== 0;
    const rootSticky = info.uid === 0 && (info.mode & 0o1000) !== 0;
    if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) ||
        (writableByOthers && !rootSticky)) throw new Error("Desk requires trusted ancestors");
  }
}
async function verifyPrivateDirectory(directory: string): Promise<void> {
  await verifyTrustedAncestors(directory);
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700 ||
      await realpath(directory) !== directory) {
    throw new Error("Desk requires a real owner-only (0700) directory");
  }
}
async function verifySocketDirectory(socketPath: string): Promise<void> {
  if (!isAbsolute(socketPath) || normalize(socketPath) !== socketPath) throw new Error("Desk owner socket requires a canonical path");
  await verifyPrivateDirectory(dirname(socketPath));
}
const identity = (info: BigIntStats) => [info.dev, info.ino, info.ctimeNs].map(String).join(":");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** The config file is root-owned, atomically replaced only on a different
 * authority. Its exact inode/ctime changes even if the intervening HTTP
 * start fails, so A -> B -> A never revives A's old browser cookie. */
async function registrationAuthority(registration: string, machine: string, uid: number): Promise<string> {
  await verifyTrustedAncestors(registration);
  await verifyTrustedAncestors(machine);
  const config = lstatSync(registration, { bigint: true });
  const host = lstatSync(machine, { bigint: true });
  if (!config.isFile() || config.uid !== BigInt(uid) || config.nlink !== 1n || (config.mode & 0o777n) !== 0o600n ||
      !host.isFile() || host.uid !== BigInt(uid) || (host.mode & 0o022n) !== 0n || host.size > 128n) {
    throw new Error("Desk registration authority unavailable");
  }
  const machineId = readFileSync(machine, "utf8").trim();
  if (!/^[a-f0-9]{32}$/.test(machineId) || /^0+$/.test(machineId) ||
      identity(lstatSync(machine, { bigint: true })) !== identity(host) ||
      identity(lstatSync(registration, { bigint: true })) !== identity(config)) {
    throw new Error("Desk registration authority unavailable");
  }
  return digest(JSON.stringify([identity(config), machineId]));
}
export async function installedDeskSessionCustody(): Promise<LocalDeskSessionCustody> {
  return { statePath: DESK_STATE_PATH, authority: await registrationAuthority("/etc/default/agent-bridge-desk", "/etc/machine-id", 0) };
}
/** @internal Real file publication proof, with disposable fixture paths only. */
export const readDeskRegistrationAuthorityForTest = registrationAuthority;

type Sessions = Map<string, LocalDeskSession>;
function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
async function openSessionStore(custody: LocalDeskSessionCustody, config: LocalDeskConfig, origin: string, now: () => number) {
  const { statePath, authority } = custody;
  if (!authority || !isAbsolute(statePath) || normalize(statePath) !== statePath) throw new Error("Desk session state unavailable");
  const directory = dirname(statePath);
  await verifyTrustedAncestors(directory);
  try { await mkdir(directory, { mode: 0o700 }); syncDirectory(dirname(directory)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await verifyPrivateDirectory(directory);
  // One fixed private staging name under the exclusive owner socket. A
  // killed process can leave at most this one unpublished file. Never adopt
  // it as session state or remove an unsafe/foreign directory entry.
  const temporary = statePath + ".new";
  try {
    const info = lstatSync(temporary, { bigint: true });
    if (!info.isFile() || info.uid !== BigInt(process.getuid!()) || info.nlink !== 1n ||
        (info.mode & 0o777n) !== 0o600n || info.size > BigInt(MAX_STATE_BYTES)) throw new Error("Desk staging state unavailable");
    unlinkSync(temporary);
    syncDirectory(directory);
  } catch (error) { if (!missing(error)) throw error; }
  const binding = digest(JSON.stringify([config.installationId, authority, origin, config.basePath]));
  let current: string | undefined;
  function read(): { data: string; identity: string } | undefined {
    let fd: number;
    try { fd = openSync(statePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (missing(error)) return; throw error; }
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || info.uid !== BigInt(process.getuid!()) || info.nlink !== 1n ||
          (info.mode & 0o777n) !== 0o600n || info.size <= 0n || info.size > BigInt(MAX_STATE_BYTES)) throw new Error("Desk session state unavailable");
      const buffer = Buffer.alloc(Number(info.size) + 1);
      let received = 0, chunk = 0;
      while (received < buffer.length && (chunk = readSync(fd, buffer, received, buffer.length - received, null)) > 0) received += chunk;
      const data = buffer.subarray(0, received).toString("utf8");
      if (received !== Number(info.size) || Buffer.byteLength(data) !== received || identity(fstatSync(fd, { bigint: true })) !== identity(info) ||
          identity(lstatSync(statePath, { bigint: true })) !== identity(info)) throw new Error("Desk session state changed");
      return { data, identity: identity(info) };
    } finally { closeSync(fd); }
  }
  // Synchronous mutation under the already exclusive owner socket. Publish
  // only a complete bounded snapshot, and never acknowledge before fsync.
  function save(sessions: Sessions): void {
    const existing = read();
    if (existing?.identity !== current) throw new Error("Desk session state changed");
    const bytes = JSON.stringify({ version: 1, binding, sessions: [...sessions].map(([hash, session]) =>
      ({ hash, sessionId: session.sessionId, expiresAt: session.expiresAt })) });
    if (Buffer.byteLength(bytes) > MAX_STATE_BYTES) throw new Error("Desk session state too large");
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { writeFileSync(fd, bytes, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
      if (read()?.identity !== current) throw new Error("Desk session state changed");
      renameSync(temporary, statePath);
      syncDirectory(directory);
      current = read()?.identity;
      if (!current) throw new Error("Desk session state disappeared");
    } finally { try { unlinkSync(temporary); } catch (error) { if (!missing(error)) throw error; } }
  }
  const saved = read();
  current = saved?.identity;
  let sessions: Sessions = new Map();
  if (saved) {
    const value: unknown = JSON.parse(saved.data);
    if (JSON.stringify(value) !== saved.data || !exactKeys(value, ["version", "binding", "sessions"]) || value.version !== 1 ||
        typeof value.binding !== "string" || !/^[a-f0-9]{64}$/.test(value.binding) ||
        !Array.isArray(value.sessions) || value.sessions.length > MAX_SESSIONS) throw new Error("Desk session state unavailable");
    const ids = new Set<string>();
    for (const entry of value.sessions) {
      if (!exactKeys(entry, ["hash", "sessionId", "expiresAt"]) ||
          typeof entry.hash !== "string" || !/^[a-f0-9]{64}$/.test(entry.hash) ||
          typeof entry.sessionId !== "string" || !/^[a-f0-9]{64}$/.test(entry.sessionId) ||
          typeof entry.expiresAt !== "number" || !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt < 0 ||
          sessions.has(entry.hash) || ids.has(entry.sessionId)) throw new Error("Desk session state unavailable");
      ids.add(entry.sessionId);
      sessions.set(entry.hash, { installationId: config.installationId, sessionId: entry.sessionId, expiresAt: entry.expiresAt });
    }
    if (value.binding !== binding) {
      sessions = new Map();
      save(sessions);
    } else {
      for (const [hash, session] of sessions) {
        if (session.expiresAt <= now()) sessions.delete(hash);
        else if (session.expiresAt > now() + SESSION_TTL) throw new Error("Desk session clock unavailable");
      }
    }
  }
  // Establish the compatibility floor before this process accepts any
  // pairing; an empty first-use state is durable but grants nothing.
  if (!saved) save(sessions);
  return { sessions, save, current(): boolean {
    try { return identity(lstatSync(statePath, { bigint: true })) === current; }
    catch { return false; }
  } };
}
async function verifySocket(socketPath: string) {
  await verifySocketDirectory(socketPath);
  const info = await lstat(socketPath);
  if (!info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) {
    throw new Error("Desk owner socket requires owner-only (0600) permissions");
  }
  return info;
}
function privateHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
}
function safePath(req: IncomingMessage): boolean {
  // No absolute form, encoded separators, traversal or backslashes.
  const path = req.url?.split("?")[0];
  return !!path && path.startsWith("/") && !path.startsWith("//") &&
    !path.includes("\\") && !path.includes("%") &&
    !path.split("/").some(segment => segment === "." || segment === "..");
}

export async function createLocalDeskPreview(config: LocalDeskConfig, options: PreviewOptions) {
  validateConfig(config);
  await verifySocketDirectory(config.socketPath);
  const now = options.now ?? Date.now;
  const pairCodes = new Map<string, number>();
  let sessions: Sessions = new Map();
  let store: Awaited<ReturnType<typeof openSessionStore>> | undefined;
  let ready = false;
  let closed = false;
  function stateCurrent(): boolean {
    if (!ready || !store?.current()) {
      ready = false; sessions.clear(); pairCodes.clear();
      return false;
    }
    return true;
  }
  function commit(next: Sessions): void {
    try { store!.save(next); }
    catch (error) {
      // An ambiguous write must not leave a process authorizing stale memory.
      ready = false; sessions.clear(); pairCodes.clear();
      throw error;
    }
    sessions = next;
  }
  let origin = "";
  let host = "";
  const prefix = config.basePath === "/" ? "" : config.basePath;
  const cookieName = "bridge_desk_" + digest(config.installationId).slice(0, 24);
  const prune = () => {
    for (const [key, expiry] of pairCodes) if (expiry <= now()) pairCodes.delete(key);
    for (const [key, session] of sessions) if (session.expiresAt <= now()) sessions.delete(key);
  };
  const exactRequest = (req: IncomingMessage) => header(req, "host") === host &&
    (req.headersDistinct.origin === undefined || header(req, "origin") === origin) && safePath(req);
  function bearer(req: IncomingMessage): string | undefined {
    if (closed || !exactRequest(req) || !stateCurrent()) return;
    const path = req.url!.split("?")[0];
    if (path !== config.basePath && !path.startsWith(prefix + "/")) return;
    const cookie = header(req, "cookie");
    if (!cookie) return;
    const supplied = cookie.split(";").map(part => part.trim()).filter(part => part.startsWith(cookieName + "="));
    if (supplied.length !== 1) return;
    const value = supplied[0].slice(cookieName.length + 1);
    if (!/^[a-f0-9]{64}$/.test(value)) return;
    return value;
  }
  function authorized(req: IncomingMessage): LocalDeskSession | undefined {
    const value = bearer(req);
    if (!value) return;
    prune();
    const session = sessions.get(digest(value));
    return session && session.expiresAt <= now() + SESSION_TTL ? session : undefined;
  }
  const access: LocalDeskAccess = { session: authorized, allows: req => authorized(req) !== undefined };
  const cookie = (value: string, maxAge: number) =>
    `${cookieName}=${value}; Path=${config.basePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.publicOrigin ? "; Secure" : ""}`;
  async function browser(req: IncomingMessage, res: ServerResponse) {
    privateHeaders(res);
    if (!exactRequest(req)) return respond(res, 403, { error: "Forbidden" });
    if (!stateCurrent()) return respond(res, 503, { error: "Desk session state unavailable" });
    const path = req.url!.split("?")[0];
    if (path !== config.basePath && !path.startsWith(prefix + "/")) return respond(res, 404, { error: "Not found" });
    const mutation = req.method !== "GET" && req.method !== "HEAD";
    if (mutation && (header(req, "origin") !== origin || header(req, "x-desk-request") !== "1")) {
      return respond(res, 403, { error: "Forbidden" });
    }
    if (req.method === "POST" && path === prefix + "/api/auth/pair") {
      const { code } = await json(req);
      if (!stateCurrent()) return respond(res, 503, { error: "Desk session state unavailable" });
      prune();
      if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code) || !pairCodes.delete(digest(code))) {
        return respond(res, 401, { error: "Pairing refused" });
      }
      if (sessions.size >= MAX_SESSIONS) return respond(res, 429, { error: "Too many sessions; revoke a session using the owner command" });
      const value = token();
      const session = { installationId: config.installationId, sessionId: token(), expiresAt: now() + SESSION_TTL };
      commit(new Map(sessions).set(digest(value), session));
      res.setHeader("Set-Cookie", cookie(value, SESSION_TTL / 1000));
      return respond(res, 200, session);
    }
    let session = authorized(req);
    // Renew only actual authenticated browser requests, not idle stream guards
    // or owner listing. Reissue the remaining cookie lifetime even between
    // writes so a lost renewal response cannot strand an active browser.
    if (session && path !== prefix + "/api/auth/sign-out") {
      const value = bearer(req)!;
      if (session.expiresAt - now() <= SESSION_TTL - SESSION_RENEW_INTERVAL) {
        session = { ...session, expiresAt: now() + SESSION_TTL };
        commit(new Map(sessions).set(digest(value), session));
      }
      res.setHeader("Set-Cookie", cookie(value, Math.ceil((session.expiresAt - now()) / 1000)));
    }
    if (path === prefix + "/api/auth/session" && req.method === "GET") {
      return session ? respond(res, 200, session) : respond(res, 401, { error: "Pairing required" });
    }
    if (path === prefix + "/api/auth/sign-out" && req.method === "POST") {
      await json(req);
      if (!stateCurrent()) return respond(res, 503, { error: "Desk session state unavailable" });
      if (!session) return respond(res, 401, { error: "Pairing required" });
      const next = new Map(sessions);
      for (const [key, entry] of next) if (entry.sessionId === session.sessionId) next.delete(key);
      commit(next);
      res.setHeader("Set-Cookie", cookie("", 0));
      return respond(res, 200, { signedOut: true });
    }
    if (!session && req.method === "GET" && path === config.basePath && options.pairingHandler) {
      return options.pairingHandler(req, res, access);
    }
    if (!session) return respond(res, 401, { error: "Pairing required" });
    if (options.authenticatedHandler) return options.authenticatedHandler(req, res, access);
    return respond(res, 404, { error: "Not found" });
  }
  async function owner(req: IncomingMessage, res: ServerResponse) {
    privateHeaders(res);
    if (!stateCurrent()) return respond(res, 503, { error: "Desk session state unavailable" });
    prune();
    if (req.method === "POST" && req.url === "/pair") {
      if (pairCodes.size >= MAX_CODES) return respond(res, 429, { error: "Too many outstanding pairing codes" });
      const code = token();
      const expiresAt = now() + PAIR_TTL;
      pairCodes.set(digest(code), expiresAt);
      return respond(res, 200, { code, expiresAt, url: origin + config.basePath });
    }
    if (req.method === "GET" && req.url === "/sessions") return respond(res, 200, [...sessions.values()]);
    if (req.method === "POST" && req.url === "/revoke") {
      const { sessionId } = await json(req);
      if (!stateCurrent()) return respond(res, 503, { error: "Desk session state unavailable" });
      const next = new Map(sessions);
      for (const [key, session] of next) if (session.sessionId === sessionId) next.delete(key);
      if (next.size !== sessions.size) commit(next);
      return respond(res, 200, { revoked: true });
    }
    return respond(res, 404, { error: "Not found" });
  }
  const wrap = (fn: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
      void fn(req, res).catch(() => {
        if (!res.headersSent) respond(res, 400, { error: "Request refused" });
        else res.destroy();
      });
    });
  const browserServer = wrap(browser);
  const ownerServer = wrap(owner);
  await listen(browserServer, { port: config.port, host: "127.0.0.1" });
  const port = (browserServer.address() as AddressInfo).port;
  // TLS termination is outside this loopback server. Only the configured
  // public authority participates in raw Host/Origin checks, never proxy hints.
  origin = config.publicOrigin ?? ("http://127.0.0.1:" + port);
  host = new URL(origin).host;
  let socketInfo: Awaited<ReturnType<typeof verifySocket>> | undefined;
  try {
    await listen(ownerServer, { path: config.socketPath });
    await chmod(config.socketPath, 0o600);
    socketInfo = await verifySocket(config.socketPath);
    // Acquire the existing exclusive owner socket before any persistent read
    // or write. A second process cannot invalidate the first one's state.
    store = await openSessionStore(options.sessionCustody, config, origin, now);
    sessions = store.sessions;
    ready = true;
  } catch (error) {
    await stop(browserServer);
    await stop(ownerServer);
    const current = await lstat(config.socketPath).catch(() => undefined);
    if (current && current.dev === socketInfo?.dev && current.ino === socketInfo.ino) await unlink(config.socketPath);
    throw error;
  }
  return {
    port, origin, access,
    async close() {
      if (closed) return;
      closed = true; ready = false; sessions.clear(); pairCodes.clear();
      await Promise.all([stop(browserServer), stop(ownerServer)]);
      const current = await lstat(config.socketPath).catch(() => undefined);
      if (current && current.dev === socketInfo?.dev && current.ino === socketInfo.ino) await unlink(config.socketPath);
    },
  };
}

export async function ownerRequest(socketPath: string, command: "pair" | "sessions" | "revoke", sessionId?: string): Promise<unknown> {
  await verifySocket(socketPath);
  return new Promise((resolve, reject) => {
    const body = command === "revoke" ? JSON.stringify({ sessionId }) : "";
    const req = request({ socketPath, path: "/" + command, method: command === "sessions" ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Connection: "close" } }, res => {
      let value = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { value += chunk; if (value.length > 16384) req.destroy(new Error("Owner response too large")); });
      res.on("error", reject);
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error("Owner command refused");
          resolve(JSON.parse(value));
        } catch { reject(new Error("Owner command refused")); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("Owner socket timed out")));
    req.on("error", reject);
    req.end(body);
  });
}
