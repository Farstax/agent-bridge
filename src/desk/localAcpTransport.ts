import type { Stats } from "node:fs";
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
  onTerminal(listener: (error: Error) => void): void;
  isOpen(): boolean;
  close(): void;
}

// The dependency seam is internal: production callers only use the fixed
// no-argument entry point below. Tests can exercise a disposable socket.
export type LocalAcpSocketStat = Pick<Stats, "dev" | "ino" | "uid" | "gid" | "mode" | "isDirectory" | "isSocket">;
interface LocalSocket extends Duplex { connect(path: string): unknown }
interface TransportOptions {
  path: string;
  directoryRoot: string;
  directoryUid: number;
  runtimeUid: number;
  timeoutMs: number;
  readStat(path: string): Promise<LocalAcpSocketStat>;
  createSocket(): LocalSocket;
}

type Identity = readonly [number, number, number, number, number];
function identity(stat: LocalAcpSocketStat): Identity {
  return [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode];
}

async function inspectCustody(options: TransportOptions): Promise<Identity[]> {
  const { path, directoryRoot, directoryUid, runtimeUid, readStat } = options;
  try {
    if (!isAbsolute(path) || normalize(path) !== path || !isAbsolute(directoryRoot) || normalize(directoryRoot) !== directoryRoot) throw new Error();
    const ancestors: string[] = [];
    for (let directory = dirname(path); ; directory = dirname(directory)) {
      ancestors.unshift(directory);
      if (directory === directoryRoot) break;
      if (dirname(directory) === directory) throw new Error();
    }
    // Root-first lstat: no symlink or non-root writable directory can
    // substitute any descendant of the fixed production socket path.
    const snapshot: Identity[] = [];
    for (const directory of ancestors) {
      const stat = await readStat(directory);
      if (!stat.isDirectory() || stat.uid !== directoryUid || (stat.mode & 0o022) !== 0) throw new Error();
      snapshot.push(identity(stat));
    }
    const stat = await readStat(path);
    if (!stat.isSocket() || stat.uid !== runtimeUid || (stat.mode & 0o7777) !== 0o600) throw new Error();
    snapshot.push(identity(stat));
    return snapshot;
  } catch { throw new Error("Local ACP socket custody is unverified"); }
}

async function connectVerifiedLocalAcp(options: TransportOptions): Promise<LocalDeskAcpTransport> {
  const before = await inspectCustody(options);
  const socket = options.createSocket();
  return new Promise((resolve, reject) => {
    const listeners = new Set<(error: Error) => void>();
    let terminal: Error | undefined;
    let open = false;
    let timer: ReturnType<typeof setTimeout>;
    const terminate = (error: Error) => {
      if (terminal) return;
      terminal = error;
      clearTimeout(timer);
      socket.destroy(); // Only this client FD; never a Stop or service kill.
      if (!open) reject(error);
      open = false;
      const notify = [...listeners];
      listeners.clear();
      for (const listener of notify) listener(error);
    };
    const transport: LocalDeskAcpTransport = {
      readable: socket, writable: socket,
      onTerminal(listener) {
        if (terminal) listener(terminal);
        else listeners.add(listener);
      },
      isOpen: () => open && !socket.destroyed,
      close: () => terminate(new Error("Local ACP connection closed")),
    };
    // Attach terminal observers before initiating the socket connect. Keep
    // the error observer for the whole FD lifetime (including after close).
    socket.on("error", () => terminate(new Error("Local ACP connection failed")));
    socket.once("close", () => terminate(new Error("Local ACP connection closed")));
    socket.once("connect", () => {
      if (terminal) return;
      void (async () => {
        try {
          const after = await inspectCustody(options);
          if (before.length !== after.length || before.some((row, i) => row.some((value, j) => value !== after[i][j]))) throw new Error();
        } catch {
          terminate(new Error("Local ACP socket identity changed during connection"));
          return;
        }
        if (terminal) return;
        if (socket.destroyed) { terminate(new Error("Local ACP connection closed")); return; }
        clearTimeout(timer);
        open = true;
        resolve(transport);
      })();
    });
    timer = setTimeout(() => terminate(new Error("Local ACP connection timed out")), options.timeoutMs);
    try { socket.connect(options.path); }
    catch { terminate(new Error("Local ACP connection failed")); }
  });
}

/** @internal Test-only seam. Installed Desk must call connectLocalDeskAcp. */
export { connectVerifiedLocalAcp as connectLocalAcpForTest };

export async function connectLocalDeskAcp(): Promise<LocalDeskAcpTransport> {
  const runtimeUid = process.getuid?.();
  if (runtimeUid === undefined || runtimeUid <= 0) throw new Error("Local ACP requires a non-root runtime account");
  return connectVerifiedLocalAcp({ path: ACP_SOCKET, directoryRoot: "/", directoryUid: 0,
    runtimeUid, timeoutMs: CONNECT_TIMEOUT_MS, readStat: lstat, createSocket: () => new Socket() });
}
