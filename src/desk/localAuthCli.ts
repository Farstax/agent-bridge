import { ownerRequest, readLocalDeskConfig } from "./localAuth.js";

const OWNER_SOCKET = "/run/agent-bridge-desk-owner/owner.sock";

const HELP = `Usage: agent-bridge-desk-auth <serve|pair|sessions|revoke SESSION_ID|installation-id>
  serve      Start the opt-in, loopback-listening standalone Desk.
  pair       Issue a single-use, five-minute pairing code over the private owner socket.
  sessions   List currently authorised browser session IDs and expiry times.
  revoke     Revoke the named browser session.
  installation-id  Read the existing verified interactive database identity (installer).
  -h, --help Print this help without requiring configuration or starting a listener.

Serve configuration: BRIDGE_DESK_ENABLED=1, BRIDGE_DESK_INSTALLATION_ID (installer-supplied),
BRIDGE_DESK_SOCKET (absolute path in a private owner-only 0700 directory),
BRIDGE_DESK_BASE_PATH (default /desk), BRIDGE_DESK_PORT (default 8765),
BRIDGE_DESK_PUBLIC_ORIGIN (optional fixed external HTTPS DNS origin).
Sessions expire after eight hours or on Desk restart. Never share pairing codes.
`;

async function main(args: string[]): Promise<void> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  const [command, sessionId, ...extra] = args;
  if (extra.length || (command === "revoke" ? !sessionId || !/^[a-f0-9]{64}$/.test(sessionId) :
    sessionId !== undefined || !["serve", "pair", "sessions", "installation-id"].includes(command))) throw new Error("Invalid command; see --help");
  if (command === "installation-id") {
    const { readDeskInstallationIdentity } = await import("./localInstallationIdentity.js");
    process.stdout.write(readDeskInstallationIdentity() + "\n");
    return;
  }
  if (command === "serve") {
    const config = readLocalDeskConfig(process.env);
    const { createLocalDeskHost } = await import("./localHost.js");
    const preview = await createLocalDeskHost(config);
    process.stdout.write("Local Desk listening at " + preview.origin + config.basePath + "\n");
    const shutdown = () => { void preview.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return;
  }
  const result = await ownerRequest(OWNER_SOCKET, command as "pair" | "sessions" | "revoke", sessionId);
  process.stdout.write(JSON.stringify(result) + "\n");
}
void main(process.argv.slice(2)).catch(() => {
  process.stderr.write("Desk auth command refused; check configuration and owner socket. See --help.\n");
  process.exitCode = 1;
});
