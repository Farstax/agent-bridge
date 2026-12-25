import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "node:util";
import { nativeActorIds } from "../src/interactiveEnv.js";
import { nativeCollaborationRunSession } from "../src/workstreamCollaboration.js";
import { BridgeEngine } from "../src/engine.js";
import { SAFE_SURFACE_CAPABILITIES, type MessagingPlatform } from "../src/platform.js";
import { openDb } from "../src/db.js";
import { CURRENT_SCHEMA_VERSION } from "../src/db/schema.js";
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
  migrationScript,
  nodeModules,
  prepareImmutableRelease,
  restoreArguments,
  restoreHelperPath,
  rewriteConfig,
  roots,
  runRestore,
  runRollout,
  sentinelClearPath,
  sha256,
  uniqueUnitName,
  sourceDir,
  units,
  useMinimalInventory,
  waitForAction,
  writeFakeCommands,
} from "./support/rolloutFixture";

afterEach(cleanupRoots);

function writeAuthorization(fixture: Fixture, overrides: Record<string, unknown> = {}): string {
  const path = join(fixture.root, "approval.json");
  const evidencePath = join(fixture.root, "qualification-evidence.json");
  writeFileSync(evidencePath, '{"qualification":"offline-pass","commit":"' + fixture.expectedCommit + '"}\n', { mode: 0o600 });
  writeFileSync(path, JSON.stringify({
    principal: "operator@example.invalid",
    reference: "issue-183-deployment-qualification",
    approved_target_commit: fixture.expectedCommit,
    approved_at: "2026-07-26T12:00:00Z",
    expires_at: "2099-07-26T12:00:00Z",
    scope: "issue-183-production-activation",
    approved_artifact_sha256: "b".repeat(64),
    approved_evidence_sha256: sha256(evidencePath),
    approved_environment: "production-content-crawler",
    approved_rollout_helper_sha256: sha256(helperPath),
    approved_rollout_config_sha256: sha256(fixture.configFile),
    approved_activation_helper_sha256: sha256(join(fixture.root, "bin", "release-activate")),
    approved_authorization_validator_sha256: sha256(join(fixture.root, "bin", "rollout-authorization-trusted")),
    approved_acceptance_validator_sha256: sha256(join(fixture.root, "bin", "rollout-acceptance-trusted")),
    approved_release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")),
    approved_rollout_restore_sha256: sha256(join(fixture.root, "bin", "rollout-restore")),
    ...overrides,
  }) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function retireHealthInventory(fixture: Fixture): void {
  rewriteConfig(fixture, (lines) => lines.filter((line) =>
    line !== "unit=agent-bridge-health.service" && line !== `database=${fixture.dbPaths[2]}`));
}

function useLegacyBotInventory(fixture: Fixture): void {
  const unit = "agent-bridge-bot.service";
  writeFileSync(join(fixture.envDir, "agent-bridge-bot"), `DB_PATH=${fixture.dbPaths[3]}\n`, { mode: 0o600 });
  rewriteConfig(fixture, (lines) => [
    ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
    `unit=${unit}`,
    `database=${fixture.dbPaths[3]}`,
  ]);
  writeFileSync(fixture.stateFile, `${unit}\n`);
  const dropInDir = join(fixture.root, "systemd", `${unit}.d`);
  mkdirSync(dropInDir, { recursive: true });
  writeFileSync(join(dropInDir, "provider-api-keys.conf"), "[Service]\n", { mode: 0o600 });
}

function installCanonicalHealthUnit(fixture: Fixture, content = [
  "User=rollout-test",
  "ExecStart=/usr/bin/node --import tsx src/index-health.ts",
  "",
].join("\n")): string {
  const unitPath = join(fixture.root, "systemd", "agent-bridge-health.service");
  mkdirSync(dirname(unitPath), { recursive: true });
  writeFileSync(unitPath, content);
  return unitPath;
}

function stageSuccessorRelease(fixture: Fixture, currentPointer: string): void {
  execFileSync("git", ["-C", fixture.project, "config", "user.email", "rollout-test@example.invalid"]);
  execFileSync("git", ["-C", fixture.project, "config", "user.name", "Rollout Test"]);
  execFileSync("git", ["-C", fixture.project, "commit", "--allow-empty", "-m", "successor release"], { stdio: "ignore" });
  const secondCommit = execFileSync("git", ["-C", fixture.project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const releaseRoot = dirname(currentPointer);
  const secondRelease = join(releaseRoot, secondCommit);
  execFileSync("cp", ["-a", join(releaseRoot, fixture.expectedCommit), secondRelease]);
  execFileSync("chmod", ["-R", "u+w", secondRelease]);
  const manifestPath = join(secondRelease, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.commit = secondCommit;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  execFileSync("chmod", ["-R", "a-w", secondRelease]);
  writeFileSync(join(releaseRoot, `.${secondCommit}.staging-provenance.json`), JSON.stringify({
    schema_version: 1,
    commit: secondCommit,
    archive_sha256: "b".repeat(64),
    release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")),
  }) + "\n", { mode: 0o444 });
  fixture.expectedCommit = secondCommit;
}

function runAuthorizedRollout(fixture: Fixture, authorizationFile: string, overrides: Record<string, string> = {}) {
  return spawnSync("bash", [helperPath,
    "--expected-commit", fixture.expectedCommit,
    "--artifact-sha256", overrides.artifact ?? "b".repeat(64),
    "--evidence-sha256", overrides.evidence ?? sha256(join(fixture.root, "qualification-evidence.json")),
    "--environment", overrides.environment ?? "production-content-crawler",
    "--evidence-file", join(fixture.root, "qualification-evidence.json"),
    "--authorization-file", authorizationFile,
  ], {
    encoding: "utf8",
    env: { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root, FAKE_CORRUPT_DB: fixture.dbPaths[0] },
  });
}

describe("guarded rollout helper", { timeout: 30_000 }, () => {

  it.each([[false, false], [true, false], ["configuration", false], ["interrupted-publication", false], [false, true], [true, true]] as const)("converges existing standalone native authority across release activation (rollback=%s mixed=%s)", async (rollback, legacyMixed) => {
    const fixture = createFixture();
    const nativeUnits = units.filter(unit => unit !== "agent-bridge-health.service");
    const actorFile = join(fixture.envDir, "agent-bridge-native-actors");
    const shared = join(fixture.envDir, "agent-bridge-shared");
    const release = join(fixture.envDir, "agent-bridge-release");
    const adapter = join(fixture.envDir, "agent-bridge-interactive");
    const worker = join(fixture.envDir, "agent-bridge-outward-capacity");
    const discord = join(fixture.envDir, "agent-bridge-discord-interactive");
    const slack = join(fixture.envDir, "agent-bridge-slack-interactive");
    const privateFiles = [shared, release, adapter, worker, discord, slack];
    const fragments = join(fixture.root, "systemd");
    mkdirSync(fragments, { recursive: true });
    const legacyRoot = legacyMixed ? undefined : process.env.AGENT_BRIDGE_TEST_LEGACY_INSTALLER;
    for (const unit of nativeUnits) {
      const template = readFileSync(join("systemd", unit), "utf8");
      writeFileSync(join(fixture.project, "systemd", unit), template);
      const legacy = legacyRoot ? readFileSync(join(legacyRoot, "systemd", unit), "utf8")
        : legacyMixed ? template.replace("EnvironmentFile=/etc/default/" + unit.replace(".service", "") + "\n",
          "EnvironmentFile=/etc/default/" + unit.replace(".service", "") + "\nEnvironmentFile=-/etc/default/agent-bridge-native-actors\n") : template;
      writeFileSync(join(fragments, unit), legacy.replaceAll("BRIDGE_USER", "rollout-test"), { mode: 0o644 });
    }
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    for (const unit of nativeUnits) {
      const path = join(dirname(releaseDir), fixture.previousCommit, "systemd", unit);
      chmodSync(path, 0o644);
      writeFileSync(path, readFileSync(join(fragments, unit), "utf8").replace("User=rollout-test\n", "User=BRIDGE_USER\n"));
      chmodSync(path, 0o444);
    }
    if (legacyRoot) {
      // Exercise the real pre-feature configure_host output, not a new installer over active state.
      execFileSync("python3", ["-c", [
        "import importlib.util, os, pathlib, pwd, sys",
        "root, repo, node = map(pathlib.Path, sys.argv[1:])",
        "spec = importlib.util.spec_from_file_location('legacy', repo / 'scripts/agent-bridge-install.py')",
        "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
        "m.os.chown = lambda *args: None",
        "m.DEFAULTS_DIR = root / 'etc/default'; m.SYSTEMD_DIR = root / 'systemd'",
        "m.ROLLOUT_CONFIG = root / 'legacy-config/rollout.conf'",
        "m.HELPERS = tuple((src, root / 'legacy-helpers' / dest.name, key) for src,dest,key in m.HELPERS)",
        "env = {'TELEGRAM_BOT_TOKEN_INTERACTIVE': 'private-token', 'TELEGRAM_ALLOWED_USER_IDS': '10000', 'DISCORD_BOT_TOKEN': 'private-discord', 'DISCORD_APPLICATION_ID': '123', 'DISCORD_ALLOWED_USER_IDS': '20000', 'SLACK_BOT_TOKEN_FILE': '/private/bot', 'SLACK_APP_TOKEN_FILE': '/private/app', 'SLACK_ALLOWED_USER_IDS': 'U30000'}",
        "m.configure_host(repo, pwd.getpwuid(os.getuid()), node, m.selected_services(env), env, root / 'releases', root / 'legacy-state', root / 'backups', root / 'logs', 'test')",
      ].join("\n"), fixture.root, legacyRoot, process.execPath]);
      for (const unit of nativeUnits) {
        const path = join(fragments, unit);
        writeFileSync(path, readFileSync(path, "utf8").replace("User=" + execFileSync("id", ["-un"], { encoding: "utf8" }).trim() + "\n", "User=rollout-test\n"));
      }
    } else {
      // Minimal pre-feature generated configuration; actual historical generation
      // is additionally exercised by the bounded hosted upgrade regression.
      writeFileSync(shared, "TELEGRAM_ALLOWED_USER_IDS=10000\n", { mode: 0o600 });
      writeFileSync(adapter, "TELEGRAM_BOT_TOKEN_INTERACTIVE=private-token\n", { mode: 0o600 });
      writeFileSync(worker, "", { mode: 0o600 });
      writeFileSync(discord, "DISCORD_BOT_TOKEN=private-discord\nDISCORD_ALLOWED_USER_IDS=20000\n", { mode: 0o600 });
      writeFileSync(slack, "SLACK_BOT_TOKEN_FILE=/private/bot\nSLACK_APP_TOKEN_FILE=/private/app\nSLACK_ALLOWED_USER_IDS=U30000\n", { mode: 0o600 });
    }
    const dbPath = join(fixture.root, "databases", "interactive", "bridge.sqlite");
    mkdirSync(dirname(dbPath), { recursive: true });
    renameSync(fixture.dbPaths[3], dbPath);
    // Keep the existing rollout fixture's admitted database and private-helper pins.
    for (const path of [shared, adapter, worker, discord, slack]) {
      writeFileSync(path, readFileSync(path, "utf8").replace(/^DB_PATH=.*\n/gm, "") + "DB_PATH=" + dbPath + "\n");
    }
    writeFileSync(release, "BRIDGE_CURRENT_RELEASE_DIR=" + currentPointer + "\nTELEGRAM_ALLOWED_USER_IDS=11000\n", { mode: 0o600 });
    writeFileSync(adapter, readFileSync(adapter, "utf8") + "TELEGRAM_ALLOWED_USER_IDS=12345, 12346\n");
    writeFileSync(discord, readFileSync(discord, "utf8") + "DISCORD_ALLOWED_USER_IDS=23456\n");
    writeFileSync(slack, readFileSync(slack, "utf8") + "SLACK_ALLOWED_USER_IDS=U34567\n");
    rewriteConfig(fixture, lines => [
      ...lines.filter(line => !line.startsWith("unit=") && !line.startsWith("database=")),
      ...nativeUnits.map(unit => "unit=" + unit), "database=" + dbPath,
    ]);
    writeFileSync(fixture.stateFile, nativeUnits.join("\n") + "\n");
    if (legacyMixed) {
      // Model the installed #1350 configuration, not a newly generated install.
      writeFileSync(actorFile, "TELEGRAM_ALLOWED_USER_IDS=12345, 12346\nDISCORD_ALLOWED_USER_IDS=23456\nSLACK_ALLOWED_USER_IDS=U34567\n", { mode: 0o644 });
      for (const file of privateFiles) writeFileSync(file, readFileSync(file, "utf8").replace(/^(?:TELEGRAM|DISCORD|SLACK)_ALLOWED_USER_IDS?=.*\n/gm, ""));
      writeFileSync(shared, readFileSync(shared, "utf8") + ["TELEGRAM", "DISCORD", "SLACK"].map(a => "BRIDGE_" + a + "_ACTOR_FILES=" + actorFile + "\n").join(""));
    }
    expect(existsSync(actorFile)).toBe(legacyMixed);
    const originalConfig = new Map([...privateFiles, ...nativeUnits.map(unit => join(fragments, unit))].map(path => [path, readFileSync(path, "utf8")]));
    const result = runRollout(fixture, rollback === "configuration" ? "native-actors-reload" : rollback === "interrupted-publication" ? "native-actors-killed" : rollback ? "cleanup-timer" : undefined, undefined, {
      AGENT_BRIDGE_DEPLOYER_MODE: "1",
      AGENT_BRIDGE_DEPLOY_ARTIFACT_SHA256: "b".repeat(64),
      AGENT_BRIDGE_DEPLOY_ENVIRONMENT: "production-content-crawler",
      AGENT_BRIDGE_DEPLOY_APPROVAL_REFERENCE: "test-standalone-upgrade",
    });
    const output = result.stdout + "\n" + result.stderr;
    if (rollback) {
      expect(result.status, output).not.toBe(0);
      expect(output).toContain("FAILED_RESTORED");
    } else expect(result.status, output).toBe(0);
    expect(readlinkSync(currentPointer)).toBe(rollback ? fixture.previousCommit : fixture.expectedCommit);
    if (rollback === "configuration") {
      expect(existsSync(join(fixture.root, "native-actors-reload-failed"))).toBe(true);
      expect(existsSync(actorFile)).toBe(false);
      for (const [path, original] of originalConfig) expect(readFileSync(path, "utf8")).toBe(original);
      return;
    }
    expect(existsSync(actorFile), "standalone rollout did not establish the canonical native actor source").toBe(true);
    expect(statSync(actorFile).mode & 0o777).toBe(0o644);
    expect(readFileSync(actorFile, "utf8")).not.toContain("private");
    for (const unit of nativeUnits) {
      const installed = readFileSync(join(fragments, unit), "utf8");
      expect(installed.includes("EnvironmentFile=-/etc/default/agent-bridge-native-actors"))
        .toBe(Boolean(rollback) && (legacyMixed || unit !== "agent-bridge-outward-capacity.service"));
    }
    for (const path of privateFiles) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path, "utf8")).not.toMatch(/^(?:TELEGRAM|DISCORD|SLACK)_ALLOWED_USER_IDS?=/m);
    }
    expect(readFileSync(adapter, "utf8")).toContain("TELEGRAM_BOT_TOKEN_INTERACTIVE=private-token");
    expect(readFileSync(discord, "utf8")).toContain("DISCORD_BOT_TOKEN=private-discord");
    expect(readFileSync(slack, "utf8")).toContain("SLACK_BOT_TOKEN_FILE=/private/bot");
    const effective = (role: string) => {
      const unit = readFileSync(join(fragments, role.split("/").pop() + ".service"), "utf8");
      return Object.assign({}, ...[shared, release, role,
        ...(unit.includes("EnvironmentFile=-/etc/default/agent-bridge-native-actors") ? [actorFile] : [])
      ].map(file => parseEnv(readFileSync(file, "utf8"))));
    };
    const env = effective(adapter);
    // Previous runtime uses its matching startup values on rollback. The
    // current runtime reads only its own declaration and the canonical file.
    if (rollback) expect(env.TELEGRAM_ALLOWED_USER_IDS).toBe("12345, 12346");
    else {
      expect(readFileSync(shared, "utf8")).not.toContain("_ACTOR_FILES=");
      expect(readFileSync(worker, "utf8")).not.toContain("_ACTOR_FILES=");
      expect(Object.keys(env).filter(key => key.endsWith("_ACTOR_FILES"))).toEqual(["BRIDGE_TELEGRAM_ACTOR_FILES"]);
      expect(Object.keys(effective(discord)).filter(key => key.endsWith("_ACTOR_FILES"))).toEqual(["BRIDGE_DISCORD_ACTOR_FILES"]);
      expect(Object.keys(effective(slack)).filter(key => key.endsWith("_ACTOR_FILES"))).toEqual(["BRIDGE_SLACK_ACTOR_FILES"]);
      expect(env.TELEGRAM_ALLOWED_USER_IDS).toBeUndefined();
    }
    expect(nativeActorIds("discord:interactive", effective(discord), true)).toEqual(["23456"]);
    expect(nativeActorIds("slack:T123:A123", effective(slack), true)).toEqual(["U34567"]);
    expect(nativeActorIds("telegram:interactive", env)).toEqual(["12345", "12346"]);
    expect(env.BRIDGE_TELEGRAM_ACTOR_FILES).toBe(actorFile);
    expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12345", "12346"]);
    const db = openDb(dbPath, { serviceId: "telegram:interactive", runId: "native-actor-upgrade" });
    const owner = `${process.getuid!()}:${process.getgid!()}`;
    try {
      expect(process.getuid!()).not.toBe(0);
      execFileSync("sudo", ["-n", "chown", "root:root", ...privateFiles, actorFile]);
      expect(statSync(actorFile).uid).toBe(0);
      for (const path of privateFiles) expect(() => readFileSync(path)).toThrow(/EACCES/);
      expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12345", "12346"]);
      for (const key of ["BRIDGE_CURRENT_RELEASE_DIR", "BRIDGE_TELEGRAM_ACTOR_FILES", "TELEGRAM_ALLOWED_USER_IDS"]) vi.stubEnv(key, env[key]);
      const platform: MessagingPlatform = {
        capabilities: SAFE_SURFACE_CAPABILITIES,
        async sendMessage() { return {}; }, async editMessageText() { return {}; }, async sendChatAction() { return {}; },
        async answerCallbackQuery() { return {}; }, async setMyCommands() { return {}; }, async sendDocument() {}, async sendPhoto() {},
      };
      const engine = new BridgeEngine({
        kind: "codex", surfaceIdentity: "telegram:interactive", botConfig: { command: "codex", modelPreference: [] },
        allowedUserIds: new Set(nativeActorIds("telegram:interactive", env)), workingDir: fixture.root,
        executionMode: "safe", pollIntervalMs: 1000, hooks: { onCommand: async command => command === "/help" ? { text: "help" } : null },
      }, db, platform, {
        runProviderInvocation: async (_kind, _invocation, _cwd, _options, _request, identities) => {
          const session = () => nativeCollaborationRunSession(db, "telegram:interactive", "12345", identities.runId);
          expect(session()).toBe('native:["telegram:interactive","12345"]');
          expect(nativeCollaborationRunSession(db, "telegram:interactive", "12345", "forged-run")).toBeUndefined();
          execFileSync("sudo", ["-n", "tee", actorFile], { input: "TELEGRAM_ALLOWED_USER_IDS=12346\n" });
          expect(session()).toBeUndefined();
          execFileSync("sudo", ["-n", "tee", actorFile], { input: "TELEGRAM_ALLOWED_USER_IDS=12345\n" });
          execFileSync("sudo", ["-n", "chmod", "000", actorFile]);
          expect(session()).toBeUndefined();
          execFileSync("sudo", ["-n", "rm", actorFile]);
          expect(session()).toBeUndefined();
          return { text: "ordinary result", sessionId: "upgraded-native-session", stopReason: "end_turn" };
        },
      });
      await expect(engine.handleInteractiveTurn({ surfaceIdentity: "telegram:interactive", chatKey: "12345", actorId: "12345",
        messageId: "authenticated", text: "Coordinate work", delivery: { chatId: "12345", chatType: "private" }, attachments: [] })).resolves.toBe("committed");
    } finally {
      execFileSync("sudo", ["-n", "chown", owner, ...privateFiles, ...(existsSync(actorFile) ? [actorFile] : [])]);
      vi.unstubAllEnvs();
      db.close();
      execFileSync("find", [dirname(releaseDir), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    }
  }, 45_000);


  describe("protected all-role idle fence (#1207)", () => {
    it.each(["deferred_busy", "unknown"] as const)("never stops services when all-role admission is %s", (state) => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_UPGRADE_STATE: state });
      expect(result.status).toBe(state === "deferred_busy" ? 75 : 1);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        state === "deferred_busy" ? "provider_sessions_active" : "protected_idle_upgrade_admission_unknown",
      );
      const events = actions(fixture);
      expect(events).toContain("scripts/idle-maintenance.ts acquire");
      expect(events).not.toContain("systemctl:stop");
    });

    it.each(["capacity_claim", "outward_reservation", "event_dispatch", "existing_fence"] as const)(
      "retains the actual retryable %s admission category without stopping services", (reason) => {
        const fixture = createFixture();
        const result = runRollout(fixture, undefined, undefined, {
          FAKE_IDLE_UPGRADE_STATE: "deferred_busy", FAKE_IDLE_UPGRADE_REASON: reason,
        });
        expect(result.status).toBe(75);
        expect(`${result.stdout}\n${result.stderr}`.trim().split("\n").at(-1)).toBe(`rollout-agent-bridge: rollout_admission_deferred_${reason} provider_sessions_active`);
        expect(actions(fixture)).not.toContain("systemctl:stop");
      },
    );

    it("fails closed if the admission receipt and helper exit disagree", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_STATE: "deferred_busy",
        FAKE_IDLE_UPGRADE_REASON: "capacity_claim",
        FAKE_IDLE_UPGRADE_EXIT: "2",
      });
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("protected_idle_upgrade_admission_unknown");
      expect(output).not.toContain("provider_sessions_active");
      expect(actions(fixture)).not.toContain("systemctl:stop");
    });

    it.each([
      { receipt: { state: "unknown" }, code: "2" },
      { receipt: { state: "unknown", failure: { stage: "release_roles", code: "SQLITE_CONSTRAINT_TRIGGER" } }, code: "2" },
      { receipt: { state: "admitted", roles: [] }, code: "0" },
      { receipt: { state: "deferred_busy", reason: "sqlite_busy", failure: { stage: "transaction", code: "SQLITE_BUSY" } }, code: "75" },
    ])("retains the sentinel without retry or release on unverified admission ($receipt)", ({ receipt, code }) => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_RECEIPT: JSON.stringify(receipt), FAKE_IDLE_UPGRADE_EXIT: code,
      });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).toBe(1);
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(true);
      const events = actions(fixture);
      expect(events.match(/scripts\/idle-maintenance\.ts acquire/g) ?? []).toHaveLength(1);
      expect(events).not.toContain("systemctl:stop");
      expect(events).not.toContain("scripts/idle-maintenance.ts release");
      expect(output).not.toContain("Usage: idle-maintenance");
    });

    it("bounds pre-write SQLite contention retries and preserves deployer compatibility", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_RECEIPT: JSON.stringify({
          state: "deferred_busy", reason: "sqlite_busy",
          failure: { stage: "begin_immediate", code: "SQLITE_BUSY" },
        }),
        FAKE_IDLE_UPGRADE_EXIT: "75",
      });
      expect(result.status).toBe(75);
      const output = `${result.stdout}\n${result.stderr}`.trim();
      expect(output).toContain("protected idle upgrade admission deferred: begin_immediate SQLITE_BUSY");
      expect(output.split("\n").at(-1)).toBe(
        "rollout-agent-bridge: rollout_admission_deferred_unknown provider_sessions_active",
      );
      const events = actions(fixture);
      expect(events.match(/scripts\/idle-maintenance\.ts acquire/g) ?? []).toHaveLength(3);
      expect(events).not.toContain("systemctl:stop");
      expect(events).not.toContain("scripts/idle-maintenance.ts release");
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
    });

    it("does not advertise retryability if pre-stop sentinel cleanup fails", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_STATE: "deferred_busy",
        FAKE_IDLE_UPGRADE_REASON: "capacity_claim",
        FAKE_TAMPER_SENTINEL_DELETE: join(fixture.logDir, ".rollout-in-progress"),
      });
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("SENTINEL CLEANUP FAILED");
      expect(output).not.toContain("provider_sessions_active");
      expect(actions(fixture)).not.toContain("systemctl:stop");
    });

    it("retries a transient reservation before fencing and installs once", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_UPGRADE_DEFER_ONCE: "1" });
      expect(result.status).toBe(0);
      const events = actions(fixture);
      expect(events.match(/scripts\/idle-maintenance\.ts acquire/g) ?? []).toHaveLength(2);
      expect(events.match(/^systemctl:stop\b/gm) ?? []).toHaveLength(1);
    });

    it("retains the sentinel and healthy accepted services if exact-token fence release fails", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_FENCE_RELEASE_FAIL: "1" });
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain("STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED");
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("STATE: ACCEPTED_HEALTH_RETIREMENT_FAILED");
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(true);
      expect(existsSync(join(fixture.root, "started"))).toBe(true);
      expect(actions(fixture).match(/^systemctl:stop\b/gm) ?? []).toHaveLength(1);
    });

    it.each(["busy_exhausted", "token_mismatch", "error"])("surfaces the %s release reason in the failure line and receipt", (reason) => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_FENCE_RELEASE_REASON: reason });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain(`protected idle fence release failed reason=${reason}; retain rollout sentinel`);
      expect(output).toContain(`idle_fence_release_failed reason=${reason} role=1`);
      expect(output).toContain("STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED");
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(true);
      const receipt = readdirSync(fixture.logDir, { recursive: true, encoding: "utf8" })
        .find((entry) => entry.endsWith("idle-fence-release-failure.json"));
      expect(receipt).toBeDefined();
      expect(JSON.parse(readFileSync(join(fixture.logDir, receipt!), "utf8"))).toMatchObject({ released: false, reasons: reason });
    });

    describe("idle fence owner record", () => {
      const FAKE_TOKEN = "00000000-0000-4000-8000-000000000001";
      const UUID_SHAPED = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
      function ownerRecordPath(fixture: Fixture): string | undefined {
        const entry = readdirSync(fixture.logDir, { recursive: true, encoding: "utf8" })
          .find((name) => name.endsWith("idle-fence-owner.json"));
        return entry ? join(fixture.logDir, entry) : undefined;
      }

      it("records the non-secret fence owner, roles and sentinel identity at acquire, never a token", () => {
        const fixture = createFixture();
        const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_FENCE_RELEASE_REASON: "busy_exhausted" });
        expect(result.status).not.toBe(0);
        const path = ownerRecordPath(fixture);
        expect(path).toBeDefined();
        const stats = lstatSync(path!);
        expect(stats.isFile()).toBe(true);
        expect(stats.mode & 0o777).toBe(0o600);
        expect(stats.uid).toBe(process.getuid!());
        const raw = readFileSync(path!, "utf8");
        expect(raw).not.toContain(FAKE_TOKEN);
        const record = JSON.parse(raw);
        const sentinel = statSync(join(fixture.logDir, ".rollout-in-progress"));
        expect(record).toEqual({
          schemaVersion: 1,
          targetCommit: fixture.expectedCommit,
          owner: { bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), pid: expect.any(Number), startTicks: expect.stringMatching(/^\d+$/) },
          roles: fixture.dbPaths,
          sentinel: { path: join(fixture.logDir, ".rollout-in-progress"), identity: `${sentinel.dev}:${sentinel.ino}` },
          recordedAt: expect.any(String),
        });
        // The boot id is the only UUID-shaped value; no token-shaped value is persisted.
        expect(raw.match(UUID_SHAPED)).toEqual([record.owner.bootId]);
      });

      it("adds the relocated health role with the same owner after acceptance", () => {
        const fixture = createFixture();
        const relocatedPath = join(dirname(fixture.dbPaths[2]), "health-relocated.sqlite");
        writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${relocatedPath}\n`, { mode: 0o600 });
        rewriteConfig(fixture, (lines) => [...lines, `legacy_database=${fixture.dbPaths[2]}`]);
        const result = runRollout(fixture);
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        const record = JSON.parse(readFileSync(ownerRecordPath(fixture)!, "utf8"));
        expect(record.roles).toEqual([...fixture.dbPaths, relocatedPath]);
      }, 15_000);

      it("discards the acquire-time record when the relocated role cannot be added", () => {
        const fixture = createFixture();
        const relocatedPath = join(dirname(fixture.dbPaths[2]), "health-relocated.sqlite");
        writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${relocatedPath}\n`, { mode: 0o600 });
        rewriteConfig(fixture, (lines) => [...lines, `legacy_database=${fixture.dbPaths[2]}`]);
        const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_OWNER_IDENTITY_FAIL: "second" });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(existsSync(join(fixture.root, "fake-idle-owner-read"))).toBe(true);
        expect(ownerRecordPath(fixture)).toBeUndefined();
      }, 15_000);

      it("does not change the rollout outcome when the owner read-back fails", () => {
        const fixture = createFixture();
        const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_OWNER_IDENTITY_FAIL: "1" });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain("idle fence owner record unavailable");
        expect(ownerRecordPath(fixture)).toBeUndefined();
        expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
      });

      it("refuses to write through a symlink planted at the record path", () => {
        const fixture = createFixture();
        const target = join(fixture.root, "symlink-target");
        writeFileSync(target, "untouched\n");
        const result = runRollout(fixture, undefined, undefined, { FAKE_PLANT_OWNER_RECORD_SYMLINK: target });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain("idle fence owner record unavailable");
        expect(readFileSync(target, "utf8")).toBe("untouched\n");
        expect(lstatSync(ownerRecordPath(fixture)!).isSymbolicLink()).toBe(true);
      });
    });

    it("releases both original and copied health database fences after relocation acceptance", () => {
      const fixture = createFixture();
      const relocatedPath = join(dirname(fixture.dbPaths[2]), "health-relocated.sqlite");
      writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${relocatedPath}\n`, { mode: 0o600 });
      rewriteConfig(fixture, (lines) => [...lines, `legacy_database=${fixture.dbPaths[2]}`]);
      const result = runRollout(fixture);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(existsSync(relocatedPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(false);
      const release = actions(fixture).split("\n").find((event) => event.includes("scripts/idle-maintenance.ts release"));
      expect(release).toContain(`--db ${fixture.dbPaths[2]} --token `);
      expect(release).toContain(`--db ${relocatedPath} --token `);
    }, 15_000);

  });

  describe("interruptible release with SQLite writer containment (#1207)", () => {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const holders: ChildProcess[] = [];
    afterEach(() => {
      for (const holder of holders.splice(0)) {
        try { process.kill(-holder.pid!, "SIGKILL"); } catch { /* already gone */ }
      }
    });
    const holderScript = "const D=require('better-sqlite3');const d=new D(process.argv[1]);d.exec('BEGIN IMMEDIATE;ROLLBACK');setInterval(()=>d.prepare('select 1').get(),50)";
    function startWriter(dbPath: string, respawn: boolean): ChildProcess {
      const child = respawn
        ? spawn("bash", ["-c", `while true; do ${JSON.stringify(process.execPath)} -e "$0" "$1"; done`, holderScript, dbPath], { cwd: repoRoot, stdio: "ignore", detached: true })
        : spawn(process.execPath, ["-e", holderScript, dbPath], { cwd: repoRoot, stdio: "ignore", detached: true });
      holders.push(child);
      return child;
    }
    async function waitForHolder(dbPath: string): Promise<void> {
      for (let i = 0; i < 100; i += 1) {
        const out = spawnSync("bash", ["-c", `for f in /proc/[0-9]*/fd/*; do [ "$(readlink "$f" 2>/dev/null)" = ${JSON.stringify(dbPath)} ] && exit 0; done; exit 1`]);
        if (out.status === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("writer never opened the database");
    }

    /** Records, at the start of every offline database phase, which processes still hold the database. */
    function recordHoldersBeforeOfflinePhases(fixture: ReturnType<typeof createFixture>, dbPath: string): string {
      const heldFile = join(fixture.root, "held-during-offline-phase");
      const runuser = join(fixture.root, "bin", "runuser");
      const script = readFileSync(runuser, "utf8");
      const hook = `if [[ "$phase" =~ ^(checkpoint|backup|prune|migrate)$ ]]; then for f in /proc/[0-9]*/fd/*; do [ "$(readlink "$f" 2>/dev/null)" = ${JSON.stringify(dbPath)} ] && echo "$phase:$f:$(tr "\\0" " " < \${f%/fd/*}/cmdline | cut -c1-120)" >> ${JSON.stringify(heldFile)}; done; fi\n`;
      expect(script).toContain('exec "${cmd[@]}"');
      executable(runuser, script.replace('exec "${cmd[@]}"', hook + 'exec "${cmd[@]}"'));
      return heldFile;
    }

    it("interrupts a live outward writer outside the stopped units, then completes the release", async () => {
      const fixture = createFixture();
      const bridge = openDb(fixture.dbPaths[0], { serviceId: "telegram:interactive", runId: "bot-run" });
      bridge.insertRun("bot-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
      expect(bridge.acquireLock("telegram:interactive", "chat-1")).not.toBeNull();
      bridge.close();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const writer = startWriter(fixture.dbPaths[0], false);
      await waitForHolder(fixture.dbPaths[0]);

      const result = runRollout(fixture);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      // spawnSync blocked the exit event, so an interrupted child is a zombie or gone.
      const state = (() => { try { const raw = readFileSync(`/proc/${writer.pid}/stat`, "utf8"); return raw.slice(raw.lastIndexOf(")") + 2, raw.lastIndexOf(")") + 3); } catch { return "gone"; } })();
      expect(["Z", "gone"]).toContain(state);
      const evidence = execFileSync("bash", ["-c", `cat ${JSON.stringify(fixture.logDir)}/*/containment-evidence-sqlite-writers.json`], { encoding: "utf8" });
      expect(JSON.parse(evidence)).toMatchObject({ result: "contained", terminated: [expect.objectContaining({ pid: writer.pid })] });
      expect(actions(fixture)).toMatch(/idle-maintenance\.ts acquire .*--interrupt-active/);
      // The interrupted Run and its lock were reconciled by the existing controlled-rollout step.
      const after = new Database(fixture.dbPaths[0], { readonly: true });
      try {
        expect(after.prepare("SELECT COUNT(*) AS count FROM execution_locks").get()).toEqual({ count: 0 });
        expect(after.prepare("SELECT status FROM bridge_runs WHERE run_id = 'bot-run'").get()).toEqual({ status: "failed" });
      } finally { after.close(); }
    }, 60_000);

    it("refuses offline work when the caller holds a database open without interrupting it", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const callerHandle = new Database(fixture.dbPaths[0]);
      try {
        const result = runRollout(fixture);
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain("SQLite writers could not be contained");
        expect(actions(fixture)).not.toMatch(/runuser:.* (checkpoint|backup|migrate)\b/);
        expect(callerHandle.prepare("select 1 as ok").get()).toEqual({ ok: 1 });
        const evidence = execFileSync("bash", ["-c", `cat ${JSON.stringify(fixture.logDir)}/*/containment-evidence-sqlite-writers.json`], { encoding: "utf8" });
        expect(JSON.parse(evidence)).toMatchObject({ result: "caller_database_handle" });
      } finally { callerHandle.close(); }
    }, 60_000);

    it("does not kill a caller that opens a database during writer termination", async () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const marker = join(fixture.root, "writer-term");
      const callerOutcome = join(fixture.root, "caller-open-outcome");
      const heldFile = recordHoldersBeforeOfflinePhases(fixture, fixture.dbPaths[0]);
      const writerScript = `const fs=require('fs');const D=require(${JSON.stringify(join(repoRoot, "node_modules", "better-sqlite3"))});const d=new D(${JSON.stringify(fixture.dbPaths[0])});process.on('SIGTERM',()=>fs.writeFileSync(${JSON.stringify(marker)},'term'));setInterval(()=>d.prepare('select 1').get(),50)`;
      const writer = spawn(process.execPath, ["-e", writerScript], { cwd: repoRoot, stdio: "ignore", detached: true });
      holders.push(writer);
      await waitForHolder(fixture.dbPaths[0]);
      const thread = `const {workerData}=require('worker_threads');const fs=require('fs');const D=require(workerData.module);const timer=setInterval(()=>{if(!fs.existsSync(workerData.marker))return;clearInterval(timer);try{const db=new D(workerData.db);setInterval(()=>db.prepare('select 1').get(),50);fs.writeFileSync(workerData.outcome,'opened')}catch(e){fs.writeFileSync(workerData.outcome,'denied:'+e.code)}},10)`;
      const caller = `const {Worker}=require('worker_threads');const {spawnSync}=require('child_process');new Worker(${JSON.stringify(thread)},{eval:true,workerData:{module:${JSON.stringify(join(repoRoot, "node_modules", "better-sqlite3"))},marker:${JSON.stringify(marker)},outcome:${JSON.stringify(callerOutcome)},db:${JSON.stringify(fixture.dbPaths[0])}}});const r=spawnSync('bash',[${JSON.stringify(helperPath)},'--expected-commit',${JSON.stringify(fixture.expectedCommit)}],{env:{...process.env,AGENT_BRIDGE_ROLLOUT_TEST_ROOT:${JSON.stringify(fixture.root)}},encoding:'utf8'});process.stdout.write(JSON.stringify({status:r.status,stdout:r.stdout,stderr:r.stderr}));process.exit(0)`;
      const result = spawnSync(process.execPath, ["-e", caller], { cwd: repoRoot, encoding: "utf8", timeout: 40_000 });
      expect(existsSync(marker)).toBe(true);
      expect(result.signal, "containment must never kill the caller").toBeNull();
      expect(result.status).toBe(0);
      // The caller's late open is either denied by the fence or the rollout refused; it must never coexist with an offline phase.
      expect(existsSync(callerOutcome), "caller thread must have attempted its late open").toBe(true);
      expect(readFileSync(callerOutcome, "utf8")).toMatch(/^denied:SQLITE_(CANTOPEN|BUSY|LOCKED|READONLY)/);
      expect(existsSync(heldFile) ? readFileSync(heldFile, "utf8") : "").toBe("");
    }, 60_000);

    it("refuses offline work if an independent writer opens after the containment scan", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const marker = join(fixture.root, "late-writer-finished");
      const runuser = join(fixture.root, "bin", "runuser");
      const script = readFileSync(runuser, "utf8");
      const hook = `if [ "$phase" = checkpoint ]; then for i in {1..100}; do [ -f ${JSON.stringify(marker)} ] && break; sleep 0.05; done; [ -f ${JSON.stringify(marker)} ] || exit 99; fi\n`;
      expect(script).toContain('exec "${cmd[@]}"');
      executable(runuser, script.replace('exec "${cmd[@]}"', hook + 'exec "${cmd[@]}"'));
      const worker = `const fs=require('fs');const D=require(${JSON.stringify(join(repoRoot, "node_modules", "better-sqlite3"))});const log=${JSON.stringify(fixture.actionLog)};const timer=setInterval(()=>{if(!fs.existsSync(log)||!fs.readFileSync(log,'utf8').includes(' checkpoint '))return;clearInterval(timer);try{const d=new D(${JSON.stringify(fixture.dbPaths[0])},{timeout:100});d.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('late-writer','written')").run();d.close();fs.writeFileSync(${JSON.stringify(marker)},'wrote')}catch(e){fs.writeFileSync(${JSON.stringify(marker)},'denied:'+e.code)}},10)`;
      const child = spawn(process.execPath, ["-e", worker], { cwd: repoRoot, stdio: "ignore", detached: true });
      holders.push(child);
      const result = runRollout(fixture);
      if (!existsSync(marker)) {
        expect(result.status).not.toBe(0);
        expect(actions(fixture)).not.toMatch(/runuser:.* (checkpoint|backup|migrate)\b/);
        return;
      }
      expect(readFileSync(marker, "utf8")).toMatch(/^denied:SQLITE_(BUSY|LOCKED|READONLY|CANTOPEN)/);
      const db = new Database(fixture.dbPaths[0], { readonly: true });
      try {
        expect(db.prepare("SELECT value FROM settings WHERE key = 'late-writer'").get()).toBeUndefined();
      } finally { db.close(); }
    }, 60_000);

    it("never lets a respawning writer hold the database during an offline phase", async () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const heldFile = recordHoldersBeforeOfflinePhases(fixture, fixture.dbPaths[0]);
      startWriter(fixture.dbPaths[0], true);
      await waitForHolder(fixture.dbPaths[0]);

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;
      // Safe outcomes: refusal before any offline operation, or completion with the respawned writer denied by the fence.
      if (result.status !== 0) {
        expect(output).toMatch(/SQLite writers? (could not be contained|appeared during offline database tool)/);
        expect(actions(fixture)).not.toMatch(/runuser:.* (checkpoint|backup|migrate)\b/);
      }
      expect(existsSync(heldFile) ? readFileSync(heldFile, "utf8") : "").toBe("");
    }, 60_000);
  });

  it.each(["missing", "extra", "reordered"])("rejects %s EnvironmentFiles inventory before stopping services", (mode) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_ENVIRONMENT_FILES_MODE: mode });
    expect(result.status).not.toBe(0);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it.each([
    ["drop-in path", { FAKE_DROPIN_MODE: "path" }, /drop-?in/i],
    ["drop-in spaces", { FAKE_DROPIN_MODE: "spaces" }, /drop-?in/i],
    ["fragment path", { FAKE_FRAGMENT_MODE: "unexpected" }, /FragmentPath/i],
  ])("rejects an unexpected systemd %s before stopping services", (_label, environment, error) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, environment);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(error);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it.each(["empty", "newline", "multiple-newlines"])("accepts %s-only DropInPaths output", (mode) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: mode, FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/unexpected systemd drop-in/i);
    const inventory = readdirSync(fixture.logDir).find((entry) => entry.startsWith("systemd-inventory-"));
    expect(inventory).toBeDefined();
    for (const unit of units) {
      const stem = unit.replace(/\.service$/, "");
      expect(readFileSync(join(fixture.logDir, inventory!, `${stem}.drop-in-paths`), "utf8")).toBe(
        mode === "empty" ? "" : mode === "newline" ? "\n" : "\n\n\n",
      );
    }
  });

  it.each(["reset", "single", "all", "dual", "legacy", "directive", "environment", "unknown", "name", "filename", "duplicate", "header", "symlink", "writable", "world-writable"])("validates provider credential drop-in contract: %s", (mode) => {
    const root = createFixture().root;
    const file = join(root, "provider-api-keys.conf");
    const bindings = ["CODEX_API_KEY:codex", "ANTHROPIC_API_KEY:claude", "GEMINI_API_KEY:antigravity", "XAI_API_KEY:grok", "CURSOR_API_KEY:cursor", "OPENROUTER_API_KEY:opencode"].map((pair) => {
      const [key, provider] = pair.split(":");
      return `LoadCredentialEncrypted=${key}:/var/lib/agent-bridge/credentials/provider-api-key-${provider}.cred`;
    });
    const lines = ["# owner managed", "", "[Service]", "LoadCredentialEncrypted="];
    if (["single", "dual", "duplicate"].includes(mode)) lines.push(bindings[5]);
    if (mode === "all") lines.push(...bindings);
    if (["dual", "legacy"].includes(mode)) lines.push("EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/opencode.env");
    if (mode === "directive") lines.push("ExecStart=/bin/false");
    if (mode === "environment") lines.push("Environment=SECRET=override");
    if (mode === "name") lines.push("LoadCredentialEncrypted=OTHER_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-opencode.cred");
    if (mode === "filename") lines.push("LoadCredentialEncrypted=OPENROUTER_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-codex.cred");
    if (mode === "unknown") lines.push("LoadCredentialEncrypted=OPENROUTER_API_KEY:/tmp/key.cred");
    if (mode === "duplicate") lines.push(bindings[5]);
    if (mode === "header") lines.splice(2, 1);
    writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
    if (mode === "writable") chmodSync(file, 0o660);
    if (mode === "world-writable") chmodSync(file, 0o606);
    if (mode === "symlink") { renameSync(file, `${file}.real`); symlinkSync(`${file}.real`, file); }
    const source = readFileSync(helperPath, "utf8");
    const definition = (name: string) => source.slice(source.indexOf(`${name}() {`), source.indexOf("\n}", source.indexOf(`${name}() {`)) + 2);
    const result = spawnSync("bash", ["-c", `set -e; secure_owner_uid=$(id -u); die() { exit 1; }; ${definition("validate_secure_path")}\n${definition("provider_api_keys_drop_in_is_supported")}\nprovider_api_keys_drop_in_is_supported "$1"`, "bash", file], { encoding: "utf8" });
    expect(result.status).toBe(["reset", "single", "all", "dual", "legacy"].includes(mode) ? 0 : 1);
  });

  it.each(["reset", "single", "all", "dual", "legacy"])("admits validated %s credentials on both supported units", (mode) => {
    const fixture = createFixture();
    const source = readFileSync(helperPath, "utf8");
    const definition = (name: string) => source.slice(source.indexOf(`${name}() {`), source.indexOf("\n}", source.indexOf(`${name}() {`)) + 2);
    for (const unit of ["agent-bridge-bot.service", "agent-bridge-outward-capacity.service"]) {
      const dir = join(fixture.root, "systemd", `${unit}.d`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "provider-api-keys.conf");
      const providers = mode === "all" ? ["codex", "claude", "antigravity", "grok", "cursor", "opencode"] : ["opencode"];
      const keys = ["CODEX_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "CURSOR_API_KEY", "OPENROUTER_API_KEY"];
      const names = ["codex", "claude", "antigravity", "grok", "cursor", "opencode"];
      const lines = ["[Service]", "LoadCredentialEncrypted="];
      if (!["reset", "legacy"].includes(mode)) lines.push(...providers.map((provider) => `LoadCredentialEncrypted=${keys[names.indexOf(provider)]}:/var/lib/agent-bridge/credentials/provider-api-key-${provider}.cred`));
      if (["dual", "legacy"].includes(mode)) lines.push("EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/opencode.env");
      writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
      const paths = unit === "agent-bridge-bot.service" ? `${dir}/owner-notification.conf ${file}` : file;
      const actualEnv = "base" + (["dual", "legacy"].includes(mode) ? "\n/var/lib/agent-bridge/provider-api-keys/opencode.env (ignore_errors=yes)" : "");
      const script = `set -e; secure_owner_uid=$(id -u); systemd_unit_dir="$1/systemd"; defaults_dir="$1/defaults"; die() { exit 1; }; ${["validate_secure_path", "provider_api_keys_drop_in_is_supported", "environment_files_are_supported", "drop_in_paths_are_supported"].map(definition).join("\n")}\ndrop_in_paths_are_supported "$2" "$3"; environment_files_are_supported "$4" base "$2"`;
      const result = spawnSync("bash", ["-c", script, "bash", fixture.root, unit, paths, actualEnv], { encoding: "utf8" });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const extra = spawnSync("bash", ["-c", script, "bash", fixture.root, unit, `${paths} ${dir}/override.conf`, actualEnv], { encoding: "utf8" });
      expect(extra.status).toBe(1);
    }
  });

  it("accepts only the Platform-owned bot drop-in pair", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed", FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/unexpected systemd drop-in/i);
  });

  it.each(["provider-legacy", "provider-opencode", "provider-extra"])("validates the exact provider-key EnvironmentFiles inventory (%s)", (mode) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    writeFileSync(join(fixture.root, "systemd", "agent-bridge-bot.service.d", "provider-api-keys.conf"), "[Service]\n" + ["codex", "claude", "antigravity", "grok", "cursor", ...(mode === "provider-legacy" ? [] : ["opencode"])].map((provider) => `EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/${provider}.env`).join("\n") + "\n", { mode: 0o600 });
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed", FAKE_ENVIRONMENT_FILES_MODE: mode, FAKE_FAIL_PHASE: "inspect" });
    const output = result.stdout + "\n" + result.stderr;
    if (mode === "provider-extra") {
      expect(output).toMatch(/EnvironmentFiles mismatch/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
    } else {
      expect(output).not.toMatch(/EnvironmentFiles mismatch/i);
      expect(readFileSync(fixture.actionLog, "utf8")).toContain(" inspect --evidence -");
    }
  });

  it("accepts the exact Platform-managed soul drop-in with the fixed notification and provider drop-ins", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const dropInDir = join(fixture.root, "systemd", "agent-bridge-bot.service.d");
    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(join(dropInDir, "agent-bridge-soul.conf"), [
      "[Unit]",
      "# Managed by Agent Bridge Platform prompt configuration v1.",
      "[Service]",
      "Environment=AGENT_BRIDGE_SOUL_PATH=/etc/agent-bridge/prompt/SOUL.md",
      "Environment=AGENT_BRIDGE_SOUL_MODE=full",
      "",
    ].join("\n"), { mode: 0o644 });

    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed-with-soul", FAKE_FAIL_PHASE: "inspect" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/unexpected systemd drop-in/i);
    expect(readFileSync(fixture.actionLog, "utf8")).toContain(" inspect --evidence -");
  });

  it("rejects a Platform soul drop-in that adds any unreviewed systemd configuration", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const dropInDir = join(fixture.root, "systemd", "agent-bridge-bot.service.d");
    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(join(dropInDir, "agent-bridge-soul.conf"), [
      "[Service]",
      "Environment=AGENT_BRIDGE_SOUL_PATH=/etc/agent-bridge/prompt/SOUL.md",
      "ExecStart=/bin/false",
      "",
    ].join("\n"), { mode: 0o644 });

    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed-with-soul" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/unexpected systemd drop-in/i);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it("rejects a reordered managed bot drop-in pair before stopping services", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed-reordered" });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/unexpected systemd drop-in/i);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it("resolves the release environment file for the active pointer", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    writeFileSync(join(fixture.envDir, "agent-bridge-shared"), `DB_PATH=${fixture.dbPaths[0]}\nBRIDGE_CURRENT_RELEASE_DIR=${join(fixture.root, "wrong-current")}\n`, { mode: 0o600 });
    const result = runRollout(fixture, "inspect");
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/active release pointer mismatch/i);
  });

  it("captures cat, FragmentPath, DropInPaths and EnvironmentFiles evidence for every allowlisted unit", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    const inventory = readdirSync(fixture.logDir).find((entry) => entry.startsWith("systemd-inventory-"));
    expect(inventory).toBeDefined();
    for (const unit of units) {
      const stem = unit.replace(/\.service$/, "");
      expect(readFileSync(join(fixture.logDir, inventory!, `${stem}.cat`), "utf8")).toContain("EnvironmentFile");
      expect(readFileSync(join(fixture.logDir, inventory!, `${stem}.fragment-path`), "utf8")).toContain("systemd");
      expect(existsSync(join(fixture.logDir, inventory!, `${stem}.drop-in-paths`))).toBe(true);
      expect(existsSync(join(fixture.logDir, inventory!, `${stem}.environment-files`))).toBe(true);
    }
  }, 15_000);

  it("captures inventory only for the configured unit on a single-service host, not the full compiled allowlist", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useMinimalInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    const actionLogContent = readFileSync(fixture.actionLog, "utf8");
    expect(actionLogContent).toContain(`systemctl:cat ${units[0]}`);
    for (const unallowedUnit of units.slice(1)) {
      expect(actionLogContent).not.toContain(`systemctl:cat ${unallowedUnit}`);
    }
  }, 15_000);

  it("rolls out the legacy Farstax bot unit as the interactive database owner", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const legacyUnit = "agent-bridge-bot.service";
    const legacyDefaults = join(fixture.envDir, "agent-bridge-bot");
    writeFileSync(legacyDefaults, `DB_PATH=${fixture.dbPaths[3]}\n`, { mode: 0o600 });
    mkdirSync(join(fixture.cgroupRoot, "agent-bridge-test", legacyUnit), { recursive: true });
    writeFileSync(join(fixture.cgroupRoot, "agent-bridge-test", legacyUnit, "cgroup.procs"), "");
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      `unit=${legacyUnit}`,
      `database=${fixture.dbPaths[3]}`,
    ]);
    writeFileSync(fixture.stateFile, `${legacyUnit}\n`);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(actions(fixture)).toContain(`systemctl:stop ${legacyUnit}`);
    expect(readFileSync(fixture.stateFile, "utf8")).toContain(legacyUnit);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const postStart = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
    expect(postStart.databases).toEqual([
      expect.objectContaining({
        path: fixture.dbPaths[3],
        role: "interactive",
        resolvingUnits: [legacyUnit],
      }),
    ]);
  }, 15_000);

  it.each([false, true])("converges protected native authority without projecting it into Desk or the worker (rollback=%s)", (rollback) => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", "agent-bridge-bot.service");
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(join(cgroup, "cgroup.procs"), "");
    const actor = join(fixture.envDir, "agent-bridge-native-actors");
    const shared = join(fixture.envDir, "agent-bridge-shared");
    const bot = join(fixture.envDir, "agent-bridge-bot");
    writeFileSync(actor, "TELEGRAM_ALLOWED_USER_IDS=12345,12346\n", { mode: 0o644 });
    writeFileSync(shared, "BRIDGE_TELEGRAM_ACTOR_FILES=" + actor + "\nBRIDGE_PROVIDER_LOCK=claude\n", { mode: 0o600 });
    const fragment = join(fixture.root, "systemd", "agent-bridge-bot.service");
    mkdirSync(dirname(fragment), { recursive: true });
    const unit = "User=rollout-test\nEnvironmentFile=/etc/default/agent-bridge-bot\nEnvironmentFile=-/etc/default/agent-bridge-native-actors\n";
    writeFileSync(fragment, unit, { mode: 0o644 });
    const result = runRollout(fixture, rollback ? "cleanup-timer" : undefined, undefined, {
      AGENT_BRIDGE_DEPLOYER_MODE: "1",
      AGENT_BRIDGE_DEPLOY_ARTIFACT_SHA256: "b".repeat(64),
      AGENT_BRIDGE_DEPLOY_ENVIRONMENT: "production-content-crawler",
      AGENT_BRIDGE_DEPLOY_APPROVAL_REFERENCE: "test-protected-upgrade",
    });
    const output = result.stdout + "\n" + result.stderr;
    if (rollback) {
      expect(result.status, output).not.toBe(0);
      expect(output).toContain("FAILED_RESTORED");
    } else expect(result.status, output).toBe(0);
    expect(readlinkSync(currentPointer)).toBe(rollback ? fixture.previousCommit : fixture.expectedCommit);
    expect(readFileSync(shared, "utf8").includes("BRIDGE_TELEGRAM_ACTOR_FILES=" + actor)).toBe(rollback);
    expect(readFileSync(bot, "utf8").includes("BRIDGE_TELEGRAM_ACTOR_FILES=" + actor)).toBe(!rollback);
    expect(readFileSync(shared, "utf8")).toContain("BRIDGE_PROVIDER_LOCK=claude");
    expect(readFileSync(fragment, "utf8")).toBe(unit);
    const env = { ...parseEnv(readFileSync(shared, "utf8")), ...parseEnv(readFileSync(bot, "utf8")) };
    expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12345", "12346"]);
    writeFileSync(actor, "TELEGRAM_ALLOWED_USER_IDS=12346\n");
    expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12346"]);
  });

  it("contains the legacy auxiliary worker alongside the bot before backing up its shared DB", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const worker = "agent-bridge-outward-capacity.service";
    const unitPath = join(fixture.root, "systemd", worker);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(unitPath, "# Managed by Agent Bridge outward-capacity host component\n", { mode: 0o644 });
    for (const unit of ["agent-bridge-bot.service", worker]) {
      const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", unit);
      mkdirSync(cgroup, { recursive: true });
      writeFileSync(join(cgroup, "cgroup.procs"), "");
    }
    writeFileSync(fixture.stateFile, `agent-bridge-bot.service\n${worker}\n`);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(actions(fixture)).toContain(`systemctl:stop agent-bridge-bot.service ${worker}`);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const evidence = JSON.parse(readFileSync(join(artifacts, "containment-evidence.json"), "utf8"));
    expect(evidence.units.map((entry: { unit: string }) => entry.unit)).toContain(worker);
    // The worker shares the bot DB; it must not create a second database role.
    const postStart = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
    expect(postStart.databases).toHaveLength(1);
    expect(postStart.databases[0].role).toBe("interactive");
  }, 15_000);

  it("treats the fresh outward worker and interactive bot as one interactive database role", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const interactive = "agent-bridge-interactive.service";
    const worker = "agent-bridge-outward-capacity.service";
    writeFileSync(join(fixture.envDir, "agent-bridge-outward-capacity"),
      `DB_PATH=${fixture.dbPaths[3]}\n`, { mode: 0o600 });
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      `unit=${interactive}`, `unit=${worker}`, `database=${fixture.dbPaths[3]}`,
    ]);
    for (const unit of [interactive, worker]) {
      const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", unit);
      mkdirSync(cgroup, { recursive: true });
      writeFileSync(join(cgroup, "cgroup.procs"), "");
    }
    writeFileSync(fixture.stateFile, `${interactive}\n${worker}\n`);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const postStart = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
    expect(postStart.databases).toEqual([
      expect.objectContaining({
        path: fixture.dbPaths[3], role: "interactive",
        resolvingUnits: expect.arrayContaining([interactive, worker]),
      }),
    ]);
  }, 15_000);

  it("rejects an outward worker pointed at a different DB before containment", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const interactive = "agent-bridge-interactive.service";
    const worker = "agent-bridge-outward-capacity.service";
    writeFileSync(join(fixture.envDir, "agent-bridge-outward-capacity"),
      `DB_PATH=${fixture.dbPaths[0]}\n`, { mode: 0o600 });
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      `unit=${interactive}`, `unit=${worker}`, `database=${fixture.dbPaths[3]}`,
    ]);
    writeFileSync(fixture.stateFile, `${interactive}\n${worker}\n`);

    const result = runRollout(fixture);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("outward worker must share the selected interactive database");
    expect(actions(fixture)).not.toContain("systemctl:stop");
  }, 15_000);

  it("captures inventory for every configured unit when multiple units are selected", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    const actionLogContent = readFileSync(fixture.actionLog, "utf8");
    for (const unit of units) {
      expect(actionLogContent).toContain(`systemctl:cat ${unit}`);
    }
  }, 15_000);

  it("fails closed before stopping services when a configured unit's systemd inventory cannot be captured", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useMinimalInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_UNCAPTURABLE_UNIT: units[0] });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/systemd unit cannot be captured/i);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  }, 15_000);

  it("converges a missing sentinel recovery helper from the immutable release before rollout", () => {
    const fixture = createFixture();
    const { releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const installedHelper = join(fixture.root, "bin", "rollout-sentinel-clear");
    rmSync(installedHelper, { force: true });

    const result = runRollout(fixture);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toContain(`sentinel-clear helper converged path=${installedHelper}`);
    expect(existsSync(installedHelper)).toBe(true);
    expect(sha256(installedHelper)).toBe(sha256(join(releaseDir, "scripts", "rollout-sentinel-clear.sh")));
    expect(statSync(installedHelper).mode & 0o777).toBe(0o750);
  }, 15_000);

  it("prunes only an unreferenced immutable release before host-component admission", () => {
    const fixture = createFixture();
    const { releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const obsoleteCommit = "f".repeat(40);
    const obsoleteDir = join(dirname(releaseDir), obsoleteCommit);
    execFileSync("cp", ["-a", releaseDir, obsoleteDir]);
    execFileSync("chmod", ["-R", "u+w", obsoleteDir]);
    writeFileSync(join(obsoleteDir, "manifest.json"), JSON.stringify({ schema_version: 1, commit: obsoleteCommit, files: [] }));
    execFileSync("chmod", ["-R", "a-w", obsoleteDir]);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(obsoleteDir)).toBe(false);
    expect(existsSync(join(dirname(releaseDir), fixture.previousCommit))).toBe(true);
    expect(existsSync(releaseDir)).toBe(true);
    expect(`${result.stdout}\n${result.stderr}`).toContain(`immutable release retention pruned=1 retained_active=${fixture.previousCommit} retained_target=${fixture.expectedCommit}`);
  }, 15_000);

  it("reclaims superseded releases whose host-component receipts outlived their rollout (#1100)", () => {
    const fixture = createFixture();
    const { releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const releaseRoot = dirname(releaseDir);
    const receipts = join(releaseRoot, ".host-components-prepared");
    mkdirSync(receipts, { recursive: true });
    const obsoleteCommit = "f".repeat(40);
    const obsoleteDir = join(releaseRoot, obsoleteCommit);
    execFileSync("cp", ["-a", releaseDir, obsoleteDir]);
    execFileSync("chmod", ["-R", "u+w", obsoleteDir]);
    writeFileSync(join(obsoleteDir, "manifest.json"), JSON.stringify({ schema_version: 1, commit: obsoleteCommit, files: [] }));
    execFileSync("chmod", ["-R", "a-w", obsoleteDir]);
    for (const commit of [obsoleteCommit, fixture.previousCommit, fixture.expectedCommit]) {
      writeFileSync(join(receipts, `${commit}.json`), JSON.stringify({ commit, components: [], schema_version: 1 }));
    }
    const unrelated = join(receipts, "notes.txt");
    writeFileSync(unrelated, "kept\n");

    const result = runRollout(fixture);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(existsSync(obsoleteDir)).toBe(false);
    expect(existsSync(join(receipts, `${obsoleteCommit}.json`))).toBe(false);
    expect(existsSync(join(releaseRoot, fixture.previousCommit))).toBe(true);
    expect(existsSync(join(receipts, `${fixture.previousCommit}.json`))).toBe(true);
    expect(existsSync(join(releaseRoot, fixture.expectedCommit))).toBe(true);
    expect(existsSync(join(receipts, `${fixture.expectedCommit}.json`))).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(output).toContain("host component receipt retirement retired=1");
    expect(output).toContain(`immutable release retention pruned=1 retained_active=${fixture.previousCommit} retained_target=${fixture.expectedCommit}`);
  }, 15_000);

  it("retires the legacy health service/database and migrates its generic capabilities after target acceptance", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    writeFileSync(healthDefaults, [
      `HEALTH_DB_PATH=${fixture.dbPaths[2]}`,
      "HEALTH_CONTENT_CRAWLER_ENABLED=1",
      "HEALTH_CONTENT_CRAWLER_SCRIPT=/srv/content-crawler/health_check.py",
      "BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock",
      "BRIDGE_RUN_INGRESS_TOKEN=fixture-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(fixture.dbPaths[2])).toBe(false);
    expect(existsSync(healthDefaults)).toBe(false);
    // The obsolete role must still exist when its exact fence token is released.
    const retirementEvents = actions(fixture);
    expect(retirementEvents.indexOf("scripts/idle-maintenance.ts release")).toBeGreaterThan(-1);
    expect(retirementEvents.indexOf("systemctl:disable agent-bridge-health.service"))
      .toBeGreaterThan(retirementEvents.indexOf("scripts/idle-maintenance.ts release"));
    expect(readFileSync(fixture.stateFile, "utf8")).not.toContain("agent-bridge-health.service");
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("unit=agent-bridge-health.service");
    expect(config).not.toContain(`database=${fixture.dbPaths[2]}`);
    const interactive = readFileSync(join(fixture.envDir, "agent-bridge-interactive"), "utf8");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_TOKEN=fixture-secret");
    const sensorPath = join(fixture.root, "etc", "agent-bridge", "sensors.json");
    expect(interactive).toContain(`AGENT_BRIDGE_SENSOR_CONFIG=${sensorPath}`);
    const sensors = JSON.parse(readFileSync(sensorPath, "utf8"));
    const sensorStat = statSync(sensorPath);
    expect(sensorStat.mode & 0o777).toBe(0o644);
    expect(statSync(dirname(sensorPath)).mode & 0o777).toBe(0o750);
    expect(sensors.external).toEqual([expect.objectContaining({
      id: "content-crawler",
      label: "Content Crawler health",
      command: expect.stringContaining("/content-crawler/venv/bin/python3"),
      args: ["/srv/content-crawler/health_check.py"],
    })]);
  }, 15_000);

  it("converges stale health inventory when the retired unit and database are already absent", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    const staleHealthDb = join(fixture.root, "runtime", "agent-bridge", "health", "health.sqlite");
    rewriteConfig(fixture, (lines) => lines
      .map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line)
      .map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${staleHealthDb}` : line));
    rmSync(fixture.dbPaths[2], { force: true });
    rmSync(join(fixture.envDir, "agent-bridge-health"), { force: true });
    writeFileSync(fixture.stateFile, `${units.filter((unit) => unit !== "agent-bridge-health.service").join("\n")}\n`);

    const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toMatch(/retired health unit is already absent/i);
    expect(output).toMatch(/persisted converged rollout inventory/i);
    expect(actions(fixture)).not.toMatch(/systemctl:reset-failed .*agent-bridge-health\.service/);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("unit=agent-bridge-health.service");
    expect(config).not.toContain(`database=${staleHealthDb}`);
  }, 15_000);

  it("backs up and retires a surviving health database when the retired unit is already absent", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    const staleHealthDb = join(fixture.root, "runtime", "agent-bridge", "health", "health.sqlite");
    mkdirSync(dirname(staleHealthDb), { recursive: true });
    renameSync(fixture.dbPaths[2], staleHealthDb);
    rewriteConfig(fixture, (lines) => lines
      .map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line)
      .map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${staleHealthDb}` : line));
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    writeFileSync(healthDefaults, [
      `HEALTH_DB_PATH=${staleHealthDb}`,
      "HEALTH_CONTENT_CRAWLER_ENABLED=1",
      "HEALTH_CONTENT_CRAWLER_SCRIPT=/srv/content-crawler/health_check.py",
      "BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock",
      "BRIDGE_RUN_INGRESS_TOKEN=fixture-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(fixture.stateFile, `${units.filter((unit) => unit !== "agent-bridge-health.service").join("\n")}\n`);

    const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toMatch(/retired health database remains; backing it up before retirement/i);
    expect(actions(fixture)).toContain(`root: backup --preserve=all --no-dereference -- ${staleHealthDb}`);
    expect(existsSync(staleHealthDb)).toBe(false);
    expect(existsSync(healthDefaults)).toBe(false);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("unit=agent-bridge-health.service");
    expect(config).not.toContain(`database=${staleHealthDb}`);
    const interactive = readFileSync(join(fixture.envDir, "agent-bridge-interactive"), "utf8");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_TOKEN=fixture-secret");
    expect(existsSync(join(fixture.root, "etc", "agent-bridge", "sensors.json"))).toBe(true);
  }, 20_000);

  it("backs up and retires a surviving legacy health database when the configured target is already absent", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    const staleHealthTarget = join(fixture.root, "runtime", "agent-bridge", "health", "health.sqlite");
    const legacyHealthDb = join(fixture.root, "legacy-health", "health.sqlite");
    mkdirSync(dirname(legacyHealthDb), { recursive: true });
    renameSync(fixture.dbPaths[2], legacyHealthDb);
    rewriteConfig(fixture, (lines) => [
      ...lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line)
        .map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${staleHealthTarget}` : line),
      `legacy_database=${legacyHealthDb}`,
    ]);
    rmSync(join(fixture.envDir, "agent-bridge-health"), { force: true });
    writeFileSync(fixture.stateFile, `${units.filter((unit) => unit !== "agent-bridge-health.service").join("\n")}\n`);

    const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toContain(`retired health database remains; backing it up before retirement path=${legacyHealthDb}`);
    expect(actions(fixture)).toContain(`root: backup --preserve=all --no-dereference -- ${legacyHealthDb}`);
    expect(existsSync(legacyHealthDb)).toBe(false);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain(`database=${staleHealthTarget}`);
    expect(config).not.toContain(`legacy_database=${legacyHealthDb}`);
    expect(config).not.toContain("unit=agent-bridge-health.service");
  }, 20_000);

  it("runs a true second release rollout without re-entering health retirement", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const first = runRollout(fixture, undefined, undefined, { AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20260919T000000Z" });
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    const disablesAfterFirst = actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0;
    expect(disablesAfterFirst).toBe(1);

    execFileSync("git", ["-C", fixture.project, "config", "user.email", "rollout-test@example.invalid"]);
    execFileSync("git", ["-C", fixture.project, "config", "user.name", "Rollout Test"]);
    execFileSync("git", ["-C", fixture.project, "commit", "--allow-empty", "-m", "second sensor release"], { stdio: "ignore" });
    const secondCommit = execFileSync("git", ["-C", fixture.project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const releaseRoot = dirname(currentPointer);
    const firstRelease = join(releaseRoot, fixture.expectedCommit);
    const secondRelease = join(releaseRoot, secondCommit);
    execFileSync("cp", ["-a", firstRelease, secondRelease]);
    execFileSync("chmod", ["-R", "u+w", secondRelease]);
    const manifestPath = join(secondRelease, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.commit = secondCommit;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    execFileSync("chmod", ["-R", "a-w", secondRelease]);
    writeFileSync(join(releaseRoot, `.${secondCommit}.staging-provenance.json`), JSON.stringify({
      schema_version: 1,
      commit: secondCommit,
      archive_sha256: "b".repeat(64),
      release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")),
    }) + "\n", { mode: 0o444 });
    fixture.expectedCommit = secondCommit;

    const second = runRollout(fixture, undefined, undefined, { AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20260919T000001Z" });
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0).toBe(1);
    expect(readlinkSync(currentPointer)).toBe(secondCommit);
    expect(readFileSync(fixture.configFile, "utf8")).not.toContain("agent-bridge-health.service");
  }, 60_000);

  it("fails deployment if the retired health service cannot be disabled", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_HEALTH_DISABLE: "1" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/failed to disable retired health service/i);
    expect(existsSync(fixture.dbPaths[2])).toBe(true);
    expect(existsSync(join(fixture.envDir, "agent-bridge-health"))).toBe(true);
    expect(actions(fixture)).toContain("systemctl:disable agent-bridge-health.service");
  }, 15_000);

  it("keeps the newly accepted release running when post-acceptance health unit retirement fails (#1008)", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_HEALTH_RESET_FAILED: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    // The release itself (activation, service start, acceptance validation)
    // already succeeded before the orphaned health-unit cleanup failed —
    // that trailing, unrelated failure must not tear down an already-healthy,
    // already-accepted release.
    expect(output).toMatch(/failed to clear retired health service failed state/i);
    expect(output).not.toMatch(/STOPPED_PRESERVED/);
    expect(output).not.toMatch(/containing services/i);
    expect(readlinkSync(currentPointer)).toBe(fixture.expectedCommit);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n").filter(Boolean).sort())
      .toEqual(units.filter((unit) => unit !== "agent-bridge-health.service").sort());
  }, 15_000);

  it("does not mislabel a post-completion ledger failure as health unit retirement failure (#1008 review)", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_COMPLETE_LEDGER: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    // Health unit retirement already succeeded by this point (`completed`
    // is only set after it returns) — a failure writing the completion
    // ledger afterward is a distinct problem and must not be reported as,
    // or treated with the leniency of, the health-retirement case.
    expect(result.status).not.toBe(0);
    expect(output).not.toMatch(/ACCEPTED_HEALTH_RETIREMENT_FAILED/);
    expect(output).not.toMatch(/retired health-unit cleanup failed/);
  }, 15_000);

  describe("orphaned legacy health unit", () => {
    it("retires a restarting canonical health unit that inventory no longer lists", () => {
      const fixture = createFixture();
      const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);
      const healthDefaults = join(fixture.envDir, "agent-bridge-health");

      const first = runRollout(fixture, undefined, undefined, {
        FAKE_HEALTH_RESTART_LOOP: "1",
        AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20261013T000000Z",
      });
      const output = `${first.stdout}\n${first.stderr}`;

      expect(first.status, output).toBe(0);
      expect(output).toMatch(/adopting orphaned canonical health unit/i);
      expect(existsSync(unitPath)).toBe(false);
      expect(existsSync(healthDefaults)).toBe(false);
      expect(existsSync(fixture.dbPaths[2])).toBe(false);
      expect(readFileSync(fixture.stateFile, "utf8")).not.toContain("agent-bridge-health.service");
      const config = readFileSync(fixture.configFile, "utf8");
      expect(config).not.toContain("unit=agent-bridge-health.service");
      expect(config).not.toContain(`database=${fixture.dbPaths[2]}`);
      expect(actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0).toBe(1);
      expect(actions(fixture)).toMatch(/systemctl:reset-failed .*agent-bridge-health\.service/);
      expect(execFileSync("grep", ["-R", "phase=HEALTH_STATE_RETIRED", fixture.logDir], { encoding: "utf8" })).toContain("HEALTH_STATE_RETIRED");

      stageSuccessorRelease(fixture, currentPointer);
      const second = runRollout(fixture, undefined, undefined, {
        FAKE_HEALTH_RESTART_LOOP: "1",
        AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20261013T000001Z",
      });
      expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
      expect(actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0).toBe(1);
      expect(readlinkSync(currentPointer)).toBe(fixture.expectedCommit);
      expect(readFileSync(fixture.configFile, "utf8")).not.toContain("agent-bridge-health.service");
    }, 30_000);

    it("leaves an already-absent health unit and clean inventory as a no-op", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const healthDefaults = join(fixture.envDir, "agent-bridge-health");

      const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).toBe(0);
      expect(output).not.toMatch(/adopting orphaned canonical health unit/i);
      expect(actions(fixture)).not.toMatch(/systemctl:reset-failed .*agent-bridge-health\.service/);
      expect(actions(fixture)).not.toContain("systemctl:disable agent-bridge-health.service");
      expect(existsSync(join(fixture.root, "systemd", "agent-bridge-health.service"))).toBe(false);
      expect(existsSync(healthDefaults)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed on a noncanonical orphan fragment before stopping services", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture, undefined, undefined, { FAKE_FRAGMENT_MODE: "unexpected" });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/orphaned health unit FragmentPath/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed on an orphan drop-in before stopping services", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "path" });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/orphaned health unit has unexpected systemd drop-ins/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan ExecStart is not the retired health service", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture, [
        "User=rollout-test",
        "ExecStart=/usr/bin/node src/unrelated-service.ts",
        "",
      ].join("\n"));

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/ExecStart is not the retired Agent Bridge health service/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(readFileSync(unitPath, "utf8")).toContain("src/unrelated-service.ts");
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan unit owner does not match the runtime user", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture, [
        "User=not-the-runtime-user",
        "ExecStart=/usr/bin/node --import tsx src/index-health.ts",
        "",
      ].join("\n"));

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/owner does not match/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan unit file is a symlink", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = join(fixture.root, "systemd", "agent-bridge-health.service");
      mkdirSync(dirname(unitPath), { recursive: true });
      const target = join(fixture.root, "unexpected-health.service");
      writeFileSync(target, [
        "User=rollout-test",
        "ExecStart=/usr/bin/node --import tsx src/index-health.ts",
        "",
      ].join("\n"));
      symlinkSync(target, unitPath);

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/not a regular Agent Bridge unit file/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(lstatSync(unitPath).isSymbolicLink()).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan health database is shared with an active unit", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${fixture.dbPaths[0]}\n`, { mode: 0o600 });
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/still selected by an active unit/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[0])).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan health database is missing", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);
      rmSync(fixture.dbPaths[2], { force: true });

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/missing database/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
    }, 15_000);

    it("restores the previous release without resurrecting an orphaned health unit when migration fails", () => {
      const fixture = createFixture();
      const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture, "migrate", undefined, { FAKE_HEALTH_RESTART_LOOP: "1" });
      const output = `${result.stdout}\n${result.stderr}`;
      const starts = actions(fixture).split("\n").filter((line) => line.startsWith("systemctl:start "));

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/FAILED_RESTORED/);
      expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
      expect(existsSync(unitPath)).toBe(true);
      expect(readFileSync(unitPath, "utf8")).toContain("src/index-health.ts");
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
      expect(readFileSync(fixture.stateFile, "utf8")).not.toContain("agent-bridge-health.service");
      expect(starts.some((line) => line.includes("agent-bridge-health.service"))).toBe(false);
      expect(actions(fixture)).not.toContain("systemctl:disable agent-bridge-health.service");
    }, 20_000);
  });

  it("accepts the retired health table through preflight, stopped inspection, and previous-release recovery", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));
    const healthDb = new Database(fixture.dbPaths[2]);
    healthDb.exec("CREATE TABLE health_plugin_reports(id INTEGER PRIMARY KEY, payload TEXT)");
    healthDb.close();

    const result = runRollout(fixture, "backup");
    const output = `${result.stdout}\n${result.stderr}`;
    const actionLog = actions(fixture);
    const inspectCalls = actionLog.split("\n").filter((line) => line.startsWith("runuser:") && line.includes(" inspect "));
    const checkpointCalls = actionLog.split("\n").filter((line) => line.startsWith("runuser:") && line.includes(" checkpoint "));

    expect(result.status).not.toBe(0);
    expect(output).toMatch(/STATE: PRE_BACKUP_RECOVERED/);
    expect(output).toMatch(/previous release services running and recovery health verified/);
    expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n")).toEqual(units);
    expect(inspectCalls).toHaveLength(4);
    expect(inspectCalls.every((line) => line.includes("--allow-retired-health"))).toBe(true);
    expect(checkpointCalls).toHaveLength(1);
    expect(checkpointCalls.every((line) => line.includes("--allow-retired-health"))).toBe(true);
    expect(actionLog).toContain("--converge-active-host-components");
    expect(actionLog).toContain(`--expected-commit ${fixture.previousCommit} --prepare-host-components`);
  }, 15_000);

  it("restores legacy health state when retirement fails before target acceptance", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    const originalDefaults = [
      `HEALTH_DB_PATH=${fixture.dbPaths[2]}`,
      "HEALTH_CONTENT_CRAWLER_ENABLED=1",
      "HEALTH_CONTENT_CRAWLER_SCRIPT=/srv/content-crawler/health_check.py",
      "BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock",
      "BRIDGE_RUN_INGRESS_TOKEN=fixture-secret",
      "",
    ].join("\n");
    writeFileSync(healthDefaults, originalDefaults, { mode: 0o600 });
    const beforeDb = sha256(fixture.dbPaths[2]);
    const beforeConfig = readFileSync(fixture.configFile, "utf8");

    const result = runRollout(fixture, "migrate");

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/FAILED_RESTORED/);
    expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
    expect(sha256(fixture.dbPaths[2])).toBe(beforeDb);
    expect(readFileSync(healthDefaults, "utf8")).toBe(originalDefaults);
    expect(readFileSync(fixture.configFile, "utf8")).toBe(beforeConfig);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n")).toEqual(units);
  }, 15_000);

  it("retires a legacy health database in place instead of relocating it into the removed target", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => {
      const target = join(dirname(fixture.dbPaths[2]), "retired-health-target.sqlite");
      return [
        ...lines.map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${target}` : line)
          .map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line),
        `legacy_database=${fixture.dbPaths[2]}`,
      ];
    });
    const target = join(dirname(fixture.dbPaths[2]), "retired-health-target.sqlite");
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    writeFileSync(healthDefaults, `HEALTH_DB_PATH=${target}\n`, { mode: 0o600 });

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(fixture.dbPaths[2])).toBe(false);
    expect(existsSync(target)).toBe(false);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("legacy_database=");
    expect(config).not.toContain(`database=${target}`);
  }, 15_000);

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

  it("activates the immutable release, records evidence and installs its cleanup timer", () => {
    const fixture = createFixture();
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);

    const result = runRollout(fixture);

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

  it("restores the verified databases and previous release after a pre-start migration failure", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const before = fixture.dbPaths.map(sha256);

    const result = runRollout(fixture, "migrate");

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
    const result = runRollout(fixture, undefined, "failed-empty-stop-error");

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
