import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { readDeskInstallationIdentityForTest } from "../src/desk/localInstallationIdentity.js";

it.each(["valid", "missing", "wrong role", "wrong path", "wrong id", "unsafe id"] as const)("reads only verified interactive installation identity (%s)", mode => {
  const root = mkdtempSync(join(tmpdir(), "desk-installation-identity-"));
  const path = join(root, "bridge.sqlite");
  try {
    const db = openDb(path, { databaseRole: "interactive" });
    const id = mode === "unsafe id" ? "unsafe\nvalue" : "install-original";
    try {
      if (mode !== "missing") {
        db.raw.prepare("INSERT INTO settings (key,value) VALUES (?,?)").run("agent_bridge_installation_id", id);
        db.raw.prepare("INSERT INTO settings (key,value) VALUES (?,?)").run("agent_bridge_database_provenance", JSON.stringify({
          schemaVersion: 1, source: "fresh-install", role: mode === "wrong role" ? "shared" : "interactive",
          path: mode === "wrong path" ? path + ".other" : path, installationId: mode === "wrong id" ? "other" : id,
        }));
      }
      db.raw.pragma("wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    const hash = () => createHash("sha256").update(readFileSync(path)).digest("hex");
    const before = hash();
    if (mode === "valid") expect(readDeskInstallationIdentityForTest(path)).toBe(id);
    else expect(() => readDeskInstallationIdentityForTest(path)).toThrow();
    expect(hash()).toBe(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
