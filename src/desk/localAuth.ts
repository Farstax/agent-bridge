import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";

const PAIR_TTL = 5 * 60_000;
const SESSION_TTL = 8 * 60 * 60_000;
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
interface PreviewOptions {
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

async function verifySocketDirectory(socketPath: string): Promise<void> {
  const directory = dirname(socketPath);
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(socketPath) || normalize(socketPath) !== socketPath) {
    throw new Error("Desk owner socket requires a real owner-only (0700) directory");
  }
  // Walk root first so no untrusted ancestor can rename a descendant after
  // inspection. A root-owned sticky directory (e.g. /tmp) may contain trusted
  // children: its sticky bit prevents another UID from replacing those entries.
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
        (writableByOthers && !rootSticky)) throw new Error("Desk owner socket requires trusted ancestors");
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700 ||
      await realpath(directory) !== directory) {
    throw new Error("Desk owner socket requires a real owner-only (0700) directory");
  }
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

export async function createLocalDeskPreview(config: LocalDeskConfig, options: PreviewOptions = {}) {
  validateConfig(config);
  await verifySocketDirectory(config.socketPath);
  const now = options.now ?? Date.now;
  const pairCodes = new Map<string, number>();
  const sessions = new Map<string, LocalDeskSession>();
  let closed = false;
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
  function authorized(req: IncomingMessage): LocalDeskSession | undefined {
    if (closed || !exactRequest(req)) return;
    const path = req.url!.split("?")[0];
    if (path !== config.basePath && !path.startsWith(prefix + "/")) return;
    const cookie = header(req, "cookie");
    if (!cookie) return;
    const supplied = cookie.split(";").map(part => part.trim()).filter(part => part.startsWith(cookieName + "="));
    if (supplied.length !== 1) return;
    const value = supplied[0].slice(cookieName.length + 1);
    if (!/^[a-f0-9]{64}$/.test(value)) return;
    prune();
    return sessions.get(digest(value));
  }
  const access: LocalDeskAccess = { session: authorized, allows: req => authorized(req) !== undefined };
  const cookie = (value: string, maxAge: number) =>
    `${cookieName}=${value}; Path=${config.basePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.publicOrigin ? "; Secure" : ""}`;
  async function browser(req: IncomingMessage, res: ServerResponse) {
    privateHeaders(res);
    if (!exactRequest(req)) return respond(res, 403, { error: "Forbidden" });
    const path = req.url!.split("?")[0];
    if (path !== config.basePath && !path.startsWith(prefix + "/")) return respond(res, 404, { error: "Not found" });
    const mutation = req.method !== "GET" && req.method !== "HEAD";
    if (mutation && (header(req, "origin") !== origin || header(req, "x-desk-request") !== "1")) {
      return respond(res, 403, { error: "Forbidden" });
    }
    if (req.method === "POST" && path === prefix + "/api/auth/pair") {
      const { code } = await json(req);
      prune();
      if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code) || !pairCodes.delete(digest(code))) {
        return respond(res, 401, { error: "Pairing refused" });
      }
      if (sessions.size >= MAX_SESSIONS) return respond(res, 429, { error: "Too many sessions; revoke a session using the owner command" });
      const value = token();
      const session = { installationId: config.installationId, sessionId: token(), expiresAt: now() + SESSION_TTL };
      sessions.set(digest(value), session);
      res.setHeader("Set-Cookie", cookie(value, SESSION_TTL / 1000));
      return respond(res, 200, session);
    }
    const session = authorized(req);
    if (path === prefix + "/api/auth/session" && req.method === "GET") {
      return session ? respond(res, 200, session) : respond(res, 401, { error: "Pairing required" });
    }
    if (path === prefix + "/api/auth/sign-out" && req.method === "POST") {
      await json(req);
      if (!session) return respond(res, 401, { error: "Pairing required" });
      for (const [key, entry] of sessions) if (entry.sessionId === session.sessionId) sessions.delete(key);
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
      for (const [key, session] of sessions) if (session.sessionId === sessionId) sessions.delete(key);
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
  } catch (error) {
    await stop(browserServer);
    await stop(ownerServer);
    throw error;
  }
  return {
    port, origin, access,
    async close() {
      if (closed) return;
      closed = true; sessions.clear(); pairCodes.clear();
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
