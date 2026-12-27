import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readlinkSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { CURRENT_SCHEMA_VERSION } from "../src/db/schema.js";
import {
  actions,
  cleanupRoots,
  createFixture,
  executable,
  helperPath,
  prepareImmutableRelease,
  rewriteConfig,
  runRollout,
  sha256,
  units,
  useMinimalInventory,
  writeAuthorization,
  runAuthorizedRollout,
} from "./support/rolloutFixture";

afterEach(cleanupRoots);

describe("guarded rollout helper", { timeout: 30_000 }, () => {
  it("binds authorization to the exact artifact, evidence, environment and trusted identities before stopping services", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const authorizedRolloutConfigSha256 = sha256(fixture.configFile);
    const approval = writeAuthorization(fixture);

    const result = runAuthorizedRollout(fixture, approval);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    expect(JSON.parse(readFileSync(join(artifacts, "release-evidence.json"), "utf8"))).toEqual(expect.objectContaining({
      environment: "production-content-crawler",
      artifactSha256: "b".repeat(64),
      qualificationEvidenceSha256: sha256(join(fixture.root, "qualification-evidence.json")),
      rolloutConfigSha256: authorizedRolloutConfigSha256,
      authorizationValidatorSha256: sha256(join(fixture.root, "bin", "rollout-authorization-trusted")),
      acceptanceValidatorSha256: sha256(join(fixture.root, "bin", "rollout-acceptance-trusted")),
    }));
    expect(JSON.parse(readFileSync(join(artifacts, "activation-helper-evidence.json"), "utf8"))).toEqual({ activationHelperSha256: sha256(join(fixture.root, "bin", "release-activate")) });
    expect(JSON.parse(readFileSync(join(artifacts, "trusted-helper-evidence.json"), "utf8"))).toEqual(expect.objectContaining({
      releaseStageSha256: sha256(join(fixture.root, "bin", "release-stage")),
      rolloutRestoreSha256: sha256(join(fixture.root, "bin", "rollout-restore")),
    }));
  }, 15_000);

  it("rejects an identity mismatch before stopping services", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const approval = writeAuthorization(fixture, { approved_artifact_sha256: "d".repeat(64) });

    const result = runAuthorizedRollout(fixture, approval);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/artifact/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("rejects an activation-helper identity mismatch before stopping services", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const approval = writeAuthorization(fixture, { approved_activation_helper_sha256: "e".repeat(64) });

    const result = runAuthorizedRollout(fixture, approval);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/activation_helper|activation helper/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("rejects staged provenance drift before publishing the sentinel", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const provenance = join(fixture.root, "releases", `.${fixture.expectedCommit}.staging-provenance.json`);
    chmodSync(provenance, 0o644);
    writeFileSync(provenance, JSON.stringify({ schema_version: 1, commit: fixture.expectedCommit, archive_sha256: "d".repeat(64), release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")) }) + "\n", { mode: 0o444 });
    chmodSync(provenance, 0o444);
    const approval = writeAuthorization(fixture);

    const result = runAuthorizedRollout(fixture, approval);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/staging provenance.*artifact|artifact.*staging provenance/i);
    expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("rejects qualification evidence drift before stopping services", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const approval = writeAuthorization(fixture);
    writeFileSync(join(fixture.root, "qualification-evidence.json"), "tampered\n", { mode: 0o600 });

    const result = runAuthorizedRollout(fixture, approval);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/evidence.*SHA-256|evidence/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("requires a validated immutable current pointer before stopping services", () => {
    const fixture = createFixture();
    const releaseRoot = join(fixture.root, "releases");
    mkdirSync(releaseRoot, { recursive: true, mode: 0o755 });
    const currentPointer = join(releaseRoot, "current");
    rewriteConfig(fixture, (lines) => [
      ...lines,
      `release_root=${releaseRoot}`,
      `current_pointer=${currentPointer}`,
    ]);

    const result = runRollout(fixture);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/current pointer must be a valid symlink/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("rejects a current pointer targeting a different commit before stopping services", () => {
    const fixture = createFixture();
    const releaseRoot = join(fixture.root, "releases");
    mkdirSync(releaseRoot, { recursive: true, mode: 0o755 });
    const currentPointer = join(releaseRoot, "current");
    symlinkSync("0".repeat(40), currentPointer);
    rewriteConfig(fixture, (lines) => [
      ...lines,
      `release_root=${releaseRoot}`,
      `current_pointer=${currentPointer}`,
    ]);

    const result = runRollout(fixture);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/current pointer target does not match expected commit/i);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("rejects a rollout pointer that differs from the pointer loaded by systemd services", () => {
    const fixture = createFixture();
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    writeFileSync(join(fixture.envDir, "agent-bridge-release"), `BRIDGE_CURRENT_RELEASE_DIR=${join(fixture.root, "wrong-current")}\n`, { mode: 0o600 });

    const result = runRollout(fixture);
    execFileSync("find", [releaseDir, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/active release pointer mismatch/i);
    expect(currentPointer).not.toBe(join(fixture.root, "wrong-current"));
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("refuses host preparation capacity before invoking preparation or stopping services", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const probe = join(fixture.root, "low-host-space");
    executable(probe, "#!/bin/sh\nprintf '1\\n'\n");
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES: "4096",
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND: probe,
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/insufficient disk for host-component preparation/);
    expect(actions(fixture)).not.toContain("--prepare-host-components");
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("re-measures WAL growth created while preparation runs before containment", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const probe = join(fixture.root, "capacity-after-prepare");
    executable(probe, `#!/bin/sh
if [ -e ${JSON.stringify(`${fixture.dbPaths[0]}-wal`)} ]; then printf '1\\n'; else printf '999999999999\\n'; fi
`);
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND: probe,
      FAKE_PREPARE_GROW_DB: fixture.dbPaths[0],
      FAKE_PREPARE_GROW_WAL_BYTES: "2000000",
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/migration_growth=2028672|migration_growth=/);
    expect(actions(fixture)).toContain("--prepare-host-components");
    expect(actions(fixture)).not.toContain("systemctl:stop");
  }, 20_000);

  it("backs up and migrates a schema-3 database before reconciliation creates its audit table", () => {
    const fixture = useMinimalInventory(createFixture());
    const bridge = openDb(fixture.dbPaths[0], { serviceId: "telegram:interactive", runId: "schema-3-run" });
    bridge.insertRun("schema-3-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
    const lane = bridge.acquireLock("telegram:interactive", "chat-1");
    expect(lane).not.toBeNull();
    bridge.raw.prepare("UPDATE execution_locks SET run_id = ?").run("schema-3-run");
    bridge.enqueueMsg("telegram:interactive", "chat-1", {
      prompt: "schema-3 claim",
      chatId: 1,
      chatType: "private",
      attachments: ["document:file-id"],
    });
    bridge.raw.prepare("UPDATE pending_messages SET state = 'claimed', claim_run_id = ?, claim_acquisition_id = ?")
      .run("schema-3-run", lane!.acquisitionId);
    // Issue #351 added migration 7 (event_receipts). A genuine schema-3
    // database predates that table too, so it must be dropped here alongside
    // reconciliation_audit (migration 4) — otherwise migration 7's CREATE
    // TABLE collides with the table this fixture's earlier full openDb()
    // call already created before being rewound to user_version = 3.
    bridge.raw.exec("DROP TABLE reconciliation_audit; DROP TABLE event_receipts; DROP TABLE autonomous_goals; PRAGMA user_version = 3;");
    bridge.close();

    const result = runRollout(fixture);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).toBe(0);
    const log = actions(fixture);
    expect(log.indexOf(" stop ")).toBeLessThan(log.indexOf(" checkpoint "));
    expect(log.indexOf(" checkpoint ")).toBeLessThan(log.indexOf(" backup "));
    expect(log.indexOf(" backup ")).toBeLessThan(log.indexOf(" migrate "));
    expect(log.indexOf(" migrate ")).toBeLessThan(log.indexOf(" reconcile "));
    const verify = new Database(fixture.dbPaths[0], { readonly: true });
    try {
      expect(verify.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
      expect(verify.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reconciliation_audit'").get()).toEqual({ name: "reconciliation_audit" });
      expect(verify.prepare("SELECT state, attachments_json FROM pending_messages").get()).toEqual({ state: "queued", attachments_json: '["document:file-id"]' });
    } finally {
      verify.close();
    }
  }, 20_000);

  it("completes a guarded rollout with a legitimate preflight run and lock", () => {
    const fixture = createFixture();
    const bridge = openDb(fixture.dbPaths[0], {
      serviceId: "telegram:interactive",
      runId: "bot-run",
    });
    bridge.insertRun("bot-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
    expect(bridge.acquireLock("telegram:interactive", "chat-1")).not.toBeNull();
    bridge.close();
    prepareImmutableRelease(fixture, fixture.previousCommit);

    const result = runRollout(fixture);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const db = new Database(fixture.dbPaths[0], { readonly: true });
    try {
      expect(db.prepare("SELECT status, error FROM bridge_runs WHERE run_id = 'bot-run'").get()).toMatchObject({
        status: "failed",
        error: "interrupted_by_controlled_rollout",
      });
      expect(db.prepare("SELECT COUNT(*) AS count FROM execution_locks").get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  }, 20_000);

  it("keeps the exact verified private helper after atomic installed-path replacement", () => {
    const fixture = useMinimalInventory(createFixture());
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const installed = join(fixture.root, "bin", "rollout-restore");
    const replacement = installed + ".replacement";
    const previousHash = sha256(installed);
    executable(replacement, `#!/bin/bash
echo replacement-helper-called >> "${fixture.actionLog}"
echo replacement-helper-called >&2
exit 97
`);
    const runner = join(fixture.root, "bin", "runuser");
    const original = readFileSync(runner, "utf8");
    const anchor = 'cmd=("$@")';
    expect(original).toContain(anchor);
    executable(runner, original.replace(anchor, `for fd in /proc/self/fd/*; do
  target="$(readlink "$fd" || true)"
  case "$target" in "${installed}"|"${installed} (deleted)")
    echo leaked-private-helper-fd >> "${fixture.actionLog}"; echo leaked-private-helper-fd >&2; exit 98 ;;
  esac
done
if [ "$phase" = checkpoint ] && [ -e "${replacement}" ]; then /usr/bin/mv -T "${replacement}" "${installed}"; fi
${anchor}`));
    const result = runRollout(fixture);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(replacement)).toBe(false);
    expect(sha256(installed)).not.toBe(previousHash);
    const log = actions(fixture);
    expect(log.match(/rollout-restore:--contain-writers /g)?.length).toBeGreaterThan(1);
    expect(log).toContain("rollout-restore:--backup-set ");
    expect(log).toContain("rollout-restore:--unfence ");
    expect(log).not.toContain("replacement-helper-called");
    expect(log).not.toContain("leaked-private-helper-fd");
  });

  it.each(["backup", "log"])("refuses a non-private configured %s directory before stopping services", directory => {
    const fixture = useMinimalInventory(createFixture());
    chmodSync(directory === "backup" ? fixture.backupDir : fixture.logDir, 0o750);
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("must be private");
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("refuses a verified helper inode that became non-executable before containment", () => {
    const fixture = useMinimalInventory(createFixture());
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const installed = join(fixture.root, "bin", "rollout-restore");
    const activation = join(fixture.root, "bin", "release-activate");
    const original = readFileSync(activation, "utf8");
    const anchor = 'if [ "$validate_only" = 1 ]; then exit 0; fi';
    expect(original).toContain(anchor);
    executable(activation, original.replace(anchor, `if [ "$validate_only" = 1 ]; then chmod 0400 "${installed}"; exit 0; fi`));
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("unsafe pinned rollout-restore helper identity");
    expect(actions(fixture)).not.toContain("systemctl:stop ");
  });

  it("refuses a hardlinked installed private helper before containment", () => {
    const fixture = useMinimalInventory(createFixture());
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const installed = join(fixture.root, "bin", "rollout-restore");
    linkSync(installed, installed + ".alias");
    const result = runRollout(fixture);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("unsafe pinned rollout-restore helper identity");
    expect(actions(fixture)).not.toContain("systemctl:stop ");
  });

  it("activates the immutable release, records evidence and installs its cleanup timer", () => {
    const fixture = createFixture();
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);

    const result = runRollout(fixture, undefined, undefined, { FAKE_ASSERT_COMPONENT_RUNTIME: "1", NODE_BIN: "/fixture-ambient-runtime" });

    execFileSync("find", [join(fixture.root, "releases"), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const log = actions(fixture);
    const activationLine = log.split("\n").find((line) => line.startsWith("release-activate:")
      && line.includes(`--expected-commit ${fixture.expectedCommit}`)
      && !line.includes("--validate-only")
      && !line.includes("--prepare-host-components")
      && !line.includes("--converge-active-host-components"));
    const serviceStartLine = log.split("\n").filter((line) => line.startsWith("systemctl:start ")
      && line.includes(units[0])).at(-1);
    expect(activationLine).toBeDefined();
    expect(serviceStartLine).toBeDefined();
    expect(log.indexOf(" migrate ")).toBeLessThan(log.lastIndexOf(activationLine!));
    expect(log.lastIndexOf(activationLine!)).toBeLessThan(log.lastIndexOf(serviceStartLine!));
    expect(readlinkSync(currentPointer)).toBe(fixture.expectedCommit);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    expect(JSON.parse(readFileSync(join(artifacts, "pointer-switch-evidence.json"), "utf8"))).toEqual(expect.objectContaining({
      previousCommit: fixture.previousCommit,
      activeCommit: fixture.expectedCommit,
      pointer: currentPointer,
      transitionAt: expect.any(String),
    }));
    const beforeQueue = JSON.parse(readFileSync(join(artifacts, "preflight-evidence.json"), "utf8")).databases
      .map((entry: { path: string; pendingQueueCount: number }) => [entry.path, entry.pendingQueueCount]);
    const afterQueue = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8")).databases
      .map((entry: { path: string; pendingQueueCount: number }) => [entry.path, entry.pendingQueueCount]);
    expect(afterQueue).toEqual(beforeQueue.filter(([path]: [string, number]) => path !== fixture.dbPaths[2]));
    const beforeEvidence = JSON.parse(readFileSync(join(artifacts, "preflight-evidence.json"), "utf8"));
    expect(beforeEvidence.databases[0]).toEqual(expect.objectContaining({
      queueStateCounts: expect.any(Object),
      claimStateCounts: expect.any(Object),
      executionLockState: expect.any(Object),
      claimRunAcquisitionCorrelation: expect.any(String),
      deliveryIdentityCorrelation: expect.objectContaining({
        count: expect.any(Number),
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
      deliveryState: expect.any(Object),
    }));
    expect(JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8")).databases[0].claimRunAcquisitionCorrelation)
      .toBe(beforeEvidence.databases[0].claimRunAcquisitionCorrelation);
    // The same successful immutable rollout also proves the release evidence,
    // all-role idle fence, and cleanup timer invariants without repeating it.
    const releaseEvidence = JSON.parse(readFileSync(join(artifacts, "release-evidence.json"), "utf8"));
    expect(releaseEvidence).toEqual(expect.objectContaining({
      expectedCommit: fixture.expectedCommit,
      currentPointer,
      releaseDir,
      rolloutHelperSha256: sha256(helperPath),
    }));
    expect(readFileSync(join(artifacts, "release-evidence.sha256"), "utf8")).toContain("release-evidence.json");
    expect(log.indexOf("systemctl:stop")).toBeGreaterThanOrEqual(0);
    expect(log.indexOf("systemctl:stop")).toBeLessThan(log.indexOf(" backup "));
    expect(existsSync(join(artifacts, "containment-evidence.json"))).toBe(true);
    expect(existsSync(join(artifacts, "stopped-evidence.sha256"))).toBe(true);
    expect(existsSync(join(artifacts, "post-start-evidence.sha256"))).toBe(true);
    expect(JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8")).restartBoundary)
      .toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(existsSync(join(artifacts, "phase-ledger.log"))).toBe(true);
    const ledger = readFileSync(join(artifacts, "phase-ledger.log"), "utf8");
    expect(ledger).toMatch(/phase=PRECHECK_STARTED/);
    expect(ledger).toMatch(/phase=SERVICES_STARTING/);
    expect(ledger).toMatch(/phase=COMPLETE/);
    expect(ledger.indexOf("phase=SERVICES_STARTING")).toBeLessThan(ledger.indexOf("phase=ACCEPTED"));

    const systemdDir = join(fixture.root, "etc", "systemd", "system");
    expect(readFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.service"), "utf8")).toContain("BRIDGE_CURRENT_RELEASE_DIR");
    expect(readFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.timer"), "utf8")).toContain("OnCalendar=");
    const installedCleanupService = readFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.service"), "utf8");
    expect(installedCleanupService).toContain("User=rollout-test");
    expect(installedCleanupService).not.toContain("BRIDGE_USER");
    expect(existsSync(join(fixture.root, "daemon-reloaded"))).toBe(true);
    expect(existsSync(join(fixture.root, "cleanup-timer-enabled"))).toBe(true);
    expect(existsSync(join(fixture.root, "cleanup-timer-active"))).toBe(true);
    expect(log).toContain("systemctl:daemon-reload");
    expect(log).toContain("systemctl:enable agent-bridge-tmp-cleanup.timer");
    expect(log).toContain("systemctl:show agent-bridge-tmp-cleanup.timer --property=TimersCalendar --value");

  }, 15_000);

  it("rejects an installed cleanup service unit whose bytes were modified after being written", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);

    const result = runRollout(fixture, undefined, undefined, { FAKE_CORRUPT_CLEANUP_UNIT: "1" });

    execFileSync("find", [join(fixture.root, "releases"), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("installed cleanup unit hash mismatch");
  }, 20_000);

  it("replaces an existing cleanup timer installation idempotently", () => {
    const fixture = useMinimalInventory(createFixture());
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const systemdDir = join(fixture.root, "etc", "systemd", "system");
    writeFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.service"), "old service\n");
    writeFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.timer"), "old timer\n");
    writeFileSync(join(fixture.root, "cleanup-timer-enabled"), "\n");
    writeFileSync(join(fixture.root, "cleanup-timer-active"), "\n");

    const result = runRollout(fixture);

    execFileSync("find", [join(fixture.root, "releases"), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(readFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.service"), "utf8")).not.toBe("old service\n");
    expect(readFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.timer"), "utf8")).not.toBe("old timer\n");
    expect(readlinkSync(currentPointer)).toBe(fixture.expectedCommit);
  });

  it("restores prior cleanup unit files and timer state when installation fails", () => {
    const fixture = useMinimalInventory(createFixture());
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const systemdDir = join(fixture.root, "etc", "systemd", "system");
    const priorService = "prior service\n";
    const priorTimer = "prior timer\n";
    writeFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.service"), priorService);
    writeFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.timer"), priorTimer);
    writeFileSync(join(fixture.root, "cleanup-timer-enabled"), "\n");
    writeFileSync(join(fixture.root, "cleanup-timer-active"), "\n");

    const result = runRollout(fixture, "cleanup-timer");

    execFileSync("find", [join(fixture.root, "releases"), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    expect(result.status).not.toBe(0);
    expect(readFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.service"), "utf8")).toBe(priorService);
    expect(readFileSync(join(systemdDir, "agent-bridge-tmp-cleanup.timer"), "utf8")).toBe(priorTimer);
    expect(existsSync(join(fixture.root, "cleanup-timer-enabled"))).toBe(true);
    expect(existsSync(join(fixture.root, "cleanup-timer-active"))).toBe(true);
    expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
  });

  it("does not execute an acceptance validator supplied by the target release", () => {
    const fixture = useMinimalInventory(createFixture());
    writeFileSync(join(fixture.project, "scripts", "rollout-acceptance.py"), "#!/bin/sh\necho target-owned-validator-executed >&2\nexit 91\n", { mode: 0o755 });
    chmodSync(join(fixture.project, "scripts", "rollout-acceptance.py"), 0o755);
    const { releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture);
    execFileSync("find", [releaseDir, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("target-owned-validator-executed");
  });
});
