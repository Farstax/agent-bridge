import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createWorkstreamMcpServer, READ_WORKSTREAM_TOOLS, type AcpPeer } from "./workstreamMcp.js";

const httpsUrl = z.string().url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search;
});
const policySchema = z.strictObject({
  enabled: z.boolean(),
  issuer: httpsUrl,
  jwksUrl: httpsUrl,
  audience: z.string().min(1).max(256),
  ownerEmail: z.email(),
  hostname: z.string().regex(/^[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9]+$/),
  port: z.number().int().min(1024).max(65535).default(8765),
  mode: z.enum(["read", "read-write"]).default("read"),
  jwtHeader: z.enum(["cf-access-jwt-assertion", "authorization"]).default("cf-access-jwt-assertion"),
});
const maxBody = 128 * 1024;

export function readRemoteMcpPolicy(path: string) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw new Error("Remote MCP requires a canonical absolute policy path");
  const parent = statSync(dirname(path));
  if ((parent.mode & 0o022) !== 0 || (parent.uid !== 0 && parent.uid !== process.getuid?.())) throw new Error("Unsafe remote MCP policy directory");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o022) !== 0 || (st.uid !== 0 && st.uid !== process.getuid?.()) || st.size > 8192) {
      throw new Error("Unsafe remote MCP policy");
    }
    return policySchema.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally { closeSync(fd); }
}

function deny(res: ServerResponse, status: number) {
  if (res.headersSent) { res.destroy(); return; }
  res.statusCode = status;
  if (status === 401) res.setHeader("WWW-Authenticate", "Bearer");
  res.end();
}

/** HTTP clients own no ACP process or durable session. Every POST gets a fresh
 * SDK server over the same local peer, with authority derived from current
 * verified identity and policy. Closing a socket never stops accepted work. */
export function createRemoteMcpHttpServer(peer: AcpPeer, cwd: string, policyPath: string, keySet?: JWTVerifyGetKey) {
  const initial = readRemoteMcpPolicy(policyPath);
  if (!initial.enabled) throw new Error("Remote MCP is disabled");
  const verifyKey = keySet ?? createRemoteJWKSet(new URL(initial.jwksUrl));
  const trust = (policy: typeof initial) => JSON.stringify({ ...policy, enabled: true, mode: "read" });
  const current = () => {
    const policy = readRemoteMcpPolicy(policyPath);
    if (!policy.enabled || trust(policy) !== trust(initial)) throw new Error("Remote MCP authority withdrawn");
    return policy.mode;
  };
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    void handle(req, res).catch(() => deny(res, 500));
  });
  server.maxConnections = 64;
  server.setTimeout(45_000);

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const address = server.address();
    const localHost = address && typeof address !== "string" ? "127.0.0.1:" + address.port : "";
    if (req.socket.remoteAddress !== "127.0.0.1" || req.headersDistinct.host?.length !== 1 ||
        (req.headers.host !== initial.hostname && req.headers.host !== localHost) ||
        (req.headers.origin !== undefined && (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== "https://" + initial.hostname))) {
      return deny(res, 403);
    }
    if (req.url !== "/mcp") return deny(res, 404);
    let mode: ReturnType<typeof current>;
    try { mode = current(); } catch { return deny(res, 403); }

    const header = req.headers[initial.jwtHeader];
    const token = typeof header === "string" && req.headersDistinct[initial.jwtHeader]?.length === 1
      ? initial.jwtHeader === "authorization" ? /^Bearer ([^\s]+)$/i.exec(header)?.[1] : header : undefined;
    if (!token) return deny(res, 401);
    let expires: number;
    try {
      const { payload } = await jwtVerify(token, verifyKey, {
        issuer: initial.issuer, audience: initial.audience, algorithms: ["RS256"],
        requiredClaims: ["iss", "aud", "sub", "exp", "iat"],
      });
      if (typeof payload.sub !== "string" || !payload.sub || payload.email !== initial.ownerEmail) return deny(res, 403);
      expires = payload.exp!;
    } catch { return deny(res, 401); }

    const assertCurrent = () => {
      if (Date.now() >= expires * 1000 || current() !== mode) throw new Error("Remote MCP authority withdrawn");
    };
    try { assertCurrent(); } catch { return deny(res, 403); }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return deny(res, 405); // no persistent HTTP session or standalone SSE stream
    }
    if (Number(req.headers["content-length"]) > maxBody) {
      res.setHeader("Connection", "close");
      return deny(res, 413);
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > maxBody) {
        res.setHeader("Connection", "close");
        req.resume();
        return deny(res, 413);
      }
      chunks.push(chunk);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return deny(res, 400); }
    try { assertCurrent(); } catch { return deny(res, 403); }

    const serverForRequest = createWorkstreamMcpServer({
      request: async (method, params) => {
        // Recheck after any asynchronous status lookup, immediately before the
        // real ACP operation (including admission and Stop). No session grant.
        assertCurrent();
        return peer.request(method, params);
      },
      onUpdate: listener => peer.onUpdate(listener),
    }, { cwd, ...(mode === "read" ? { tools: READ_WORKSTREAM_TOOLS } : {}) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void serverForRequest.close().catch(() => {}); });
    try {
      await serverForRequest.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      await serverForRequest.close().catch(() => {});
      deny(res, 500);
    }
  }
  return { server, port: initial.port };
}
