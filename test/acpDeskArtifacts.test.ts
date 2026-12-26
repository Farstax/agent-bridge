import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { copyFile, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type BridgeDb } from "../src/db.js";
import { cleanOutputDir, prepareOutputDir } from "../src/fileOutput.js";
import { listDeskArtifacts as list, readDeskArtifact as read, retainDeskArtifacts as retain, cleanupExpiredDeskArtifacts, deskArtifactDirectory, stagedDeskRunArtifacts, discardDeskRunArtifacts } from "../src/acpServer/artifacts.js";

vi.mock("node:fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>() }));
vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs/promises")>() }));
let fixtureData: string;
let fixtureDb: BridgeDb;
beforeEach(async () => {
  fixtureData = await mkdtemp(join(tmpdir(), "desk-artifact-fixture-"));
  fixtureDb = openDb(join(fixtureData, "interactive.sqlite"), { databaseRole: "interactive" });
});
afterEach(async () => {
  fixtureDb.close();
  await rm(fixtureData, { recursive: true, force: true });
});
const listDeskArtifacts = (conversationId: string) => list(conversationId, fixtureDb);
const readDeskArtifact = (conversationId: string, id: string) => read(conversationId, id, fixtureDb);
async function retainDeskArtifacts(dir: string, conversationId: string, runId: string, turnIndex: number, db = fixtureDb, now = Date.now()) {
  if (!db.getRun(runId)) db.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversationId }, "codex");
  const result = await retain(dir, conversationId, runId, turnIndex, db, now);
  db.updateRunCompleted(runId, "done", null);
  return result;
}

