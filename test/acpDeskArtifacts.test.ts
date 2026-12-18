import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { copyFile, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanOutputDir, prepareOutputDir } from "../src/fileOutput.js";
import { listDeskArtifacts, readDeskArtifact, retainDeskArtifacts } from "../src/acpServer/artifacts.js";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs/promises")>() }));

describe("outward ACP generated file handoff", () => {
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
      await writeFile(join(dir, "legacy.txt"), "legacy bytes");
      await retainDeskArtifacts(dir, conversation, runId, 0);
      const [original] = await listDeskArtifacts(conversation);
      await rename(join(dir, `.artifact-${original!.id}`), join(dir, "legacy.txt"));
      await retainDeskArtifacts(dir, conversation, runId, 1);
      expect(await readDeskArtifact(conversation, original!.id)).toMatchObject({
        status: "found", base64: Buffer.from("legacy bytes").toString("base64"),
      });
    } finally { await cleanOutputDir(dir); }
  });

  it("does not double-count retained bytes and preserves links when quota rejects additions", async () => {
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
      expect(await retainDeskArtifacts(dir, conversation, runId, 4)).toEqual({ retained: 2, discarded: 0 });
      // A separate Run exceeds the conversation quota without evicting old links.
      const newRun = randomUUID();
      const extra = await prepareOutputDir(conversation, "codex", newRun);
      dirs.push(extra);
      await writeFile(join(extra, "extra.txt"), "new output");
      expect(await retainDeskArtifacts(extra, conversation, newRun, 4)).toEqual({ retained: 0, discarded: 1 });
      expect(await listDeskArtifacts(conversation)).toEqual(original);
      expect(await readDeskArtifact(conversation, original[0]!.id)).toMatchObject({
        status: "found", base64: chunk.toString("base64"),
      });
    } finally { for (const dir of dirs) await cleanOutputDir(dir); }
  });

  it("keeps committed artifacts readable after a partial manifest write fails", async () => {
    const conversation = `acp:${randomUUID()}`;
    const runId = randomUUID();
    const dir = await prepareOutputDir(conversation, "codex", runId);
    try {
      await writeFile(join(dir, "first.txt"), "original");
      await retainDeskArtifacts(dir, conversation, runId, 0);
      const [original] = await listDeskArtifacts(conversation);
      await writeFile(join(dir, "second.txt"), "addition");
      const realWrite = fs.writeFile;
      const fault = vi.spyOn(fs, "writeFile").mockImplementation(async (path, data, options) => {
        if (String(path).includes(".desk-artifacts.json")) {
          await realWrite(path, "{", options);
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

  it("rejects symlinks, unsupported file types and oversized output without exposing bytes", async () => {
    const conversation = `acp:${randomUUID()}`;
    const dir = await prepareOutputDir(conversation, "claude", randomUUID());
    try {
      await symlink("/etc/passwd", join(dir, "private.pdf"));
      await writeFile(join(dir, "unsafe.exe"), "not allowed");
      await writeFile(join(dir, "too-large.pdf"), Buffer.alloc(8 * 1024 * 1024 + 1));
      const saved = await retainDeskArtifacts(dir, conversation, randomUUID(), 0);
      expect(saved).toEqual({ retained: 0, discarded: 3 });
      expect(await listDeskArtifacts(conversation)).toEqual([]);
    } finally { await cleanOutputDir(dir); }
  });
});
