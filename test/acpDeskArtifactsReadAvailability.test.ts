import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type BridgeDb } from "../src/db.js";
import { cleanOutputDir, prepareOutputDir } from "../src/fileOutput.js";
import { cleanupExpiredDeskArtifacts, deskArtifactDirectory, listDeskArtifacts, listDeskArtifactsMany, readDeskArtifact, retainDeskArtifacts } from "../src/acpServer/artifacts.js";

let data: string;
let db: BridgeDb;
beforeEach(async () => {
  data = await mkdtemp(join(tmpdir(), "desk-artifact-read-"));
  db = openDb(join(data, "interactive.sqlite"), { databaseRole: "interactive" });
});
afterEach(async () => {
  db.close();
  await rm(data, { recursive: true, force: true });
});

describe("Desk artifact readback availability", () => {
  it("keeps Workstream and artifact reads available when deferred publication cannot prove the byte cap", async () => {
    const a = `acp:${randomUUID()}`, runA = randomUUID();
    const b = `acp:${randomUUID()}`, runB = randomUUID();
    const dirA = await prepareOutputDir(a, "codex", runA);
    const dirB = await prepareOutputDir(b, "codex", runB);
    try {
      // B stages output while its Run is still active.
      db.insertRun(runB, { surfaceIdentity: "acp:outward", chatKey: b }, "codex");
      await writeFile(join(dirB, "b.txt"), "b bytes");
      await retainDeskArtifacts(dirB, b, runB, 0, db);
      // A completes and is published normally.
      db.insertRun(runA, { surfaceIdentity: "acp:outward", chatKey: a }, "codex");
      await writeFile(join(dirA, "a.txt"), "a bytes");
      await retainDeskArtifacts(dirA, a, runA, 0, db);
      db.updateRunCompleted(runA, "done", null);
      cleanupExpiredDeskArtifacts(db);
      const [published] = await listDeskArtifacts(a, db);
      expect(published?.name).toBe("a.txt");
      // A's committed manifest becomes unverifiable while its bytes remain.
      const manifest = join(deskArtifactDirectory(db, a, runA), ".desk-artifacts.json");
      const outside = join(data, "outside-manifest");
      await rename(manifest, outside);
      await symlink(outside, manifest);
      // B settles; its post-commit publication would be deferred.
      db.updateRunCompleted(runB, "done", null);
      expect(() => cleanupExpiredDeskArtifacts(db)).toThrow("unverified durable artifact bytes");

      // Readback must fail closed for B's unpublished files, not fail the request.
      await expect(listDeskArtifactsMany([a, b], db)).resolves.toBeInstanceOf(Map);
      await expect(listDeskArtifacts(b, db)).resolves.toEqual([]);
      await expect(readDeskArtifact(b, randomUUID(), db)).resolves.toEqual({ status: "not_found" });
      expect(fs.existsSync(outside)).toBe(true);
    } finally {
      await cleanOutputDir(dirA);
      await cleanOutputDir(dirB);
    }
  });
});
