import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLocalDeskPreview, installedDeskSessionCustody, type LocalDeskAccess, type LocalDeskConfig, type LocalDeskSessionCustody } from "./localAuth.js";
import { localPairingHandler } from "./localAuthPage.js";
import { loadDeskAssets } from "./localAssets.js";
import { DeskAcpRuntimePool, dispatchGuard, type DeskAcpRuntime, type DeskAcpWorkspaceAttachment, type DeskAcpTransport } from "./deskAcpClient.js";
import { createDeskAcpApi, type DeskProviderAccess } from "./deskAcpRoutes.js";
import { connectLocalDeskAcp, type LocalDeskAcpTransport } from "./localAcpTransport.js";
import { captureLocalDeskRuntime, localDeskRuntimeIsCurrent, localDeskRuntimeMatchesTransport } from "./localRuntimeIdentity.js";
import { sendJson } from "./deskHttp.js";
import { interactiveChainKinds } from "../providers/selection.js";
import { getProviderAdapter, providerIdForBotName } from "../providers/registry.js";

const knownProviders: readonly string[] = interactiveChainKinds().filter(provider => provider !== "custom-acp");
const label = (provider: string): string => {
  const id = providerIdForBotName(provider);
  return id && id !== "custom-acp" ? getProviderAdapter(id).displayName : "Unknown";
};
const providerAccess: DeskProviderAccess = {
  includeProviderSnapshot: true,
  snapshot(value) {
    const providers = Array.isArray(value) ? value.flatMap(item => item && typeof item.id === "string" && knownProviders.includes(item.id) && typeof item.available === "boolean"
      ? [{ id: item.id as string, label: label(item.id), available: item.available as boolean }] : []) : [];
    return { providers, access: { canStart: providers.some(item => item.available), canManage: true, status: "local" } };
  },
  // Core owns selection and native provider availability; no separate auth cache.
  initialProvider: () => undefined,
  refusal: provider => typeof provider === "string" && knownProviders.includes(provider) ? null : "provider_not_qualified",
  knownProviders, label,
};

interface CapturedRuntime {
  current(): boolean;
  openTransport(): Promise<DeskAcpTransport>;
  verifyInitialized(transport: DeskAcpTransport, release: unknown): boolean;
}
interface HostOptions {
  assets: ReturnType<typeof loadDeskAssets>;
  cwd: string;
  captureRuntime(): CapturedRuntime | null;
  now?: () => number;
  sessionCustody: LocalDeskSessionCustody;
}
const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Production has fixed release/socket authority. No host inputs come from browser. */
export async function createLocalDeskHost(config: LocalDeskConfig) {
  if (config.socketPath !== "/run/agent-bridge-desk-owner/owner.sock" || config.port !== 8765) {
    throw new Error("Desk requires the fixed installed owner socket and loopback port");
  }
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const cwd = process.env.BRIDGE_ACP_WORKSPACE_ROOT || process.env.BRIDGE_ROOT_DIR;
  if (!cwd || !isAbsolute(cwd)) throw new Error("Desk requires the configured Bridge workspace");
  const canonical = realpathSync(cwd);
  if (canonical !== cwd || !statSync(canonical).isDirectory() || (process.env.BRIDGE_ROOT_DIR && realpathSync(process.env.BRIDGE_ROOT_DIR) !== canonical)) throw new Error("Desk workspace unavailable");
  const { readDeskInstallationIdentity } = await import("./localInstallationIdentity.js");
  if (readDeskInstallationIdentity() !== config.installationId) throw new Error("Desk installation authority changed");
  let initial = captureLocalDeskRuntime();
  if (!initial || root !== join("/opt/agent-bridge/releases", initial.releaseIdentity.commit)) throw new Error("Desk runtime unavailable");
  return createHost(config, {
    assets: loadDeskAssets(root), cwd: canonical, sessionCustody: await installedDeskSessionCustody(),
    captureRuntime() {
      const captured = initial ?? captureLocalDeskRuntime();
      initial = null;
      // Do not let an old Desk service silently serve alongside a new runtime.
      if (!captured || root !== join("/opt/agent-bridge/releases", captured.releaseIdentity.commit)) return null;
      return {
        current: () => localDeskRuntimeIsCurrent(captured),
        openTransport: connectLocalDeskAcp,
        verifyInitialized(transport, release) {
          return localDeskRuntimeMatchesTransport(captured, (transport as LocalDeskAcpTransport).socketIdentity, release);
        },
      };
    },
  });
}