describe("outward ACP generated file handoff", () => {
  it("retains accepted delivery outside the temporary tree across a reopen, and reports expiry at day seven", async () => {
    const data = await mkdtemp(join(tmpdir(), "desk-artifact-data-"));
    const path = join(data, "interactive.sqlite");
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    const db = openDb(path, { databaseRole: "interactive" });
    const now = Date.now();
    try {
      db.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      await writeFile(join(dir, "report.txt"), "durable bytes");
      expect(await retain(dir, conversation, runId, 0, db, now)).toEqual({ retained: 1, discarded: 0 });
      const [item] = stagedDeskRunArtifacts(conversation, runId, db);
      expect(Date.parse(item!.expiresAt) - now).toBe(7 * 24 * 60 * 60 * 1000);
      db.updateRunCompleted(runId, "done", null);
      // Model process death immediately after terminal settlement, before
      // post-commit artifact publication or any readback.
      db.close();
      await cleanOutputDir(dir); // the temporary delivery directory is no longer the artifact store
      // Run the actual temporary-file janitor against an isolated tmp tree
      // alongside the durable data/ directory. It removes an aged delivery
      // directory but cannot touch the artifact store.
      const scratch = join(data, "bridge-out", "old-run");
      fs.mkdirSync(scratch, { recursive: true });
      fs.writeFileSync(join(scratch, "scratch.txt"), "temporary");
      const past = new Date(now - 48 * 60 * 60 * 1000);
      fs.utimesSync(scratch, past, past);
      execFileSync("bash", [new URL("../scripts/reap-tmp-artifacts.sh", import.meta.url).pathname], {
        env: { ...process.env, HOME: join(data, "empty-home"), REAP_TMP_ROOT: data, REAP_REPORT_ROOT: data,
          REAP_WORKTREE_REPOS: ",", REAP_DETACHED_CHECKOUTS: "", DB_PATH: "", BRIDGE_DB_PATH: "", BRIDGE_CURRENT_RELEASE_DIR: "", REAP_REQUIRE_INTERACTIVE_DB: "0" },
      });
      expect(fs.existsSync(scratch)).toBe(false);
      const reopened = openDb(path, { databaseRole: "interactive" });
      try {
        expect(await read(conversation, item!.id, reopened, now + 6 * 24 * 60 * 60 * 1000)).toMatchObject({ status: "found", base64: Buffer.from("durable bytes").toString("base64") });
        expect(await read(conversation, item!.id, reopened, now + 7 * 24 * 60 * 60 * 1000)).toMatchObject({ status: "expired" });
      } finally { reopened.close(); }
    } finally { if (db.raw.open) db.close(); await cleanOutputDir(dir); await rm(data, { recursive: true, force: true }); }
  });

  it("retains SVG and Office files, reads exact bytes and isolates Workstreams", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
    const document = Buffer.from("office test fixture");
    try {
      await writeFile(join(dir, "cat.svg"), svg);
      await writeFile(join(dir, "report.xlsx"), document);
      const saved = await retainDeskArtifacts(dir, conversation, runId, 2);
      expect(saved).toEqual({ retained: 2, discarded: 0 });
      const files = await listDeskArtifacts(conversation);
      expect(files.map((item) => item.name)).toEqual(["cat.svg", "report.xlsx"]);
      expect(files.every((item) => item.turnIndex === 2 && item.runId === runId)).toBe(true);
      expect((await readDeskArtifact(conversation, files[0]!.id))).toMatchObject({
        status: "found", base64: svg.toString("base64"),
      });
      expect((await readDeskArtifact(conversation, files[1]!.id))).toMatchObject({
        status: "found", base64: document.toString("base64"),
      });
      expect(await readDeskArtifact(`acp:${randomUUID()}`, files[0]!.id)).toEqual({ status: "not_found" });
      expect(await readDeskArtifact(conversation, randomUUID())).toEqual({ status: "not_found" });
      expect((await listDeskArtifacts(conversation)).map((item) => item.id)).toEqual(files.map((item) => item.id));
    } finally { await cleanOutputDir(dir); }
  });

  it("preserves retained image identity and bytes when the same Run prepares recovery", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    const nativeDir = await mkdtemp(join(tmpdir(), "native-image-"));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=", "base64");
    try {
      // The pinned Codex ACP image result reports the exact generated file as savedPath.
      const nativeResult = { savedPath: join(nativeDir, "generated.png") };
      await writeFile(nativeResult.savedPath, png);
      await copyFile(nativeResult.savedPath, join(dir, "image.png"));
      await retainDeskArtifacts(dir, conversation, runId, 2);
      const [original] = await listDeskArtifacts(conversation);
      expect(original).toBeDefined();
      expect(await prepareOutputDir(conversation, "codex", runId)).toBe(dir);
      expect(await listDeskArtifacts(conversation)).toEqual([original]);
      expect(await readDeskArtifact(conversation, original!.id)).toMatchObject({
        status: "found", base64: png.toString("base64"),
        artifact: { runId, turnIndex: 2 },
      });
    } finally { await cleanOutputDir(dir); await rm(nativeDir, { recursive: true, force: true }); }
  });

  it("retains additional output without replacing existing artifact IDs or expiry", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      await writeFile(join(dir, "first.png"), "first image");
      await retainDeskArtifacts(dir, conversation, runId, 2);
      const [original] = await listDeskArtifacts(conversation);
      await prepareOutputDir(conversation, "codex", runId);
      await writeFile(join(dir, "second.png"), "second image");
      await retainDeskArtifacts(dir, conversation, runId, 3);
      const files = await listDeskArtifacts(conversation);
      expect(files).toHaveLength(2);
      expect(files.find(file => file.name === "first.png")).toEqual(original);
      expect(files.find(file => file.name === "second.png")).toMatchObject({
        runId, turnIndex: 3, expiresAt: original!.expiresAt,
      });
      expect(await readDeskArtifact(conversation, original!.id)).toMatchObject({
        status: "found", base64: Buffer.from("first image").toString("base64"),
      });
    } finally { await cleanOutputDir(dir); }
  });

  it("preserves retained bytes if recovery overwrites the original filename", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      await writeFile(join(dir, "image.png"), "original image");
      await retainDeskArtifacts(dir, conversation, runId, 0);
      const [original] = await listDeskArtifacts(conversation);
      await prepareOutputDir(conversation, "codex", runId);
      await writeFile(join(dir, "image.png"), "replacement");
      await retainDeskArtifacts(dir, conversation, runId, 1);
      const retained = await listDeskArtifacts(conversation);
      expect(retained).toHaveLength(2);
      const replacement = retained.find(artifact => artifact.id !== original!.id)!;
      expect(await readDeskArtifact(conversation, replacement.id)).toMatchObject({
        status: "found", base64: Buffer.from("replacement").toString("base64"),
      });
      expect(await readDeskArtifact(conversation, original!.id)).toMatchObject({
        status: "found", base64: Buffer.from("original image").toString("base64"),
      });
    } finally { await cleanOutputDir(dir); }
  });

  it("keeps legacy retained files readable on repeated retention", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      const now = Date.now();
      fixtureDb.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      fixtureDb.updateRunCompleted(runId, "done", null);
      const expiresAt = new Date(now + 24 * 60 * 60 * 1000).toISOString();
      const original = { id: randomUUID(), runId, turnIndex: 0, name: "legacy.txt", size: 12, mimeType: "text/plain", expiresAt };
      await writeFile(join(dir, "legacy.txt"), "legacy bytes");
      await writeFile(join(dir, ".desk-artifacts.json"), JSON.stringify({ conversationId: conversation, runId, expiresAt, artifacts: [original] }));
      await writeFile(join(dir, ".delivery-retained.json"), JSON.stringify({ expiresAt }));
      await retainDeskArtifacts(dir, conversation, runId, 1);
      expect(await listDeskArtifacts(conversation)).toEqual([original]);
      expect(await read(conversation, original.id, fixtureDb, now + 24 * 60 * 60 * 1000)).toMatchObject({ status: "expired" });
      expect(await readDeskArtifact(conversation, original!.id)).toMatchObject({
        status: "found", base64: Buffer.from("legacy bytes").toString("base64"),
      });
    } finally { await cleanOutputDir(dir); }
  });

  it("does not double-count retained bytes and evicts the oldest available file under quota pressure", async () => {
    const conversation = `acp:${randomUUID()}`;
    const dirs: string[] = [];
    const chunk = Buffer.alloc(8 * 1024 * 1024, 1);
    try {
      for (let index = 0; index < 4; index++) {
        const runId = randomUUID();
        const dir = await prepareOutputDir(conversation, "codex", runId);
        dirs.push(dir);
        await writeFile(join(dir, "a.png"), chunk);
        await writeFile(join(dir, "b.png"), chunk);
        expect(await retainDeskArtifacts(dir, conversation, runId, index)).toEqual({ retained: 2, discarded: 0 });
      }
      const original = await listDeskArtifacts(conversation);
      const dir = dirs[0]!;
      const runId = original[0]!.runId;
      await prepareOutputDir(conversation, "codex", runId);
      expect(await retainDeskArtifacts(dir, conversation, runId, 4)).toEqual({ retained: 2, discarded: 0 });
      // A separate Run exceeds the conversation quota; the oldest file must be evicted.
      const newRun = randomUUID();
      const extra = await prepareOutputDir(conversation, "codex", newRun);
      dirs.push(extra);
      await writeFile(join(extra, "extra.txt"), "new output");
      fixtureDb.insertRun(newRun, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      expect(await retain(extra, conversation, newRun, 4, fixtureDb)).toEqual({ retained: 1, discarded: 0 });
      const target = join(deskArtifactDirectory(fixtureDb, conversation, original[0]!.runId), `.artifact-${original[0]!.id}`);
      const actualOpen = fsp.open;
      const fault = vi.spyOn(fsp, "open").mockImplementation(async (path, flags, mode) => {
        const handle = await actualOpen(path, flags, mode);
        if (String(path) === target) {
          // The target inode remains readable via the open descriptor even
          // after the cap owner marks it evicted and unlinks it.
          fixtureDb.updateRunCompleted(newRun, "done", null);
          cleanupExpiredDeskArtifacts(fixtureDb);
          expect(fs.existsSync(target)).toBe(false);
        }
        return handle;
      });
      try {
        const result = await readDeskArtifact(conversation, original[0]!.id);
        expect(result).toMatchObject({ status: "evicted" });
        expect(result).not.toHaveProperty("base64");
      } finally { fault.mockRestore(); }
      expect((await listDeskArtifacts(conversation)).find(item => item.id === original[0]!.id)).toMatchObject({ availability: "evicted" });
      expect(await readDeskArtifact(conversation, original[0]!.id)).toMatchObject({ status: "evicted" });
      expect(await readDeskArtifact(conversation, original[1]!.id)).toMatchObject({ status: "found", base64: chunk.toString("base64") });
    } finally { for (const dir of dirs) await cleanOutputDir(dir); }
  });

  it("reclaims expired files before evicting unexpired delivery at the conversation cap", async () => {
    const conversation = `acp:${randomUUID()}`;
    const dirs: string[] = [];
    const bytes = Buffer.alloc(8 * 1024 * 1024, 1);
    const now = Date.now(), week = 7 * 24 * 60 * 60 * 1000;
    try {
      for (let index = 0; index < 4; index++) {
        const runId = randomUUID();
        const dir = await prepareOutputDir(conversation, "codex", runId); dirs.push(dir);
        await writeFile(join(dir, "a.png"), bytes); await writeFile(join(dir, "b.png"), bytes);
        const time = index === 0 ? now - week : now - 1;
        await retainDeskArtifacts(dir, conversation, runId, index, fixtureDb, time);
        await list(conversation, fixtureDb, time);
      }
      const prior = await list(conversation, fixtureDb, now - 1);
      expect(prior).toHaveLength(8);
      expect(prior.every(item => item.availability === undefined)).toBe(true);
      const nextRun = randomUUID();
      const dir = await prepareOutputDir(conversation, "codex", nextRun); dirs.push(dir);
      await writeFile(join(dir, "report.txt"), "new");
      await retainDeskArtifacts(dir, conversation, nextRun, 4, fixtureDb, now);
      const current = await list(conversation, fixtureDb, now);
      expect(current.filter(item => item.availability === "expired").map(item => item.id)).toEqual(prior.slice(0, 2).map(item => item.id));
      expect(current.filter(item => item.availability === "evicted")).toEqual([]);
      expect(current.find(item => item.runId === nextRun)?.availability).toBeUndefined();
    } finally { for (const dir of dirs) await cleanOutputDir(dir); }
  });

  it("evicts an older recovered candidate before newer already-published files", async () => {
    const conversation = `acp:${randomUUID()}`, oldRun = randomUUID(), now = Date.now();
    const dirs: string[] = [];
    const bytes = Buffer.alloc(8 * 1024 * 1024, 1);
    try {
      fixtureDb.insertRun(oldRun, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      const oldDir = await prepareOutputDir(conversation, "codex", oldRun); dirs.push(oldDir);
      await writeFile(join(oldDir, "older.txt"), "old");
      await retain(oldDir, conversation, oldRun, 0, fixtureDb, now - 1000);
      const [older] = stagedDeskRunArtifacts(conversation, oldRun, fixtureDb);
      // Other completed files fill the cap before this delayed candidate's
      // terminal publication resumes.
      for (let index = 0; index < 4; index++) {
        const runId = randomUUID();
        const dir = await prepareOutputDir(conversation, "codex", runId); dirs.push(dir);
        await writeFile(join(dir, "a.png"), bytes); await writeFile(join(dir, "b.png"), bytes);
        await retainDeskArtifacts(dir, conversation, runId, index + 1, fixtureDb, now + index);
        await list(conversation, fixtureDb, now + index);
      }
      const prior = await list(conversation, fixtureDb, now + 4);
      expect(prior).toHaveLength(8);
      fixtureDb.updateRunCompleted(oldRun, "done", null);
      const after = await list(conversation, fixtureDb, now + 4);
      expect(after.find(item => item.id === older!.id)?.availability).toBe("evicted");
      expect(after.filter(item => !item.availability)).toEqual(prior);
      expect(await read(conversation, older!.id, fixtureDb, now + 4)).toMatchObject({ status: "evicted" });
    } finally { for (const dir of dirs) await cleanOutputDir(dir); }
  });

  it("enforces the guest cap across Workstreams and keeps the eviction reason durable", async () => {
    const bytes = Buffer.alloc(8 * 1024 * 1024, 1);
    const dirs: string[] = [];
    const oldestConversation = `acp:${randomUUID()}`;
    const conversations = [oldestConversation, `acp:${randomUUID()}`, `acp:${randomUUID()}`];
    const now = Date.now();
    try {
      for (let index = 0; index < 6; index++) {
        const conversation = conversations[Math.floor(index / 2)]!;
        const runId = randomUUID();
        const dir = await prepareOutputDir(conversation, "codex", runId); dirs.push(dir);
        await writeFile(join(dir, "a.png"), bytes); await writeFile(join(dir, "b.png"), bytes);
        await retainDeskArtifacts(dir, conversation, runId, index, fixtureDb, now + index);
        await list(conversation, fixtureDb, now + index);
      }
      const [oldest] = await list(oldestConversation, fixtureDb, now + 6);
      const extra = `acp:${randomUUID()}`, extraRun = randomUUID();
      const dir = await prepareOutputDir(extra, "codex", extraRun); dirs.push(dir);
      await writeFile(join(dir, "report.txt"), "new file");
      await retainDeskArtifacts(dir, extra, extraRun, 6, fixtureDb, now + 6);
      // Separate DB connection simulates another ACP client promoting a
      // completed candidate. The quota transaction is on the shared DB.
      const path = fixtureDb.raw.name;
      const reader = openDb(path, { databaseRole: "interactive" });
      try {
        expect(await list(extra, reader, now + 6)).toHaveLength(1);
        expect(await read(oldestConversation, oldest!.id, fixtureDb, now + 6)).toMatchObject({ status: "evicted" });
        expect(await read(oldestConversation, oldest!.id, reader, now + 6)).toMatchObject({ status: "evicted" });
        expect(fs.existsSync(join(deskArtifactDirectory(reader, oldestConversation, oldest!.runId), `.artifact-${oldest!.id}`))).toBe(false);
        const all = (await Promise.all([...conversations, extra].map(conv => list(conv, reader, now + 6)))).flat();
        expect(all.filter(item => !item.availability).reduce((sum, item) => sum + item.size, 0)).toBe(88 * 1024 * 1024 + 8);
        expect(all.filter(item => item.availability === "evicted")).toHaveLength(1);
      } finally { reader.close(); }
    } finally { for (const dir of dirs) await cleanOutputDir(dir); }
  });

  it("does not expose staged evidence or evict completed delivery before durable Run settlement", async () => {
    const conversation = `acp:${randomUUID()}`;
    const dirs: string[] = [];
    const bytes = Buffer.alloc(8 * 1024 * 1024, 1);
    try {
      for (let index = 0; index < 4; index++) {
        const runId = randomUUID();
        const dir = await prepareOutputDir(conversation, "codex", runId); dirs.push(dir);
        await writeFile(join(dir, "first.png"), bytes);
        await writeFile(join(dir, "second.png"), bytes);
        await retainDeskArtifacts(dir, conversation, runId, index);
      }
      const original = await listDeskArtifacts(conversation);
      const runId = randomUUID();
      fixtureDb.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      const dir = await prepareOutputDir(conversation, "codex", runId); dirs.push(dir);
      await writeFile(join(dir, "candidate.txt"), "not yet accepted");
      await retain(dir, conversation, runId, 4, fixtureDb);
      const [candidate] = stagedDeskRunArtifacts(conversation, runId, fixtureDb);
      expect(candidate).toBeDefined();
      expect(await listDeskArtifacts(conversation)).toEqual(original);
      expect(await readDeskArtifact(conversation, candidate!.id)).toEqual({ status: "not_found" });
      cleanupExpiredDeskArtifacts(fixtureDb);
      expect(stagedDeskRunArtifacts(conversation, runId, fixtureDb)).toEqual([candidate]);
      fixtureDb.updateRunCancelled(runId, "stopped");
      await discardDeskRunArtifacts(conversation, runId, fixtureDb);
      expect(stagedDeskRunArtifacts(conversation, runId, fixtureDb)).toEqual([]);
      expect(fs.existsSync(deskArtifactDirectory(fixtureDb, conversation, runId))).toBe(false);
      expect(await listDeskArtifacts(conversation)).toEqual(original);
    } finally { for (const dir of dirs) await cleanOutputDir(dir); }
  });

  it("sweeps expired bytes but keeps bounded expiry readback", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const now = Date.now();
    const week = 7 * 24 * 60 * 60 * 1000;
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      await writeFile(join(dir, "report.txt"), "week of data");
      await retainDeskArtifacts(dir, conversation, runId, 0, fixtureDb, now);
      const [artifact] = await list(conversation, fixtureDb, now);
      const durable = deskArtifactDirectory(fixtureDb, conversation, runId);
      cleanupExpiredDeskArtifacts(fixtureDb, now + week);
      expect(fs.existsSync(join(durable, `.artifact-${artifact!.id}`))).toBe(false);
      expect(await read(conversation, artifact!.id, fixtureDb, now + week)).toMatchObject({ status: "expired" });
      expect(await list(conversation, fixtureDb, now + week)).toEqual([{ ...artifact, availability: "expired" }]);
      cleanupExpiredDeskArtifacts(fixtureDb, now + 2 * week);
      expect(await read(conversation, artifact!.id, fixtureDb, now + 2 * week)).toEqual({ status: "not_found" });
      expect(fs.existsSync(durable)).toBe(false);
    } finally { await cleanOutputDir(dir); }
  });

  it("reclaims failed pending bytes through the existing expiry owner after a restart", async () => {
    const conversation = `acp:${randomUUID()}`, runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      fixtureDb.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      await writeFile(join(dir, "candidate.txt"), "private staged bytes");
      await retain(dir, conversation, runId, 0, fixtureDb);
      const [candidate] = stagedDeskRunArtifacts(conversation, runId, fixtureDb);
      fixtureDb.updateRunFailed(runId, "rejected");
      const path = fixtureDb.raw.name;
      fixtureDb.close(); fixtureDb = openDb(path, { databaseRole: "interactive" });
      cleanupExpiredDeskArtifacts(fixtureDb);
      expect(await readDeskArtifact(conversation, candidate!.id)).toEqual({ status: "not_found" });
      expect(fs.existsSync(deskArtifactDirectory(fixtureDb, conversation, runId))).toBe(false);
    } finally { await cleanOutputDir(dir); }
  });

  it("bounds unavailable metadata count even before its age horizon", async () => {
    const conversation = `acp:${randomUUID()}`;
    const expiresAt = new Date(Date.now() + 10000).toISOString();
    const originalIds: string[] = [];
    for (let index = 0; index < 129; index++) {
      const runId = randomUUID();
      fixtureDb.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      fixtureDb.updateRunCompleted(runId, "done", null);
      const dir = deskArtifactDirectory(fixtureDb, conversation, runId);
      fs.mkdirSync(dir, { mode: 0o700 });
      const artifacts = Array.from({ length: 8 }, (_, file) => ({
        id: randomUUID(), runId, turnIndex: index, name: `file-${file}.txt`, mimeType: "text/plain",
        size: 1, expiresAt, availability: "evicted",
      }));
      originalIds.push(...artifacts.map(item => item.id));
      fs.writeFileSync(join(dir, ".desk-artifacts.json"), JSON.stringify({ conversationId: conversation, runId, expiresAt, published: true, artifacts }), { mode: 0o600 });
    }
    expect(await listDeskArtifacts(conversation)).toHaveLength(1032);
    cleanupExpiredDeskArtifacts(fixtureDb);
    const currentIds = (await listDeskArtifacts(conversation)).map(item => item.id);
    expect(currentIds).toHaveLength(1024);
    expect(originalIds.slice(0, 8).every(id => !currentIds.includes(id))).toBe(true);
  });

  it("keeps committed artifacts readable after a partial manifest write fails", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      await writeFile(join(dir, "first.txt"), "original");
      await retainDeskArtifacts(dir, conversation, runId, 0);
      const [original] = await listDeskArtifacts(conversation);
      await prepareOutputDir(conversation, "codex", runId);
      await writeFile(join(dir, "second.txt"), "addition");
      const realWrite = fs.writeFileSync;
      const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
        if (String(path).includes(".desk-artifacts.json")) {
          realWrite(path, "{", options);
          throw new Error("injected partial write");
        }
        return realWrite(path, data, options);
      });
      try {
        await expect(retainDeskArtifacts(dir, conversation, runId, 1)).rejects.toThrow("injected partial write");
      } finally { fault.mockRestore(); }
      expect(await listDeskArtifacts(conversation)).toEqual([original]);
      expect(await readDeskArtifact(conversation, original!.id)).toMatchObject({
        status: "found", base64: Buffer.from("original").toString("base64"),
      });
    } finally { await cleanOutputDir(dir); }
  });

  it("recovers the exact Run's interrupted initial manifest and reaps only stale incomplete directories", async () => {
    const conversation = `acp:${randomUUID()}`, runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    fixtureDb.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
    const active = deskArtifactDirectory(fixtureDb, conversation, runId);
    const orphan = deskArtifactDirectory(fixtureDb, conversation, randomUUID());
    const ambiguous = deskArtifactDirectory(fixtureDb, conversation, randomUUID());
    try {
      for (const item of [active, orphan, ambiguous]) {
        fs.mkdirSync(item, { mode: 0o700 });
        fs.writeFileSync(join(item, `.desk-artifacts.json.${randomUUID()}.tmp`), "{", { mode: 0o600 });
      }
      fs.writeFileSync(join(ambiguous, ".desk-artifacts.json"), "{");
      const past = new Date(Date.now() - 48 * 60 * 60 * 1000);
      for (const item of [active, orphan, ambiguous]) fs.utimesSync(item, past, past);
      cleanupExpiredDeskArtifacts(fixtureDb);
      expect(fs.existsSync(active)).toBe(true); // exact live Run
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.existsSync(ambiguous)).toBe(true); // unknown committed manifest, fail closed
      await writeFile(join(dir, "report.txt"), "retry");
      expect(await retainDeskArtifacts(dir, conversation, runId, 0)).toEqual({ retained: 1, discarded: 0 });
      const [artifact] = await listDeskArtifacts(conversation);
      expect(await readDeskArtifact(conversation, artifact!.id)).toMatchObject({ status: "found", base64: Buffer.from("retry").toString("base64") });
    } finally { await cleanOutputDir(dir); }
  });

  it("recovers a completed but unpromoted file after a publication fault without another Run", async () => {
    const conversation = `acp:${randomUUID()}`, runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      fixtureDb.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      await writeFile(join(dir, "report.txt"), "staged");
      await retain(dir, conversation, runId, 0, fixtureDb);
      const [staged] = stagedDeskRunArtifacts(conversation, runId, fixtureDb);
      fixtureDb.updateRunCompleted(runId, "done", null);
      const realWrite = fs.writeFileSync;
      const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
        if (String(path).includes(".desk-artifacts.json") && JSON.parse(String(data)).published === true) throw new Error("publication interrupted");
        return realWrite(path, data, options);
      });
      try { expect(() => cleanupExpiredDeskArtifacts(fixtureDb)).toThrow("publication interrupted"); }
      finally { fault.mockRestore(); }
      expect(stagedDeskRunArtifacts(conversation, runId, fixtureDb)).toEqual([staged]);
      const path = fixtureDb.raw.name;
      fixtureDb.close(); fixtureDb = openDb(path, { databaseRole: "interactive" });
      expect(await readDeskArtifact(conversation, staged!.id)).toMatchObject({ status: "found", base64: Buffer.from("staged").toString("base64") });
      expect(await listDeskArtifacts(conversation)).toEqual([staged]);
    } finally { await cleanOutputDir(dir); }
  });

  it("does not treat provider-written scratch manifests or symlinked durable manifests as authority", async () => {
    const conversation = `acp:${randomUUID()}`, runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      fixtureDb.insertRun(runId, { surfaceIdentity: "acp:outward", chatKey: conversation }, "codex");
      const forged = randomUUID();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await writeFile(join(dir, "report.txt"), "real file");
      await writeFile(join(dir, ".desk-artifacts.json"), JSON.stringify({
        conversationId: conversation, runId, expiresAt,
        artifacts: [{ id: forged, runId, turnIndex: 3, name: "report.txt", mimeType: "text/plain", size: 9, expiresAt }],
      }));
      await writeFile(join(dir, ".delivery-retained.json"), JSON.stringify({ expiresAt }));
      await retainDeskArtifacts(dir, conversation, runId, 0);
      const [actual] = await listDeskArtifacts(conversation);
      expect(actual?.id).not.toBe(forged);
      expect(await readDeskArtifact(conversation, forged)).toEqual({ status: "not_found" });
      const durable = deskArtifactDirectory(fixtureDb, conversation, runId);
      const manifest = join(durable, ".desk-artifacts.json");
      const original = JSON.parse(fs.readFileSync(manifest, "utf8"));
      for (const patch of [{ name: "" }, { mimeType: undefined }, { turnIndex: -1 }]) {
        fs.writeFileSync(manifest, JSON.stringify({ ...original, artifacts: [{ ...original.artifacts[0], ...patch }] }));
        expect(await readDeskArtifact(conversation, actual!.id)).toEqual({ status: "not_found" });
      }
      fs.writeFileSync(manifest, JSON.stringify({ ...original, artifacts: Array.from({ length: 3 }, (_, i) => ({
        ...original.artifacts[0], id: i === 0 ? actual!.id : randomUUID(), size: 8 * 1024 * 1024,
      })) }));
      expect(await listDeskArtifacts(conversation)).toEqual([]);
      fs.writeFileSync(manifest, JSON.stringify(original));
      const target = join(fixtureData, "outside-manifest");
      await rename(manifest, target);
      await symlink(target, manifest);
      expect(await readDeskArtifact(conversation, actual!.id)).toEqual({ status: "not_found" });
      expect(() => cleanupExpiredDeskArtifacts(fixtureDb)).toThrow("unverified durable artifact bytes");
      expect(fs.existsSync(target)).toBe(true);
      expect(fs.existsSync(join(durable, `.artifact-${actual!.id}`))).toBe(true);
      expect(await listDeskArtifacts(conversation)).toEqual([]);
      const next = randomUUID();
      const source = await prepareOutputDir(conversation, "codex", next);
      try {
        await writeFile(join(source, "next.txt"), "must not over-admit");
        await expect(retainDeskArtifacts(source, conversation, next, 1)).rejects.toThrow("unverified durable artifact bytes");
        expect(fs.existsSync(deskArtifactDirectory(fixtureDb, conversation, next))).toBe(false);
      } finally { await cleanOutputDir(source); }
    } finally { await cleanOutputDir(dir); }
  });

  it("refuses a symlinked artifact data root without copying customer bytes outside it", async () => {
    const conversation = `acp:${randomUUID()}`, runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    const outside = await mkdtemp(join(fixtureData, "outside-"));
    try {
      await symlink(outside, join(fixtureData, "data"));
      await writeFile(join(dir, "report.txt"), "private bytes");
      await expect(retainDeskArtifacts(dir, conversation, runId, 0)).rejects.toThrow("unsafe Desk artifact data directory");
      expect(await fs.promises.readdir(outside)).toEqual([]);
    } finally { await cleanOutputDir(dir); }
  });

  it("rejects symlinks, unsupported file types and oversized output without exposing bytes", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "claude", runId);
    try {
      await symlink("/etc/passwd", join(dir, "private.pdf"));
      await writeFile(join(dir, "unsafe.exe"), "not allowed");
      await writeFile(join(dir, "too-large.pdf"), Buffer.alloc(8 * 1024 * 1024 + 1));
      const saved = await retainDeskArtifacts(dir, conversation, runId, 0);
      expect(saved).toEqual({ retained: 0, discarded: 3 });
      expect(await listDeskArtifacts(conversation)).toEqual([]);
    } finally { await cleanOutputDir(dir); }
  });
});
