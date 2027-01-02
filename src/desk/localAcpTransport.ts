import { lstatSync, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { Socket } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";

const ACP_SOCKET = "/run/agent-bridge-desk-acp/acp.sock";
const CONNECT_TIMEOUT_MS = 5_000;

export interface LocalDeskAcpTransport {
  readable: Readable;
  writable: Writable;
  diagnostics?: Readable;
  readonly socketIdentity: LocalAcpSocketIdentity;
  onTerminal(listener: (ended: "close" | "error", code?: number | null, signal?: string | null) => void): void;
  isOpen(): boolean;
  close(): void;
}

// The dependency seam is internal: production callers only use the fixed
// no-argument entry point below. Tests can exercise a disposable socket.
export type LocalAcpSocketStat = Pick<BigIntStats, "dev" | "ino" | "uid" | "gid" | "mode" | "ctimeNs" | "isDirectory" | "isSocket">;
interface LocalSocket extends Duplex { connect(path: string): unknown }
interface CustodyOptions {
  path: string;
  directoryRoot: string;
  directoryUid: number;
  runtimeUid: number;
}
interface TransportOptions extends CustodyOptions {
  timeoutMs: number;
  readStat(path: string): Promise<LocalAcpSocketStat>;
  createSocket(): LocalSocket;
}

type Identity = readonly [bigint, bigint, bigint, bigint, bigint, bigint | null];
export type LocalAcpSocketIdentity = readonly Identity[];

function custodyPaths({ path, directoryRoot }: CustodyOptions): string[] {
  if (!isAbsolute(path) || normalize(path) !== path || !isAbsolute(directoryRoot) || normalize(directoryRoot) !== directoryRoot) throw new Error();
  const ancestors: string[] = [];
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    ancestors.unshift(directory);
    if (directory === directoryRoot) break;
    if (dirname(directory) === directory) throw new Error();
  }
  return [...ancestors, path];
}

// Both the bounded async connect proof and cheap synchronous current check
// use exactly this root-first policy. An endpoint's ctime detects reuse of
// its inode; directory ctime may change for unrelated entries under /run.
function custodyEntry(options: CustodyOptions, name: string, stat: LocalAcpSocketStat): Identity {
  const endpoint = name === options.path;
  if (endpoint
    ? !stat.isSocket() || stat.uid !== BigInt(options.runtimeUid) || (stat.mode & 0o7777n) !== 0o600n
    : !stat.isDirectory() || stat.uid !== BigInt(options.directoryUid) || (stat.mode & 0o022n) !== 0n) throw new Error();
  return Object.freeze([stat.dev, stat.ino, stat.uid, stat.gid, stat.mode, endpoint ? stat.ctimeNs : null]);
}

async function inspectCustody(options: TransportOptions): Promise<LocalAcpSocketIdentity> {
  try {
    const snapshot: Identity[] = [];
    for (const name of custodyPaths(options)) snapshot.push(custodyEntry(options, name, await options.readStat(name)));
    return Object.freeze(snapshot);
  } catch { throw new Error("Local ACP socket custody is unverified"); }
}

function inspectCurrentCustody(options: CustodyOptions, readStat: (name: string) => LocalAcpSocketStat): LocalAcpSocketIdentity | null {
  try {
    return Object.freeze(custodyPaths(options).map(name => custodyEntry(options, name, readStat(name))));
  } catch { return null; }
}

export function sameLocalAcpSocketIdentity(expected: LocalAcpSocketIdentity, current: LocalAcpSocketIdentity | null): boolean {
  return current !== null && expected.length === current.length
    && expected.every((row, i) => row.every((value, j) => value === current[i][j]));
}

function fixedCustody(runtimeUid: number): CustodyOptions {
  return { path: ACP_SOCKET, directoryRoot: "/", directoryUid: 0, runtimeUid };
}

export function currentLocalDeskAcpSocketIdentity(): LocalAcpSocketIdentity | null {
  const runtimeUid = process.getuid?.();
  if (runtimeUid === undefined || runtimeUid <= 0) return null;
  return inspectCurrentCustody(fixedCustody(runtimeUid), name => lstatSync(name, { bigint: true }));
}

/** @internal Fixed custody policy exercised with isolated fixture paths. */
export { inspectCurrentCustody as currentLocalAcpSocketIdentityForTest };

async function connectVerifiedLocalAcp(options: TransportOptions): Promise<LocalDeskAcpTransport> {
  return new Promise((resolve, reject) => {
    type Ended = "close" | "error";
    const listeners = new Set<(ended: Ended) => void>();
    let terminal: Ended | undefined;
    let socket: LocalSocket | undefined;
    let open = false;
    const terminate = (ended: Ended, message: string) => {
      if (terminal) return;
      terminal = ended;
      clearTimeout(timer);
      socket?.destroy(); // Only this client FD; never a Stop or service kill.
      if (!open) reject(new Error(message));
      open = false;
      const notify = [...listeners];
      listeners.clear();
      // A Unix FD has no child exit status or signal. Only the category is
      // exposed; raw socket errors cannot enter the transport-facing report.
      for (const listener of notify) listener(ended);
    };
    // One deadline spans preflight, connect and post-connect proof. A late
    // stat completion after timeout cannot open a new connection.
    const timer = setTimeout(() => terminate("error", "Local ACP connection timed out"), options.timeoutMs);
    void (async () => {
      let before: LocalAcpSocketIdentity;
      try { before = await inspectCustody(options); }
      catch { terminate("error", "Local ACP socket custody is unverified"); return; }
      if (terminal) return;
      try {
        const client = options.createSocket();
        socket = client;
        // Attach terminal observers before initiating the socket connect.
        // Keep the error observer for the whole FD lifetime.
        client.on("error", () => terminate("error", "Local ACP connection failed"));
        client.once("close", () => terminate("close", "Local ACP connection closed"));
        client.once("connect", () => {
          if (terminal) return;
          void (async () => {
            let after: LocalAcpSocketIdentity;
            try {
              after = await inspectCustody(options);
              if (!sameLocalAcpSocketIdentity(before, after)) throw new Error();
            } catch {
              terminate("error", "Local ACP socket identity changed during connection");
              return;
            }
            if (terminal) return;
            if (client.destroyed) { terminate("close", "Local ACP connection closed"); return; }
            clearTimeout(timer);
            open = true;
            resolve({
              readable: client, writable: client, socketIdentity: after,
              onTerminal(listener) {
                if (terminal) listener(terminal);
                else listeners.add(listener);
              },
              isOpen: () => open && !client.destroyed,
              close: () => terminate("close", "Local ACP connection closed"),
            });
          })();
        });
        client.connect(options.path);
      } catch { terminate("error", "Local ACP connection failed"); }
    })();
  });
}

/** @internal Test-only seam. Installed Desk must call connectLocalDeskAcp. */
export { connectVerifiedLocalAcp as connectLocalAcpForTest };

export async function connectLocalDeskAcp(): Promise<LocalDeskAcpTransport> {
  const runtimeUid = process.getuid?.();
  if (runtimeUid === undefined || runtimeUid <= 0) throw new Error("Local ACP requires a non-root runtime account");
  return connectVerifiedLocalAcp({ ...fixedCustody(runtimeUid), timeoutMs: CONNECT_TIMEOUT_MS, readStat: path => lstat(path, { bigint: true }), createSocket: () => new Socket() });
}
