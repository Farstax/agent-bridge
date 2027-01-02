import { createLocalDeskPreview, ownerRequest, readLocalDeskConfig } from "./localAuth.js";
import { localAuthPreviewPageHandlers } from "./localAuthPage.js";

const HELP = `Usage: agent-bridge-desk-auth <serve|pair|sessions|revoke SESSION_ID>
  serve      Start the opt-in, loopback-only local auth preview (no conversation routes).
  pair       Issue a single-use, five-minute pairing code over the private owner socket.
  sessions   List currently authorised browser session IDs and expiry times.
  revoke     Revoke the named browser session.
  -h, --help Print this help without requiring configuration or starting a listener.

Configuration: BRIDGE_DESK_ENABLED=1, BRIDGE_DESK_INSTALLATION_ID (installer-supplied),
BRIDGE_DESK_SOCKET (absolute path in a private owner-only 0700 directory),
BRIDGE_DESK_BASE_PATH (default /desk), BRIDGE_DESK_PORT (default 8765).
Sessions expire after eight hours or on Desk restart. Never share pairing codes.
`;

async function main(args: string[]): Promise<void> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  const [command, sessionId, ...extra] = args;
  if (extra.length || (command === "revoke" ? !sessionId || !/^[a-f0-9]{64}$/.test(sessionId) :
    sessionId !== undefined || !["serve", "pair", "sessions"].includes(command))) throw new Error("Invalid command; see --help");
  const config = readLocalDeskConfig(process.env);
  if (command === "serve") {
    const preview = await createLocalDeskPreview(config, localAuthPreviewPageHandlers(config.basePath));
    process.stdout.write("Local Desk auth preview listening at " + preview.origin + config.basePath + "\n");
    const shutdown = () => { void preview.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return;
  }
  const result = await ownerRequest(config.socketPath, command as "pair" | "sessions" | "revoke", sessionId);
  process.stdout.write(JSON.stringify(result) + "\n");
}
void main(process.argv.slice(2)).catch(() => {
  process.stderr.write("Desk auth command refused; check configuration and owner socket. See --help.\n");
  process.exitCode = 1;
});