function createConversationHandler(config: Pick<LocalDeskConfig, "installationId" | "basePath">, options: HostOptions) {
  const pool = new DeskAcpRuntimePool({ name: "Agent Bridge Desk", providers: knownProviders, requireCoreReceipt: true, logInfo() {} });
  const workspaceId = config.installationId;
  let active: { proof: CapturedRuntime; descriptor: DeskAcpRuntime } | undefined;
  const getAttachment = async (id: string) => {
    if (id !== workspaceId) throw new Error("Unknown Desk installation");
    if (!active?.proof.current()) {
      active = undefined;
      const proof = options.captureRuntime();
      if (!proof || !proof.current()) { void pool.closeAll().catch(() => undefined); throw new Error("Desk runtime unavailable"); }
      active = { proof, descriptor: { workspaceId, identity: randomUUID(), cwd: options.cwd,
        openTransport: () => proof.openTransport(), verifyInitialized: (transport, release) => proof.verifyInitialized(transport, release) } };
    }
    const expected = active;
    const attachment = await pool.get(expected.descriptor);
    if (active !== expected || !expected.proof.current() || !pool.hasCurrentRuntime(workspaceId, expected.descriptor.identity, attachment)) throw new Error("Desk runtime changed");
    return attachment;
  };
  const hasCurrentRuntime = (id: string, expected?: DeskAcpWorkspaceAttachment): boolean =>
    id === workspaceId && !!active?.proof.current() && pool.hasCurrentRuntime(workspaceId, active.descriptor.identity, expected);
  let origin = "";
  const api = createDeskAcpApi({ getAttachment, hasCurrentRuntime,
    // No local OAuth revision/custody store or provider failure callback; Core
    // owns native credential state and authoritative availability.
    logInfo() {},
    get publicUrl() { return origin; }, cancelOnOwnerRevocation: false,
    close: () => pool.closeAll(),
  });
  const prefix = config.basePath === "/" ? "" : config.basePath;
  const apiRoot = prefix + "/api/workstreams";
  async function authenticated(req: IncomingMessage, res: ServerResponse, access: Pick<LocalDeskAccess, "allows">): Promise<void> {
    const path = req.url!.split("?")[0]!;
    if (path === apiRoot || path.startsWith(apiRoot + "/")) {
      let attachment: DeskAcpWorkspaceAttachment;
      try { attachment = await getAttachment(workspaceId); }
      catch { sendJson(res, 503, { error: "workspace_acp_unavailable" }); return; }
      const ownerCurrent = () => access.allows(req) && hasCurrentRuntime(workspaceId, attachment);
      const guard = () => { if (!ownerCurrent()) throw new Error("session_revoked"); };
      if (!ownerCurrent()) { sendJson(res, 401, { error: "session_revoked" }); return; }
      // Apply the same exact owner/attachment dispatch fence to *every* local
      // ACP request, including commands, mutation bodies and cold initialization.
      await dispatchGuard.run(guard, () => api.handle(req, res, { workspaceId, rootPath: apiRoot, pathname: path, ownerCurrent, providerAccess }, { mode: "core" }));
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") { sendJson(res, 404, { error: "Not found" }); return; }
    if (!access.allows(req)) { sendJson(res, 401, { error: "Pairing required" }); return; }
    if (path === config.basePath) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP });
      res.end(req.method === "HEAD" ? undefined : options.assets.html(workspaceId, config.basePath)); return;
    }
    const asset = options.assets.asset(path.slice(prefix.length + 1));
    if (!asset) { sendJson(res, 404, { error: "Not found" }); return; }
    res.writeHead(200, { "Content-Type": asset.contentType, "Content-Length": asset.bytes.length, "Content-Security-Policy": CSP });
    res.end(req.method === "HEAD" ? undefined : asset.bytes);
  }
  return { authenticated, setOrigin(value: string) { origin = value; }, close: api.close };
}

async function createHost(config: LocalDeskConfig, options: HostOptions) {
  const handler = createConversationHandler(config, options);
  const preview = await createLocalDeskPreview(config, { pairingHandler: localPairingHandler(config.basePath), authenticatedHandler: handler.authenticated, now: options.now, sessionCustody: options.sessionCustody });
  handler.setOrigin(preview.origin);
  return { ...preview, async close() { await preview.close(); await handler.close(); } };
}

/** @internal Actual HTTP/auth host with an isolated real-Core transport and
 * extracted release asset fixture. Never selected by installed config. */
export const createLocalDeskHostForTest = createHost;
/** @internal Alternate authenticated host fixture, not a production sign-in path. */
export const createDeskConversationHandlerForTest = createConversationHandler;
