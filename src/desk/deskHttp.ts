import type { IncomingMessage, ServerResponse } from "node:http";
export function sameOrigin(req: IncomingMessage, publicUrl: string | undefined): boolean {
  if (!publicUrl) return false;
  try { return new URL(req.headers.origin || "").origin === new URL(publicUrl).origin; } catch { return false; }
}

export function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store, max-age=0" });
  res.end(JSON.stringify(body));
}
