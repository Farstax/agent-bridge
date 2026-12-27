import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireRealSystemdLock,
  actions,
  cleanupRoots,
  createFixture,
  createLegacyDb,
  executable,
  type Fixture,
  helperPath,
  metadata,
  prepareImmutableRelease,
  rewriteConfig,
  runRestore,
  runRollout,
  sha256,
  uniqueUnitName,
  units,
  useMinimalInventory,
  waitForAction,
} from "./support/rolloutFixture";

afterEach(cleanupRoots);

describe("guarded rollout helper", { timeout: 30_000 }, () => {
  it.each(["accepted", "malformed", "missing", "dangling"])("refuses managed %s receipt before ordinary rollout evidence", (kind) => {
    const fixture = useMinimalInventory(createFixture());
    const managed = join(fixture.root, "etc", "agent-bridge", "rollout-transaction");
    if (kind === "dangling") symlinkSync(join(fixture.root, "absent"), managed);
    else {
      mkdirSync(managed, { mode: 0o700 });
      if (kind !== "missing") writeFileSync(join(managed, "receipt.json"), kind === "accepted" ? JSON.stringify({
        version: 1, phase: "accepted", transactionId: "11111111-1111-1111-1111-111111111111",
        activeCommit: "a".repeat(40), acceptedAt: "2026-12-27T00:00:00.000Z",
      }) : "malformed");
    }
    const before = fixture.dbPaths.map(sha256);
    const result = runRollout(fixture);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(/managed rollout receipt requires transaction owner/i);
    expect(readdirSync(fixture.logDir)).toEqual([]);
    expect(actions(fixture)).not.toMatch(/systemctl:stop|\sbackup\s|\smigrate\s/);
    expect(fixture.dbPaths.map(sha256)).toEqual(before);
  });

  it.each(["symlink", "hardlink"])("refuses an unsafe %s rollout lock without truncating its target", (kind) => {
    const fixture = useMinimalInventory(createFixture());
    mkdirSync(dirname(fixture.lockFile), { recursive: true });
    const target = join(fixture.root, "unrelated-lock-target");
    writeFileSync(target, "keep these bytes", { mode: 0o600 });
    if (kind === "symlink") symlinkSync(target, fixture.lockFile);
    else execFileSync("ln", [target, fixture.lockFile]);
    const result = runRollout(fixture);
    expect(readFileSync(target, "utf8")).toBe("keep these bytes");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toMatch(/unsafe rollout lock/i);
    expect(readdirSync(fixture.logDir)).toEqual([]);
  });

  it("holds the existing rollout inode before inventory publication", async () => {
    const fixture = useMinimalInventory(createFixture());
    mkdirSync(dirname(fixture.lockFile), { recursive: true });
    writeFileSync(fixture.lockFile, "preserve inode", { mode: 0o600 });
    const holder = spawn("bash", ["-c", 'exec 9<>"$1"; flock --exclusive 9 || exit; echo LOCKED; read -r || :', "--", fixture.lockFile],
      { stdio: ["pipe", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", output => String(output).includes("LOCKED") ? resolve() : reject(new Error("unexpected lock acknowledgement")));
        holder.once("error", reject);
      });
      const result = runRollout(fixture);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/already active/i);
      expect(readdirSync(fixture.logDir)).toEqual([]);
      expect(readFileSync(fixture.lockFile, "utf8")).toBe("preserve inode");
    } finally {
      holder.stdin.end();
      await new Promise<void>(resolve => holder.once("close", () => resolve()));
    }
  });

  it("refuses a vulnerable configured Node binary before any rollout database or service operation", () => {
    const fixture = useMinimalInventory(createFixture());
    const fakeNode = join(fixture.root, "node-security-floor");
    const unexpected = join(fixture.root, "runtime-call");
    executable(fakeNode, `#!/usr/bin/bash
set -euo pipefail
if [[ "$1" == -p && "$2" == process.versions.node ]]; then [[ -z "\${VERSION_TEST_SECRET:-}" ]] || exit 99; echo 24.22.0; exit 0; fi
touch "${unexpected}"
exit 99
`);
    rewriteConfig(fixture, lines => lines.map(line => line.startsWith("node_bin=") ? `node_bin=${fakeNode}` : line));
    const before = fixture.dbPaths.map(sha256);
    const result = runRollout(fixture, undefined, undefined, { VERSION_TEST_SECRET: "fixture-value" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("configured Node.js 24.22.0 is unsupported or has known vulnerabilities");
    expect(existsSync(unexpected)).toBe(false);
    expect(actions(fixture)).toContain(`runuser:--user rollout-test -- /usr/bin/env -i PATH=/usr/bin:/bin ${fakeNode} -p process.versions.node`);
    expect(actions(fixture)).not.toMatch(/systemctl:stop|systemctl:start/);
    expect(fixture.dbPaths.map(sha256)).toEqual(before);
    expect(readdirSync(fixture.logDir)).toEqual([]);
  });

  it("does not report arbitrary runtime version output", () => {
    const fixture = useMinimalInventory(createFixture());
    const node = join(fixture.root, "version-response");
    executable(node, '#!/usr/bin/bash\nprintf "private-fixture-output\\n"; printf "private-fixture-stderr\\n" >&2\n');
    rewriteConfig(fixture, lines => lines.map(line => line.startsWith("node_bin=") ? `node_bin=${node}` : line));
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("configured Node version response is invalid");
    expect(result.stdout + result.stderr).not.toContain("private-fixture");
    expect(readdirSync(fixture.logDir)).toEqual([]);
  });

  it("refuses the root runtime identity before invoking configured Node", () => {
    const fixture = useMinimalInventory(createFixture());
    rewriteConfig(fixture, lines => lines.map(line => line.startsWith("runtime_user=") ? "runtime_user=root" : line));
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/non-root runtime user/i);
    expect(actions(fixture)).not.toContain("process.versions.node");
    expect(readdirSync(fixture.logDir)).toEqual([]);
  });

  it("locks the authoritative config before parsing it and does not leak the lock to the Node version probe", () => {
    const fixture = useMinimalInventory(createFixture());
    const alternateLog = join(fixture.root, "competing-logs");
    mkdirSync(alternateLog, { mode: 0o700 });
    mkdirSync(dirname(fixture.lockFile), { recursive: true });
    const fakeNode = join(fixture.root, "node-version-race");
    const observation = join(fixture.root, "version-probe-observation");
    executable(fakeNode, `#!/usr/bin/bash
set -euo pipefail
if [[ "$1" == -p && "$2" == process.versions.node ]]; then
  if [[ -e /proc/$$/fd/9 ]]; then echo inherited > "${observation}"; exit 1; fi
  exec 6<>"${fixture.lockFile}"
  if /usr/bin/flock --exclusive --nonblock 6; then
    # A distinct exact lock holder changes authoritative config after the
    # legacy caller observed its old bytes. No actual host state is used.
    /usr/bin/sed -i 's@^log_dir=.*@log_dir=${alternateLog}@' "${fixture.configFile}"
    echo changed > "${observation}"
  else echo blocked > "${observation}"; fi
fi
exec "${process.execPath}" "$@"
`);
    rewriteConfig(fixture, lines => lines.map(line => line.startsWith("node_bin=") ? `node_bin=${fakeNode}` : line));
    const before = readFileSync(fixture.configFile, "utf8");
    const result = runRollout(fixture);
    expect(readFileSync(observation, "utf8").trim()).toBe("blocked");
    expect(readFileSync(fixture.configFile, "utf8")).toBe(before);
    expect(readdirSync(alternateLog)).toEqual([]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("restores the verified databases and previous release after a pre-start migration failure", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const before = fixture.dbPaths.map(sha256);

    const result = runRollout(fixture, "migrate", undefined, { FAKE_ASSERT_COMPONENT_RUNTIME: "1", NODE_BIN: "/fixture-ambient-runtime" });

    execFileSync("find", [join(fixture.root, "releases"), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/FAILED_RESTORED/);
    expect(fixture.dbPaths.map(sha256)).toEqual(before);
    expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n")).toEqual(units);
    expect(output).not.toContain("services remain stopped");
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const ledger = readFileSync(join(artifacts, "phase-ledger.log"), "utf8");
    for (const phase of [
      "DATABASES_RESTORED",
      "POINTER_ROLLBACK_STARTED",
      "POINTER_ROLLED_BACK",
      "PREVIOUS_RELEASE_STARTING",
      "PREVIOUS_RELEASE_ACCEPTED",
      "FAILED_RESTORED",
    ]) expect(ledger).toContain("phase=" + phase);
    expect(ledger.indexOf("phase=DATABASES_RESTORED")).toBeLessThan(ledger.indexOf("phase=POINTER_ROLLBACK_STARTED"));
    expect(ledger.indexOf("phase=POINTER_ROLLED_BACK")).toBeLessThan(ledger.indexOf("phase=PREVIOUS_RELEASE_STARTING"));
    expect(ledger.indexOf("phase=PREVIOUS_RELEASE_ACCEPTED")).toBeLessThan(ledger.indexOf("phase=FAILED_RESTORED"));
  });

  it("recontains the cohort when previous-release recovery start fails", () => {
    const fixture = useMinimalInventory(createFixture());
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, "migrate", undefined, { FAKE_FAIL_RECOVERY_START: "1" });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/RESTORE_INCOMPLETE/);
    expect(output).not.toMatch(/FAILED_RESTORED/);
    expect(actions(fixture).match(/systemctl:stop/g)?.length).toBeGreaterThanOrEqual(2);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    expect(existsSync(join(artifacts, "rollback-containment-evidence.json"))).toBe(true);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  });

  it("fails closed when recovery restart-counter reads are empty", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, "migrate", undefined, { FAKE_RECOVERY_RESTART_COUNTER_EMPTY: "1" });
    const output = [result.stdout, result.stderr].join("\n");
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/RESTORE_INCOMPLETE/);
    expect(output).not.toMatch(/FAILED_RESTORED/);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  }, 15_000);

  it("does not claim stopped services when recovery containment cannot be re-proven", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, "migrate", "active", { FAKE_FAIL_RECOVERY_START: "1" });
    const output = [result.stdout, result.stderr].join("\n");
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/RESTORE_INCOMPLETE|containment could not be re-proven/i);
    expect(output).not.toContain("services remain stopped");
  }, 15_000);

  it("recontains the running previous release when terminal recovery evidence cannot be recorded", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, "migrate", undefined, { FAKE_FAIL_TERMINAL_RECOVERY_LEDGER: "1" });
    const output = [result.stdout, result.stderr].join("\n");
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/RESTORE_INCOMPLETE/);
    expect(output).not.toMatch(/FAILED_RESTORED/);
    expect(output).not.toContain("previous release services running and recovery health verified");
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  }, 15_000);

  it("fails closed when the previous release reports a startup journal error", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, "migrate", undefined, { FAKE_RECOVERY_JOURNAL_ERROR: "1" });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/RESTORE_INCOMPLETE/);
    expect(output).not.toMatch(/FAILED_RESTORED/);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  }, 15_000);

  it("rechecks the previous release after smoke and recontains a service that exits", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, "migrate", undefined, { FAKE_RECOVERY_EXIT_DURING_SMOKE: "1" });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/RESTORE_INCOMPLETE/);
    expect(output).not.toMatch(/FAILED_RESTORED/);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
    expect(actions(fixture).match(/systemctl:stop/g)?.length).toBeGreaterThanOrEqual(2);
  }, 15_000);

  it("fails closed when recovery evidence hashing fails", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, "migrate", undefined, { FAKE_FAIL_RECOVERY_EVIDENCE_HASH: "1" });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/RESTORE_INCOMPLETE/);
    expect(output).not.toMatch(/FAILED_RESTORED/);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  }, 15_000);

  it("preserves the activated release and migrated state after a post-start failure", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const before = fixture.dbPaths.map(sha256);

    const result = runRollout(fixture, "start");

    execFileSync("find", [join(fixture.root, "releases"), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/STOPPED_PRESERVED/);
    expect(fixture.dbPaths.map(sha256)).not.toEqual(before);
    expect(readlinkSync(currentPointer)).toBe(fixture.expectedCommit);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  }, 15_000);

  it("durably records the start boundary before a start command fails", () => {
    const fixture = createFixture();
    const result = runRollout(fixture, "start");
    const output = `${result.stdout}\n${result.stderr}`;
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const ledger = readFileSync(join(artifacts, "phase-ledger.log"), "utf8");

    expect(result.status).not.toBe(0);
    expect(output).toMatch(/STOPPED_PRESERVED/);
    expect(ledger).toMatch(/phase=SERVICES_STARTING/);
    expect(ledger).not.toMatch(/phase=ACCEPTED/);
  }, 30_000);

  it("resets historical service failure counters before capturing smoke baselines", () => {
    const fixture = createFixture();
    const result = runRollout(fixture, undefined, undefined, { FAKE_RESTART_COUNTER_HISTORY: "7" });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const log = actions(fixture);
    const resetIndex = log.indexOf("systemctl:reset-failed");
    const baselineIndex = log.indexOf(`systemctl:show ${units[0]} --property=NRestarts --value`);
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(resetIndex).toBeLessThan(baselineIndex);
  }, 30_000);

  it("runs the full fixed-unit rollout sequence and writes durable evidence", () => {
    const fixture = createFixture();
    const result = runRollout(fixture);

    expect(result.status, result.stderr).toBe(0);
    const log = actions(fixture);
    const stopIndex = log.indexOf("systemctl:stop");
    expect(log.slice(0, stopIndex)).toMatch(/\sinspect\s/);
    expect(stopIndex).toBeLessThan(log.indexOf(" backup "));
    expect(log).toMatch(/\sbackup\s/);
    expect(log.indexOf(" backup ")).toBeLessThan(log.indexOf(" migrate "));
    expect(log.indexOf(" migrate ")).toBeLessThan(log.indexOf(" validate "));
    expect(log.indexOf(" validate ")).toBeLessThan(log.indexOf("systemctl:start"));
    expect(log.indexOf("systemctl:start")).toBeLessThan(log.indexOf("journalctl:"));
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n")).toEqual(units);
    expect(existsSync(fixture.backupDir)).toBe(true);
    expect(existsSync(fixture.logDir)).toBe(true);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    expect(existsSync(join(artifacts, "backup-manifest.tsv"))).toBe(true);
    expect(existsSync(join(artifacts, "migration-evidence.json"))).toBe(true);
    expect(readFileSync(join(artifacts, "rollout.log"), "utf8")).toContain("rollout completed");
    const acquire = log.indexOf("scripts/idle-maintenance.ts acquire");
    const stop = log.indexOf("systemctl:stop");
    const release = log.indexOf("scripts/idle-maintenance.ts release");
    expect(acquire).toBeGreaterThan(-1);
    expect(log).toMatch(/idle-maintenance\.ts acquire --owner-pid [1-9][0-9]+ --db/);
    expect(stop).toBeGreaterThan(acquire);
    expect(release).toBeGreaterThan(stop);
    expect(log.slice(release)).toContain("release");

  }, 15_000);

  it("accepts a cohort that is already stopped and still proves containment before migration", () => {
    const fixture = createFixture({ initiallyStopped: true });
    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const log = actions(fixture);
    expect(log.indexOf(" inspect ")).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(" backup ")).toBeGreaterThan(log.indexOf("systemctl:stop"));
    expect(log.indexOf(" migrate ")).toBeGreaterThan(log.indexOf(" backup "));
    expect(log).toContain("systemctl:start");
  }, 15_000);

  it("removes stale empty WAL sidecars only after the cohort is contained", () => {
    const fixture = createFixture({ initiallyStopped: true });
    writeFileSync(`${fixture.dbPaths[0]}-wal`, "");
    writeFileSync(`${fixture.dbPaths[0]}-shm`, "stale shared-memory index");

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("clear-stale-sidecars");
    const log = actions(fixture);
    expect(log.indexOf("systemctl:stop")).toBeLessThan(log.indexOf(" backup "));
  }, 15_000);

  it("rejects a symlinked WAL sidecar before checkpointing", () => {
    const fixture = useMinimalInventory(createFixture({ initiallyStopped: true }));
    const victim = join(fixture.root, "wal-victim");
    writeFileSync(victim, "do-not-touch");
    symlinkSync(victim, `${fixture.dbPaths[0]}-wal`);

    const result = runRollout(fixture);

    expect(result.status).not.toBe(0);
    expect(actions(fixture)).not.toMatch(/systemctl:stop|\scheckpoint\s|\sbackup\s|\smigrate\s/);
    expect(readFileSync(victim, "utf8")).toBe("do-not-touch");
  });

  it("drains non-empty WAL sidecars offline before backing up", () => {
    const fixture = useMinimalInventory(createFixture({ initiallyStopped: true }));
    const reader = new Database(fixture.dbPaths[0]);
    reader.pragma("journal_mode = WAL");
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM pending_messages").get();
    const db = new Database(fixture.dbPaths[0]);
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
    db.exec("INSERT INTO settings(key, value) VALUES ('wal-checkpoint-test', 'must survive checkpoint');");
    db.close();
    expect(statSync(`${fixture.dbPaths[0]}-wal`).size).toBeGreaterThan(0);
    reader.close();

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const checkpointEvidence = JSON.parse(readFileSync(join(artifacts, "checkpoint-evidence.json"), "utf8"));
    expect(checkpointEvidence.databases[0]).toEqual(expect.objectContaining({ walBytesBefore: expect.any(Number), walBytesAfter: 0 }));
    const checkpointed = new Database(fixture.dbPaths[0], { readonly: true });
    expect(checkpointed.prepare("SELECT value FROM settings WHERE key = 'wal-checkpoint-test'").pluck().get()).toBe("must survive checkpoint");
    checkpointed.close();
    const log = actions(fixture);
    expect(log.indexOf("systemctl:stop")).toBeLessThan(log.indexOf(" checkpoint "));
    expect(log.indexOf(" checkpoint ")).toBeLessThan(log.indexOf(" backup "));
  });

  it("rejects a busy WAL checkpoint and refuses rollout while its caller holds the database", () => {
    const fixture = useMinimalInventory(createFixture({ initiallyStopped: true }));
    const reader = new Database(fixture.dbPaths[0]);
    reader.pragma("journal_mode = WAL");
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM pending_messages").get();
    const writer = new Database(fixture.dbPaths[0]);
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    writer.exec("INSERT INTO settings(key, value) VALUES ('wal-checkpoint-busy-test', 'must remain intact');");
    writer.close();

    const checkpoint = spawnSync(process.execPath, [join(fixture.root, "rollout-db-bundled.mjs"), "checkpoint", "--evidence", "-", "--db", fixture.dbPaths[0]], { encoding: "utf8" });
    expect(checkpoint.status).not.toBe(0);
    expect(`${checkpoint.stdout}\n${checkpoint.stderr}`).toMatch(/checkpoint.*busy/i);
    const result = runRollout(fixture);
    reader.close();

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain("SQLite writers could not be contained");
    expect(actions(fixture)).not.toMatch(/\scheckpoint\s|\sbackup\s|\smigrate\s/);
  }, 15_000);

  it("attaches per-database resolving-units evidence, collapsing shared interactive units onto one database", () => {
    // Issue #135 Phase 4C.3: rollout-db.ts inspect gains a resolving-units
    // evidence field, sourced from the same unit->canonical-path resolution
    // rollout-agent-bridge.sh already proves (unit_databases), not
    // re-derived. dbPaths[3] is shared by interactive and outward-capacity
    // in this fixture (see createFixture's env-file wiring).
    const fixture = createFixture();
    const result = runRollout(fixture);
    expect(result.status, result.stderr).toBe(0);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const evidence = JSON.parse(readFileSync(join(artifacts, "preflight-evidence.json"), "utf8"));
    const byPath: Record<string, string[]> = Object.fromEntries(
      evidence.databases.map((entry: { path: string; resolvingUnits: string[] }) => [entry.path, [...entry.resolvingUnits].sort()]),
    );
    expect(byPath[fixture.dbPaths[0]]).toEqual(["agent-bridge-slack-interactive.service"]);
    expect(byPath[fixture.dbPaths[1]]).toEqual(["agent-bridge-discord-interactive.service"]);
    expect(byPath[fixture.dbPaths[2]]).toEqual(["agent-bridge-health.service"]);
    expect(byPath[fixture.dbPaths[3]]).toEqual([
      "agent-bridge-interactive.service",
      "agent-bridge-outward-capacity.service",
    ]);
  }, 15_000);

  it.each([
    ["missing database", { missingDb: true }, /missing database/i],
    ["unknown schema", { unknownSchema: true }, /unknown schema/i],
    ["nonzero legacy queue", { pending: 1 }, /legacy queue/i],
  ] as const)("fails preflight for %s before stopping services", (_name, options, errorPattern) => {
    const fixture = createFixture(options);
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(errorPattern);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("fails closed before stopping when the installed helper hash is not pinned", () => {
    const fixture = useMinimalInventory(createFixture());
    rewriteConfig(fixture, (lines) => [...lines, `rollout_helper_sha256=${"0".repeat(64)}`]);

    const result = runRollout(fixture);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toMatch(/rollout helper sha-256 mismatch/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("fails preflight when main is dirty or the expected commit differs", () => {
    const dirty = createFixture();
    writeFileSync(join(dirty.project, "untracked"), "dirty");
    const dirtyResult = runRollout(dirty);
    expect(dirtyResult.status).not.toBe(0);
    expect(`${dirtyResult.stdout}\n${dirtyResult.stderr}`).toMatch(/clean working tree/i);
    expect(actions(dirty)).not.toContain("systemctl:stop");

    const mismatch = createFixture();
    mismatch.expectedCommit = "0".repeat(40);
    const mismatchResult = runRollout(mismatch);
    expect(mismatchResult.status).not.toBe(0);
    expect(`${mismatchResult.stdout}\n${mismatchResult.stderr}`).toMatch(/expected commit/i);
    expect(actions(mismatch)).not.toContain("systemctl:stop");
  });

  it("fails closed when any service remains active after stop", () => {
    const fixture = createFixture();
    const result = runRollout(fixture, "stop");
    expect(result.status).not.toBe(0);
    expect(actions(fixture)).toContain("systemctl:stop");
    expect(actions(fixture)).not.toMatch(/\sbackup\s/);
    expect(actions(fixture)).not.toContain("systemctl:start");
  });

  it("accepts failed/dead exit 143 when stop is nonzero but every cgroup is empty", () => {
    const fixture = useMinimalInventory(createFixture());
    mkdirSync(dirname(fixture.lockFile), { recursive: true });
    writeFileSync(fixture.lockFile, "preserve inode", { mode: 0o600 });
    const beforeLock = statSync(fixture.lockFile);
    const result = runRollout(fixture, undefined, "failed-empty-stop-error");

    expect(readFileSync(fixture.lockFile, "utf8")).toBe("preserve inode");
    expect(statSync(fixture.lockFile).ino).toBe(beforeLock.ino);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const evidence = JSON.parse(readFileSync(join(artifacts, "containment-evidence.json"), "utf8"));
    expect(evidence.units).toEqual([
      expect.objectContaining({
        unit: units[0],
        ActiveState: "failed",
        SubState: "dead",
        Result: "exit-code",
        ExecMainCode: "exited",
        ExecMainStatus: "143",
        MainPID: 0,
        ControlPID: 0,
        ControlGroup: `/agent-bridge-test/${units[0]}`,
        remainingCgroupPids: [],
      }),
    ]);
    expect(actions(fixture)).toContain(`systemctl:reset-failed ${units[0]}`);
    expect(actions(fixture).indexOf("systemctl:reset-failed")).toBeLessThan(actions(fixture).indexOf("systemctl:start"));
  });

  it("fails closed on a live cgroup member before backup or migration", () => {
    const fixture = useMinimalInventory(createFixture());
    const result = runRollout(fixture, undefined, "failed-empty-live-cgroup");

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/CONTAINMENT INCOMPLETE/);
    expect(actions(fixture)).not.toMatch(/\sbackup\s|\smigrate\s/);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const evidence = JSON.parse(readFileSync(join(artifacts, "containment-evidence.json"), "utf8"));
    expect(evidence.units[0].remainingCgroupPids).toEqual([9876]);
  });

  it("accepts systemd's affirmative empty ControlGroup report with zero PIDs", () => {
    const fixture = useMinimalInventory(createFixture());
    const result = runRollout(fixture, undefined, "empty-controlgroup");

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const evidence = JSON.parse(readFileSync(join(artifacts, "containment-evidence.json"), "utf8"));
    expect(evidence.units[0]).toEqual(expect.objectContaining({
      ControlGroup: "",
      MainPID: 0,
      ControlPID: 0,
      remainingCgroupPids: [],
    }));
  });

  it.each([
    "missing-cgroup-dir",
    "unreadable-cgroup-dir",
    "unreadable-cgroup-procs",
  ])("fails closed before backup or migration when the cgroup cannot be inspected: %s", (mode) => {
    const fixture = useMinimalInventory(createFixture());
    const before = fixture.dbPaths.map(sha256);
    try {
      const result = runRollout(fixture, undefined, mode);

      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toMatch(/CONTAINMENT INCOMPLETE/);
      expect(actions(fixture)).not.toMatch(/\sbackup\s|\smigrate\s/);
      expect(fixture.dbPaths.map(sha256)).toEqual(before);
    } finally {
      for (const unit of units) {
        const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", unit);
        try {
          chmodSync(cgroup, 0o755);
          chmodSync(join(cgroup, "cgroup.procs"), 0o644);
        } catch {}
      }
    }
  });

  it.runIf(process.env.AGENT_BRIDGE_REAL_SYSTEMD_TEST === "1")(
    "accepts a real failed/dead user service that exits 143 with an empty cgroup",
    async () => {
      const fixture = useMinimalInventory(createFixture());
      const unit = units[0];
      // Safety (Phase 4C.5, issue #135): real systemd must never manage
      // anything literally named after a production Agent Bridge service,
      // even transiently. The script only ever sees the production name
      // (required by its compiled ALLOWED_UNITS allowlist); the fake
      // systemctl shim remaps it to a per-fixture-unique real unit name
      // one layer below, before ever touching the real systemd --user
      // session — see test/rolloutUat.test.ts's uniqueUnitName() for the
      // full rationale.
      const realUnit = uniqueUnitName(fixture, unit);
      const runtimeDir = `/run/user/${process.getuid()}`;
      const userEnv = {
        ...process.env,
        XDG_RUNTIME_DIR: runtimeDir,
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDir}/bus`,
      };
      rmSync(fixture.cgroupRoot, { recursive: true, force: true });
      symlinkSync("/sys/fs/cgroup", fixture.cgroupRoot, "dir");
      executable(join(fixture.root, "bin", "systemctl"), `#!/usr/bin/env bash
set -euo pipefail
echo "systemctl:$*" >> "${fixture.actionLog}"
export XDG_RUNTIME_DIR="${runtimeDir}"
export DBUS_SESSION_BUS_ADDRESS="unix:path=${runtimeDir}/bus"
if [ "\${1:-}" = show ] && [[ " $* " == *" --property=EnvironmentFiles "* ]]; then
  printf '%s\n%s\n' "${fixture.envDir}/agent-bridge-shared (ignore_errors=yes)" "${fixture.envDir}/\${2%.service} (ignore_errors=no)"
elif [ "\${1:-}" = show ] && [[ " $* " == *" --property=Environment "* ]]; then
  echo NODE_ENV=production
else
  args=()
  for arg in "$@"; do
    if [ "\$arg" = "${unit}" ]; then args+=("${realUnit}"); else args+=("\$arg"); fi
  done
  exec /usr/bin/systemctl --user "\${args[@]}"
fi
`);

      // systemctl --user is one real, shared, per-user daemon — this test
      // and the Phase 4C.5 UAT suite (test/rolloutUat.test.ts) both drive
      // it for real, so they must never run concurrently against it.
      const releaseSystemdLock = await acquireRealSystemdLock();
      try {
        const loadState = execFileSync("systemctl", ["--user", "show", realUnit, "-p", "LoadState", "--value"], { env: userEnv, encoding: "utf8" }).trim();
        if (loadState && loadState !== "not-found") {
          throw new Error(`refusing to start real-systemd UAT unit: ${realUnit} is already loaded (LoadState=${loadState})`);
        }
        execFileSync("systemd-run", [
          "--user",
          `--unit=${realUnit}`,
          "--service-type=simple",
          "--property=Restart=no",
          "/bin/sh",
          "-c",
          "trap 'exit 143' TERM; while :; do sleep 1; done",
        ], { env: userEnv, stdio: "ignore" });
        const deadline = Date.now() + 5_000;
        while (execFileSync("systemctl", ["--user", "show", realUnit, "-p", "ActiveState", "--value"], { env: userEnv, encoding: "utf8" }).trim() !== "active") {
          if (Date.now() >= deadline) throw new Error("real systemd fixture did not become active");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        const result = runRollout(fixture, "backup");
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain("all selected services verified stopped");
        expect(`${result.stdout}\n${result.stderr}`).not.toContain("CONTAINMENT INCOMPLETE");
        const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
        const evidence = JSON.parse(readFileSync(join(artifacts, "containment-evidence.json"), "utf8"));
        expect(evidence.units[0]).toEqual(expect.objectContaining({
          unit,
          ActiveState: "failed",
          SubState: "failed",
          ExecMainStatus: "143",
          MainPID: 0,
          ControlPID: 0,
          remainingCgroupPids: [],
        }));
      } finally {
        spawnSync("systemctl", ["--user", "stop", realUnit], { env: userEnv, stdio: "ignore" });
        spawnSync("systemctl", ["--user", "reset-failed", realUnit], { env: userEnv, stdio: "ignore" });
        releaseSystemdLock();
      }
    },
    // Generous budget: acquireRealSystemdLock() may have to wait behind
    // every real-systemd test in test/rolloutUat.test.ts (up to its own
    // 60s acquire timeout) when both files run under vitest's default
    // cross-file parallelism, on top of this test's own ~1-2s of work.
    90_000,
  );

  it.each(["backup", "migrate", "validate"])("restores every database after a pre-start %s failure", (phase) => {
    const fixture = useMinimalInventory(createFixture());
    const before = fixture.dbPaths.map(sha256);
    const result = runRollout(fixture, phase);
    expect(result.status).not.toBe(0);
    expect(fixture.dbPaths.map(sha256)).toEqual(before);
    expect(actions(fixture)).not.toContain("systemctl:start");
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  });

  it("refuses a mismatched restore helper before containment even with a matching installed pin", () => {
    const fixture = useMinimalInventory(createFixture());
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const installed = join(fixture.root, "bin", "rollout-restore");
    executable(installed, "#!/bin/bash\nexit 1\n");
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("rollout_restore_sha256=")
      ? `rollout_restore_sha256=${sha256(installed)}` : line));
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("installed rollout-restore helper differs from target release");
    expect(actions(fixture)).not.toContain("systemctl:stop");
    expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
  });

  it.each(["corrupt later backup", "missing later role", "changed later parent", "valid set"])("preflights the whole restore set before any database restore: %s", (damage) => {
    const fixture = createFixture();
    const selected = [units[0], units[1]];
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      ...selected.map((unit) => `unit=${unit}`),
      ...fixture.dbPaths.slice(0, 2).map((db) => `database=${db}`),
    ]);
    writeFileSync(fixture.stateFile, `${selected.join("\n")}\n`);
    const before = sha256(fixture.dbPaths[0]);
    const runner = join(fixture.root, "bin", "runuser");
    const original = readFileSync(runner, "utf8");
    const anchor = '  if [ -n "${FAKE_CORRUPT_DB:-}" ]; then';
    expect(original).toContain(anchor);
    const mutation = damage === "corrupt later backup"
      ? `backup="$(find "${fixture.backupDir}" -name '02-${basename(fixture.dbPaths[1])}' -type f -print -quit)"; [ -n "$backup" ]; printf corrupt > "$backup"`
      : damage === "missing later role"
        ? `manifest="$(cat "${fixture.logDir}/latest")/backup-manifest.tsv"; sed -i '$d' "$manifest"`
        : damage === "changed later parent"
          ? `manifest="$(cat "${fixture.logDir}/latest")/backup-manifest.tsv"; sed -i '$s/[^\t]*$/777/' "$manifest"`
          : ":";
    executable(runner, original.replace(anchor, `  ${mutation}\n${anchor}`));

    const result = runRollout(fixture, "migrate", undefined, damage === "valid set" ? { FAKE_RESTORE_FAIL: "1" } : {});
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain("RESTORE_INCOMPLETE");
    if (damage === "valid set") {
      expect(actions(fixture).match(/rollout-restore:--source /g)).toHaveLength(2);
    } else {
      const expected = damage === "corrupt later backup" ? "backup size or SHA-256 mismatch"
        : damage === "missing later role" ? "incomplete backup manifest" : "parent directory metadata mismatch";
      expect(output).toContain(expected);
      expect(actions(fixture)).not.toContain("rollout-restore:--source");
    }
    expect(sha256(fixture.dbPaths[0])).not.toBe(before);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  });

  it("restores byte content and original ownership, mode, and size", () => {
    const fixture = useMinimalInventory(createFixture());
    chmodSync(fixture.dbPaths[0], 0o640);
    const before = metadata(fixture.dbPaths[0]);

    const result = runRollout(fixture, "migrate");

    expect(result.status).not.toBe(0);
    expect(metadata(fixture.dbPaths[0])).toEqual(before);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    expect(readFileSync(join(artifacts, "backup-manifest.tsv"), "utf8")).toContain("uid\tgid\tmode\tsize");
    expect(readFileSync(join(artifacts, "backup-manifest.tsv"), "utf8")).toContain("parent_device\tparent_inode\tparent_uid\tparent_gid\tparent_mode");
  });

  it("does not follow a planted predictable restore symlink", () => {
    const fixture = useMinimalInventory(createFixture());
    const victim = join(fixture.root, "root-owned-victim");
    writeFileSync(victim, "do-not-touch", { mode: 0o600 });
    symlinkSync(victim, `${fixture.dbPaths[0]}.rollout-restore`);
    const victimBefore = metadata(victim);
    const databaseBefore = metadata(fixture.dbPaths[0]);

    const result = runRollout(fixture, "migrate");

    expect(result.status).not.toBe(0);
    expect(metadata(victim)).toEqual(victimBefore);
    expect(metadata(fixture.dbPaths[0])).toEqual(databaseBefore);
    expect(lstatSync(`${fixture.dbPaths[0]}.rollout-restore`).isSymbolicLink()).toBe(true);
  });

  it("rejects active substitution of the generated restore file without modifying the victim", () => {
    const fixture = createFixture();
    const source = fixture.dbPaths[0];
    const backup = join(fixture.root, "restore-source.sqlite");
    const victim = join(fixture.root, "root-owned-victim");
    writeFileSync(backup, readFileSync(source), { mode: 0o640 });
    writeFileSync(source, "mutated-database", { mode: 0o640 });
    writeFileSync(victim, "do-not-touch", { mode: 0o600 });
    const victimBefore = metadata(victim);

    const result = runRestore(source, backup, {
      AGENT_BRIDGE_RESTORE_TEST_SWAP_TARGET: victim,
      AGENT_BRIDGE_RESTORE_TEST_SWAP_STAGE: "after-create",
    });

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/active substitution detected/i);
    expect(metadata(victim)).toEqual(victimBefore);
    expect(readFileSync(source, "utf8")).toBe("mutated-database");
  });

  it("rejects a source parent replaced by a symlink before descriptor open", () => {
    const fixture = createFixture();
    const source = fixture.dbPaths[0];
    const sourceParent = dirname(source);
    const expectedParent = statSync(sourceParent);
    const backup = join(fixture.root, "parent-symlink-backup.sqlite");
    writeFileSync(backup, readFileSync(source), { mode: 0o640 });
    const originalParent = `${sourceParent}-original`;
    const attackerParent = join(fixture.root, "attacker-parent");
    renameSync(sourceParent, originalParent);
    mkdirSync(attackerParent);
    const victim = join(attackerParent, basename(source));
    writeFileSync(victim, "do-not-touch", { mode: 0o640 });
    const victimBefore = metadata(victim);
    symlinkSync(attackerParent, sourceParent, "dir");

    const result = runRestore(source, backup, {}, expectedParent);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/source parent must not be a symlink/i);
    expect(metadata(victim)).toEqual(victimBefore);
  });

  it("rejects a source parent replaced by a different directory inode", () => {
    const fixture = createFixture();
    const source = fixture.dbPaths[0];
    const sourceParent = dirname(source);
    const expectedParent = statSync(sourceParent);
    const backup = join(fixture.root, "parent-inode-backup.sqlite");
    writeFileSync(backup, readFileSync(source), { mode: 0o640 });
    renameSync(sourceParent, `${sourceParent}-original`);
    mkdirSync(sourceParent);
    writeFileSync(source, "do-not-touch", { mode: 0o640 });
    const victimBefore = metadata(source);

    const result = runRestore(source, backup, {}, expectedParent);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/parent directory identity mismatch/i);
    expect(metadata(source)).toEqual(victimBefore);
  });

  it("blocks runtime-user restore-entry replacement after inode verification", () => {
    const fixture = createFixture();
    const source = fixture.dbPaths[0];
    const backup = join(fixture.root, "blocked-substitution-backup.sqlite");
    const victim = join(fixture.root, "blocked-substitution-victim");
    writeFileSync(backup, readFileSync(source), { mode: 0o640 });
    writeFileSync(source, "mutated-database", { mode: 0o640 });
    writeFileSync(victim, "do-not-touch", { mode: 0o600 });
    const victimBefore = metadata(victim);

    const result = runRestore(source, backup, {
      AGENT_BRIDGE_RESTORE_TEST_SWAP_TARGET: victim,
      AGENT_BRIDGE_RESTORE_TEST_SWAP_STAGE: "after-inode-check",
      AGENT_BRIDGE_RESTORE_TEST_ATTACKER_UID: String(process.getuid()),
      AGENT_BRIDGE_RESTORE_TEST_ATTACKER_GID: String(process.getgid()),
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(readFileSync(source)).toEqual(readFileSync(backup));
    expect(metadata(victim)).toEqual(victimBefore);
  });

  it("restores the exact parent mode after failure inside the write-disabled section", () => {
    const fixture = createFixture();
    const source = fixture.dbPaths[0];
    const sourceParent = dirname(source);
    chmodSync(sourceParent, 0o775);
    const expectedMode = statSync(sourceParent).mode & 0o7777;
    const backup = join(fixture.root, "critical-failure-backup.sqlite");
    writeFileSync(backup, readFileSync(source), { mode: 0o640 });

    const result = runRestore(source, backup, { AGENT_BRIDGE_RESTORE_TEST_FAIL_STAGE: "after-write-disable" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/injected failure/i);
    expect(statSync(sourceParent).mode & 0o7777).toBe(expectedMode);
  });

  it("fails when the final destination is not the restored descriptor inode", () => {
    const fixture = createFixture();
    const source = fixture.dbPaths[0];
    const backup = join(fixture.root, "final-inode-backup.sqlite");
    const victim = join(fixture.root, "final-inode-victim");
    writeFileSync(backup, readFileSync(source), { mode: 0o640 });
    writeFileSync(source, "mutated-database", { mode: 0o640 });
    writeFileSync(victim, "do-not-touch", { mode: 0o600 });
    const victimBefore = metadata(victim);

    const result = runRestore(source, backup, {
      AGENT_BRIDGE_RESTORE_TEST_FINAL_TARGET: victim,
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/final destination inode mismatch/i);
    expect(metadata(victim)).toEqual(victimBefore);
  });

  it("supports a fixed selected-unit subset and de-duplicates shared databases", () => {
    const fixture = createFixture();
    const selected = ["agent-bridge-interactive.service", "agent-bridge-outward-capacity.service"];
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      ...selected.map((unit) => `unit=${unit}`),
      `database=${fixture.dbPaths[3]}`,
    ]);
    writeFileSync(fixture.stateFile, `${selected.join("\n")}\n`);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n")).toEqual(selected);
  });

  it.each([
    "agent-bridge-codex.service",
    "agent-bridge-claude.service",
    "agent-bridge-antigravity.service",
  ])("rejects retired provider-locked Telegram unit %s identically under test root", (retiredUnit) => {
    const fixture = useMinimalInventory(createFixture());
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=")),
      `unit=${retiredUnit}`,
    ]);
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/not in the compiled allowlist/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it.each([
    ["missing allowlist database", (fixture: Fixture) => rewriteConfig(fixture, (lines) => lines.filter((line) => line !== `database=${fixture.dbPaths[3]}`))],
    ["extra allowlist database", (fixture: Fixture) => {
      const extra = join(fixture.root, "databases", "extra.sqlite");
      createLegacyDb(extra);
      rewriteConfig(fixture, (lines) => [...lines, `database=${extra}`]);
    }],
    ["duplicate allowlist database", (fixture: Fixture) => rewriteConfig(fixture, (lines) => [...lines, `database=${fixture.dbPaths[0]}`])],
    ["mismatched unit database", (fixture: Fixture) => writeFileSync(join(fixture.envDir, "agent-bridge-interactive"), `DB_PATH=${fixture.dbPaths[2]}\n`, { mode: 0o600 })],
    ["defaulted unit database", (fixture: Fixture) => {
      writeFileSync(join(fixture.envDir, "agent-bridge-shared"), "", { mode: 0o600 });
      writeFileSync(join(fixture.envDir, "agent-bridge-slack-interactive"), "", { mode: 0o600 });
    }],
  ] as const)("aborts before stop for %s", (_name, mutate) => {
    const fixture = createFixture();
    mutate(fixture);
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/database|inventory|duplicate|default/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("runs every Git inspection through the runtime user", () => {
    const fixture = useMinimalInventory(createFixture());
    const result = runRollout(fixture);
    expect(result.status, result.stderr).toBe(0);
    const gitChecks = actions(fixture).split("\n").filter((line) => line.includes(" /usr/bin/git "));
    expect(gitChecks.length).toBeGreaterThanOrEqual(6);
    expect(gitChecks.every((line) => line.startsWith("runuser:"))).toBe(true);
  });

  it("rejects symlinked or writable evidence roots before stopping services", () => {
    const fixture = createFixture();
    rmSync(fixture.logDir, { recursive: true });
    const target = join(fixture.root, "attacker-log-target");
    mkdirSync(target, { mode: 0o777 });
    symlinkSync(target, fixture.logDir);
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it.each(["start", "smoke"])("stops services and preserves migrated evidence after a post-start %s failure", (phase) => {
    const fixture = useMinimalInventory(createFixture());
    const before = fixture.dbPaths.map(sha256);
    const result = runRollout(fixture, phase);
    expect(result.status).not.toBe(0);
    expect(fixture.dbPaths.map(sha256)).not.toEqual(before);
    expect(actions(fixture).match(/systemctl:stop/g)?.length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  });

  it("accepts journalctl's benign no-entries marker during the smoke check", () => {
    const fixture = useMinimalInventory(createFixture());
    const result = runRollout(fixture, undefined, undefined, { FAKE_NO_JOURNAL_ENTRIES: "1" });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(readFileSync(join(fixture.logDir, "latest"), "utf8")).toContain("/logs/");
  });

  it("contains all services when one crashes during the smoke window", () => {
    const fixture = useMinimalInventory(createFixture());
    const before = fixture.dbPaths.map(sha256);
    const result = runRollout(fixture, "delayed");
    expect(result.status).not.toBe(0);
    expect(fixture.dbPaths.map(sha256)).not.toEqual(before);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
    expect(actions(fixture).match(/systemctl:stop/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it.each(["live-cgroup", "active"])("skips pre-start rollback when containment is incomplete: %s", (mode) => {
    const fixture = useMinimalInventory(createFixture());
    const before = fixture.dbPaths.map(sha256);
    const result = runRollout(fixture, "migrate", mode);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).not.toBe(0);
    expect(output).toMatch(/CONTAINMENT INCOMPLETE/);
    expect(output).toMatch(/rollback skipped/i);
    expect(fixture.dbPaths.map(sha256)).not.toEqual(before);
    expect(output).not.toContain("services remain stopped");
  });

  it("preserves migrated evidence when post-start containment cannot be proven", () => {
    const fixture = useMinimalInventory(createFixture());
    const before = fixture.dbPaths.map(sha256);
    const result = runRollout(fixture, "smoke", "live-cgroup");
    const output = `${result.stdout}\n${result.stderr}`;
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();

    expect(result.status).not.toBe(0);
    expect(output).toMatch(/CONTAINMENT INCOMPLETE/);
    expect(output).not.toContain("services remain stopped");
    expect(fixture.dbPaths.map(sha256)).not.toEqual(before);
    expect(existsSync(join(artifacts, "migration-evidence.json"))).toBe(true);
  });

  it("rejects a concurrent rollout through the exclusive OS lock", async () => {
    const fixture = useMinimalInventory(createFixture());
    const first: ChildProcess = spawn("bash", [helperPath, "--expected-commit", fixture.expectedCommit], {
      env: {
        ...process.env,
        AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
        FAKE_SYSTEMCTL_STOP_DELAY: "0.5",
        FAKE_FAIL_PHASE: "stop",
      },
      stdio: "ignore",
    });
    await waitForAction(fixture, /systemctl:stop/);
    const second = runRollout(fixture);
    expect(second.status).not.toBe(0);
    await new Promise<void>((resolve) => first.once("close", () => resolve()));
  });

  it("runs fail-closed recovery when its caller hangs up after service stop begins", async () => {
    const fixture = useMinimalInventory(createFixture());
    const rollout: ChildProcess = spawn("bash", [helperPath, "--expected-commit", fixture.expectedCommit], {
      env: {
        ...process.env,
        AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
        FAKE_SYSTEMCTL_STOP_DELAY: "2",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    rollout.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    rollout.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

    await waitForAction(fixture, /systemctl:stop/);
    rollout.kill("SIGHUP");
    const status = await new Promise<number | null>((resolve) => rollout.once("close", (code, signal) => resolve(code ?? (signal ? 143 : null))));
    const output = `${stdout}\n${stderr}`;

    expect(status).not.toBe(0);
    expect(output).toMatch(/STATE: PRE_BACKUP_RECOVERY_INCOMPLETE/);
    expect(output).toMatch(/services remain stopped/);
    expect(existsSync(join(fixture.logDir, ".rollout-in-progress")), "interrupted rollout must retain its sentinel for review").toBe(true);
    expect(readFileSync(fixture.stateFile, "utf8")).toBe("");
  }, 10_000);

  it("keeps the legacy restart helper unchanged", () => {
    const restart = readFileSync(fileURLToPath(new URL("../scripts/restart-agent-bridge.sh", import.meta.url)), "utf8");
    expect(restart).toContain('systemctl restart "${units[@]}"');
    expect(restart).not.toContain("rollout-db");
  });
});
