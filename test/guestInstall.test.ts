import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const installer = resolve("scripts/agent-bridge-guest-install.py");

describe("small guest installer command boundary", () => {
  it.each([["--help"], ["-h"], ["install", "--help"], ["recover", "-h"], ["status", "--help"]])(
    "provides help without credentials or touching the filesystem: %s", (...args) => {
      const cwd = mkdtempSync(join(tmpdir(), "guest-install-help-"));
      try {
        const result = spawnSync("python3", ["-I", "-B", installer, ...args], {
          cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd }, encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("usage:");
        expect(result.stdout).toContain("agent-bridge-guest-install");
        expect(readdirSync(cwd)).toEqual([]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});

describe("guest transaction crash boundaries with temporary files and real SQLite", () => {
  it.each([
    "normal", "legacy_normal", "legacy_health_failure", "health_failure", "migration_failure",
    "legacy_fence", "racing_fence", "holder", "same_version", "recover_while_locked", "recover_locked_pending",
    "kill_publish:draining", "kill_stop", "kill_contain", "kill_publish:contained",
    "kill_run_db:checkpoint", "kill_backup", "kill_publish:backed_up", "kill_run_db:migrate",
    "kill_run_db:arm", "kill_run_db:reconcile", "kill_run_db:validate", "kill_activate", "kill_publish:verifying",
    "kill_unfence", "kill_start_units", "kill_health", "kill_probe", "kill_publish:accepted",
    "double_recovery", "two_failed_upgrades", "unknown_containment",
    "database_metadata", "database_metadata_unknown", "database_metadata_symlink", "database_metadata_public", "dropin_idempotent",
    "stage_env_defaults", "environment_no_clobber",
    "root_writable", "root_symlink", "root_secure_leaf", "root_unsafe_leaf",
    "root_missing_000", "root_missing_077", "root_missing_acl", "root_capacity_refused",
    "root_old_helper_missing", "root_old_helper_existing",
    "nonempty_wal", "unsafe_wal", "hardlink_wal", "unfenced_wal", "backup_reason",
    "legacy_env_success", "legacy_env_health_failure", "legacy_env_refused", "legacy_env_invalid", "legacy_env_kill_activate",
  ])("preserves the previous data unless accepted: %s", (scenario) => {
    const result = spawnSync("python3", ["-I", "-B", resolve("test/support/guestInstallFixture.py"), installer, scenario], {
      encoding: "utf8", timeout: 30_000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("verified " + scenario);
  }, 40_000);
});

// Actual existing native SQLite checkpoint/backup owners; never point a root
// invocation at the production profile from a synthetic test.
it.skipIf(process.getuid?.() === 0)("clears proven stale checkpoint sidecars before the real backup owner", () => {
  const result = spawnSync("python3", ["-I", "-B", resolve("test/support/guestInstallFixture.py"), installer, "actual_checkpoint_backup"], {
    encoding: "utf8", timeout: 30_000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("verified actual_checkpoint_backup");
}, 40_000);
