import { PassThrough } from "node:stream";
import { createServer, Socket } from "node:net";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { connectLocalAcpForTest, type LocalAcpSocketStat } from "../src/desk/localAcpTransport.js";

const path = "/run/agent-bridge-desk-acp/acp.sock";
const parent = "/run/agent-bridge-desk-acp";
const runtimeUid = 1001;
const metadata = (kind: "directory" | "socket" | "symlink" | "file", uid: number, mode: number, ino: number): LocalAcpSocketStat => ({
  dev: 1, ino, uid, gid: uid, mode,
  isDirectory: () => kind === "directory", isSocket: () => kind === "socket",
});

class ProbeSocket extends PassThrough {
  calls: string[] = [];
  constructor(private readonly start: (socket: ProbeSocket) => void = socket => socket.emit("connect")) { super(); }
  connect(path: string) { this.calls.push(path); this.start(this); return this; }
}
function fixture(start?: (socket: ProbeSocket) => void) {
  const files = new Map<string, LocalAcpSocketStat>([
    ["/", metadata("directory", 0, 0o40755, 1)], ["/run", metadata("directory", 0, 0o40755, 2)],
    [parent, metadata("directory", 0, 0o40755, 3)], [path, metadata("socket", runtimeUid, 0o140600, 4)],
  ]);
  const socket = new ProbeSocket(start);
  const options = {
    path, directoryRoot: "/", directoryUid: 0, runtimeUid, timeoutMs: 25,
    readStat: async (name: string) => {
      const entry = files.get(name);
      if (!entry) throw new Error("missing fixture path");
      return entry;
    },
    createSocket: () => socket,
  };
  return { files, socket, options, connect: () => connectLocalAcpForTest(options) };
}
async function bounded<T>(promise: Promise<T>, timeoutMs = 300): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("fixture operation hung")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

describe("standalone Desk local ACP transport", () => {
  it("returns one owned duplex and replays its terminal event to a late subscriber", async () => {
    const f = fixture();
    const transport = await f.connect();
    expect(f.socket.calls).toEqual([path]);
    expect(transport.readable).toBe(f.socket);
    expect(transport.writable).toBe(f.socket);
    expect(transport.isOpen()).toBe(true);
    const terminal: Error[] = [];
    transport.onTerminal(error => terminal.push(error));
    f.socket.emit("error", new Error("fixture failure"));
    await once(f.socket, "close");
    expect(transport.isOpen()).toBe(false);
    expect(terminal).toHaveLength(1);
    const late: Error[] = [];
    transport.onTerminal(error => late.push(error));
    expect(late).toEqual(terminal);
    transport.close(); transport.close();
    expect(terminal).toHaveLength(1);
  });

  it("replays closure even when no subscriber was registered before the terminal event", async () => {
    const f = fixture();
    const transport = await f.connect();
    f.socket.emit("close");
    f.socket.emit("error", new Error("late fixture error"));
    expect(transport.isOpen()).toBe(false);
    const terminal: Error[] = [];
    transport.onTerminal(error => terminal.push(error));
    expect(terminal).toHaveLength(1);
    expect(f.socket.destroyed).toBe(true);
  });

  it("closes only its own duplex and reports terminal once", async () => {
    const f = fixture();
    const transport = await f.connect();
    const terminal: Error[] = [];
    transport.onTerminal(error => terminal.push(error));
    const closed = once(f.socket, "close");
    transport.close(); transport.close();
    expect(transport.isOpen()).toBe(false);
    await closed;
    expect(terminal).toHaveLength(1);
  });

  it.each([
    ["symlinked ancestor", "/run", metadata("symlink", 0, 0o120777, 2)],
    ["foreign ancestor", "/run", metadata("directory", runtimeUid, 0o40755, 2)],
    ["writable ancestor", "/run", metadata("directory", 0, 0o40777, 2)],
    ["writable parent", parent, metadata("directory", 0, 0o40775, 3)],
    ["foreign parent", parent, metadata("directory", runtimeUid, 0o40755, 3)],
    ["symlinked socket", path, metadata("symlink", runtimeUid, 0o120777, 4)],
    ["not a socket", path, metadata("file", runtimeUid, 0o100600, 4)],
    ["foreign socket UID", path, metadata("socket", runtimeUid + 1, 0o140600, 4)],
    ["wrong socket mode", path, metadata("socket", runtimeUid, 0o140660, 4)],
    ["missing socket", path, undefined],
  ] as const)("refuses %s before connecting", async (_name, changedPath, stat) => {
    const f = fixture();
    if (stat) f.files.set(changedPath, stat); else f.files.delete(changedPath);
    await expect(f.connect()).rejects.toThrow();
    expect(f.socket.calls).toEqual([]);
  });

  it.each([
    ["inode", metadata("socket", runtimeUid, 0o140600, 5)],
    ["device", { ...metadata("socket", runtimeUid, 0o140600, 4), dev: 2 }],
    ["owner", metadata("socket", runtimeUid + 1, 0o140600, 4)],
    ["group", { ...metadata("socket", runtimeUid, 0o140600, 4), gid: runtimeUid + 1 }],
    ["mode", metadata("socket", runtimeUid, 0o140660, 4)],
  ] as const)("refuses a changed socket %s after connecting and disposes the client", async (_name, replacement) => {
    const f = fixture(socket => { f.files.set(path, replacement); socket.emit("connect"); });
    await expect(f.connect()).rejects.toThrow();
    expect(f.socket.calls).toEqual([path]);
    expect(f.socket.destroyed).toBe(true);
  });

  it("refuses a changed directory inode across connect", async () => {
    const f = fixture(socket => { f.files.set(parent, metadata("directory", 0, 0o40755, 99)); socket.emit("connect"); });
    await expect(f.connect()).rejects.toThrow();
    expect(f.socket.destroyed).toBe(true);
  });

  it.each(["error", "close", "throw", "timeout"] as const)("rejects early %s without leaving the client hanging", async event => {
    const f = fixture(socket => {
      if (event === "error") socket.emit("error", new Error("fixture refusal"));
      if (event === "close") socket.emit("close");
      if (event === "throw") throw new Error("fixture refusal");
    });
    await expect(bounded(f.connect())).rejects.not.toThrow("fixture operation hung");
    expect(f.socket.calls).toEqual([path]);
    expect(f.socket.destroyed).toBe(true);
  });

  it("rejects closure while post-connect identity is still being checked", async () => {
    const f = fixture();
    const readStat = f.options.readStat;
    let reads = 0;
    f.options.readStat = async name => {
      if (++reads === 5) f.socket.emit("close");
      return readStat(name);
    };
    await expect(bounded(f.connect())).rejects.not.toThrow("fixture operation hung");
    expect(f.socket.destroyed).toBe(true);
  });
});

