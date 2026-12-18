import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";

interface HttpAuthority {
  /** Opaque credential binding and workspace identity; never the raw token. */
  binding: string;
  assertCurrent: () => void;
}

interface HttpSession {
  authority: HttpAuthority;
  transport: StreamableHTTPServerTransport;
  lastRequest: number;
  stream?: ServerResponse;
}

const MAX_SESSIONS = 32;
const IDLE_WITHOUT_STREAM_MS = 30_000;

/** The existing MCP hosts own authentication and body limits. This only
 * selects an SDK transport and bounds its connection-scoped lifetime. */
export function createWorkstreamHttpSessions() {
  const sessions = new Map<string, HttpSession>();
  let maintenance: ReturnType<typeof setInterval> | undefined;

  const forget = (id: string) => {
    sessions.delete(id);
    if (!sessions.size) { clearInterval(maintenance); maintenance = undefined; }
  };
  const close = (session: HttpSession) => { void session.transport.close().catch(() => {}); };
  const deny = (res: ServerResponse, statusCode: number) => { res.statusCode = statusCode; res.end(); };
  const toolOnly = (message: unknown) => isJSONRPCRequest(message) &&
    ["tools/list", "tools/call", "ping"].includes(message.method);

  async function stateless(req: IncomingMessage, res: ServerResponse, body: unknown, guard: () => void,
    create: (assertCurrent: () => void, streaming: boolean) => McpServer) {
    const server = create(guard, false);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.once("close", () => { void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  function check(session: HttpSession) {
    session.authority.assertCurrent();
    if (session.stream?.writableNeedDrain) throw new Error("Slow MCP event receiver");
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, body: unknown, authority: HttpAuthority,
      create: (assertCurrent: () => void, streaming: boolean) => McpServer, allowStreaming: boolean) {
      // Tool requests have always been independently authenticated. Losing an
      // optional SSE session (or rotating credentials) cannot break this path.
      if (req.method === "POST" && (toolOnly(body) || (Array.isArray(body) && body.length > 0 && body.every(toolOnly)))) {
        return stateless(req, res, body, authority.assertCurrent, create);
      }
      const id = req.headers["mcp-session-id"];
      if (id !== undefined) {
        const session = typeof id === "string" && req.headersDistinct["mcp-session-id"]?.length === 1 && sessions.get(id);
        if (!session || session.authority.binding !== authority.binding) return deny(res, 404);
        try { authority.assertCurrent(); check(session); } catch { close(session); return deny(res, 404); }
        if (req.method === "GET" && session.stream) return deny(res, 409);
        session.lastRequest = Date.now();
        if (req.method === "GET") {
          session.stream = res;
          res.once("close", () => {
            if (res.statusCode === 200) close(session);
            else if (session.stream === res) session.stream = undefined;
          });
        }
        await session.transport.handleRequest(req, res, body);
        return;
      }
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return deny(res, 405);
      }
      if (!allowStreaming || !isInitializeRequest(body) || sessions.size >= MAX_SESSIONS) {
        return stateless(req, res, body, authority.assertCurrent, create);
      }
      const newId = randomUUID();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => newId, enableJsonResponse: true });
      transport.onclose = () => forget(newId);
      const session: HttpSession = { authority, transport, lastRequest: Date.now() };
      const server = create(() => check(session), true);
      sessions.set(newId, session);
      maintenance ??= setInterval(() => {
        for (const entry of sessions.values()) {
          try { check(entry); } catch { close(entry); continue; }
          if (!entry.stream && Date.now() - entry.lastRequest >= IDLE_WITHOUT_STREAM_MS) close(entry);
        }
      }, 1000);
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } finally {
        if (transport.sessionId === undefined) close(session);
      }
    },
    close() { for (const session of sessions.values()) close(session); },
  };
}