it("exchanges bytes over a real private Unix socket; closing the client preserves the listener", async () => {
  const root = await mkdtemp(join(tmpdir(), "desk-acp-client-"));
  const directory = join(root, "socket-dir");
  const socketPath = join(directory, "acp.sock");
  await mkdir(directory, { mode: 0o700 });
  const peers = new Set<Socket>();
  const server = createServer(peer => {
    peers.add(peer);
    peer.once("close", () => peers.delete(peer));
    peer.on("data", data => peer.write(data));
  });
  const uid = process.getuid!();
  const clients: Socket[] = [];
  const options = { path: socketPath, directoryRoot: root, directoryUid: uid, runtimeUid: uid,
    timeoutMs: 1_000, readStat: lstat, createSocket: () => {
      const client = new Socket();
      clients.push(client);
      return client;
    } };
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    await chmod(socketPath, 0o660);
    await expect(connectLocalAcpForTest(options)).rejects.toThrow();
    await chmod(socketPath, 0o600);
    await symlink(socketPath, join(directory, "alias.sock"));
    await expect(connectLocalAcpForTest({ ...options, path: join(directory, "alias.sock") })).rejects.toThrow();
    expect(clients).toEqual([]);
    for (const data of ["first", "second"]) {
      const transport = await connectLocalAcpForTest(options);
      const message = new Promise<string>(resolve => {
        let received = "";
        const receive = (chunk: Buffer) => {
          received += chunk.toString();
          if (received.length >= data.length) {
            transport.readable.off("data", receive);
            resolve(received);
          }
        };
        transport.readable.on("data", receive);
      });
      transport.writable.write(data);
      expect(await bounded(message, 3_000)).toBe(data);
      const closed = once(transport.readable, "close");
      transport.close(); await bounded(closed, 3_000);
      expect(server.listening).toBe(true);
    }
  } finally {
    for (const client of clients) client.destroy();
    for (const peer of peers) peer.destroy();
    if (server.listening) await bounded(new Promise<void>(resolve => server.close(() => resolve())), 3_000);
    await rm(root, { recursive: true, force: true });
  }
});
