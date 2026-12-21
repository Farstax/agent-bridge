import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getSharedSkillsHomeDir,
  hashDirectory,
  installSkillGlobal,
  listLocalCatalog,
  resolveSkillPaths,
  uninstallSkillGlobal,
  verifySkillGlobal,
} from "../src/skills.js";

const tempHomes: string[] = [];
const retiredRiskStrategyAlias = "risk-based-test-strategy";

function makeHome(): string {
  const home = join(tmpdir(), `agent-bridge-skills-${process.pid}-${tempHomes.length}`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  tempHomes.push(home);
  return home;
}

function writeSkill(repoRoot: string, name: string, description: string): string {
  const skillDir = join(repoRoot, "skills", name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
  return skillDir;
}

afterEach(() => {
  for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("shared skills catalog", () => {
  it("uses supported bounded flags for the pinned Playwright MCP setup", () => {
    const instructions = readFileSync(join(process.cwd(), "skills", "manage-mcp", "SKILL.md"), "utf8");

    // Playwright MCP 0.0.79 has action/navigation/settle timeouts, but no
    // --idle-timeout option. An unknown option makes its stdio server exit.
    expect(instructions).not.toMatch(/--idle-timeout\b/);
    expect(instructions).toContain("--timeout-action 10000");
    expect(instructions).toContain("--timeout-navigation 30000");
    expect(instructions).toContain("--isolated");
  });

  it("keeps sandbox cleanup portable and bound to verified Git ownership", () => {
    const skill = readFileSync("skills/git-sandbox/SKILL.md", "utf8");
    expect(listLocalCatalog().map((entry) => entry.name)).toContain("git-sandbox");
    // The old executable recipe required gh and switched to a branch
    // already checked out by the primary worktree. Neither is portable.
    expect(skill).not.toMatch(/gh pr (?:create|merge)|git checkout main/);
    expect(skill).toContain('git -C "$primary" worktree remove "$worktree"');
    expect(skill).toContain('git -C "$primary" update-ref -d "refs/heads/$branch" "$verified_tip"');
    expect(skill).toContain("merged PR's head equals that tip");
    expect(skill).toContain("merge commit is reachable");
    expect(skill).toContain("Unlink only an identified untracked disposable dependency symlink itself, never its target");
    expect(skill).toContain("Do not link temporary worktrees to each other");
    expect(skill).toContain("closed-unmerged");
    expect(skill).toContain("report its path, exact blocker");
  });

  it("lists the consolidated SDLC skills without the retired compatibility alias", () => {
    const names = listLocalCatalog().map((entry) => entry.name);
    expect(names).toContain("requirements-to-acceptance");
    expect(names).toContain("red-green-refactor-tdd");
    expect(names).toContain("release-readiness-review");
    expect(names).toContain("workstream-delegation");
    expect(names).toContain("delivery-directives");
    expect(names).not.toContain(retiredRiskStrategyAlias);
  });

  it("accepts a standards-compatible SKILL.md without skill.json", () => {
    const repoRoot = makeHome();
    const skillDir = writeSkill(repoRoot, "portable-skill", "Portable skill used for compatibility testing.");

    expect(listLocalCatalog(repoRoot)).toEqual([{
      name: "portable-skill",
      description: "Portable skill used for compatibility testing.",
      path: skillDir,
    }]);
  });

  it("does not require or interpret legacy skill.json metadata", () => {
    const repoRoot = makeHome();
    const skillDir = writeSkill(repoRoot, "portable-skill", "Description from the portable skill.");
    writeFileSync(join(skillDir, "skill.json"), `${JSON.stringify({
      name: 42,
      version: {},
      description: null,
    }, null, 2)}\n`);

    expect(listLocalCatalog(repoRoot)).toEqual([{
      name: "portable-skill",
      description: "Description from the portable skill.",
      path: skillDir,
    }]);
  });

  it("rejects a SKILL.md whose name does not match its directory", () => {
    const repoRoot = makeHome();
    const skillDir = join(repoRoot, "skills", "portable-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: another-skill\ndescription: Valid description.\n---\n");

    expect(() => listLocalCatalog(repoRoot)).toThrow(/name does not match folder/i);
  });

  it("parses standard YAML folded descriptions and inline comments", () => {
    const repoRoot = makeHome();
    const skillDir = join(repoRoot, "skills", "portable-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), [
      "---",
      "name: portable-skill",
      "description: > # folded YAML description",
      "  First line of the description.",
      "  Second line of the description.",
      "---",
      "",
      "# Portable skill",
      "",
    ].join("\n"));

    expect(listLocalCatalog(repoRoot)[0]?.description).toBe("First line of the description. Second line of the description.\n");
  });

  it("keeps the bundled catalog in install and upgrade defaults and retires the alias", () => {
    const catalogNames = listLocalCatalog().map((entry) => entry.name);
    const installScript = readFileSync("scripts/install.sh", "utf8");
    for (const name of catalogNames) {
      expect(installScript).toContain(name);
    }
    expect(installScript).toContain("DEFAULT_AGENT_BRIDGE_SKILLS");
    expect(installScript).not.toContain(retiredRiskStrategyAlias);

    const upgradeScript = readFileSync("scripts/upgrade.sh", "utf8");
    for (const name of catalogNames) {
      expect(upgradeScript).toContain(name);
    }
    expect(upgradeScript).toContain("DEFAULT_AGENT_BRIDGE_SKILLS");
    expect(upgradeScript).not.toContain(retiredRiskStrategyAlias);
  });

  it("prefers SHARED_MEMORY_HOME for path resolution", () => {
    expect(getSharedSkillsHomeDir({ SHARED_MEMORY_HOME: "/tmp/shared", HOME: "/tmp/home" })).toBe("/tmp/shared");
  });
});

describe("shared skills install", () => {
  it("installs a standards-compatible skill without skill.json and preserves projection verification", () => {
    const repoRoot = makeHome();
    const home = makeHome();
    writeSkill(repoRoot, "portable-skill", "Portable skill used for compatibility testing.");

    installSkillGlobal("portable-skill", { repoRoot, homeDir: home, now: new Date("2026-08-08T20:00:00.000Z") });

    const paths = resolveSkillPaths(home);
    const sharedSkill = join(paths.agentsSkillsDir, "portable-skill");
    expect(existsSync(join(sharedSkill, "SKILL.md"))).toBe(true);
    expect(existsSync(join(sharedSkill, "skill.json"))).toBe(false);
    expect(readlinkSync(join(paths.codexSkillsDir, "portable-skill"))).toBe("../../.agents/skills/portable-skill");
    expect(paths.geminiSkillsDir).toBe(join(home, ".gemini", "antigravity-cli", "skills"));
    expect(readlinkSync(join(paths.geminiSkillsDir, "portable-skill"))).toBe("../../../.agents/skills/portable-skill");
    expect(readlinkSync(join(paths.claudeSkillsDir, "portable-skill"))).toBe("../../.agents/skills/portable-skill");
    expect(existsSync(join(paths.cursorSkillsDir, "portable-skill"))).toBe(false);
    expect(verifySkillGlobal("portable-skill", { homeDir: home }).ok).toBe(true);
  });

  it("installs a skill into shared storage and native CLI symlinks", () => {
    const home = makeHome();
    installSkillGlobal("requirements-to-acceptance", { homeDir: home, now: new Date("2026-05-21T08:30:00.000Z") });

    const paths = resolveSkillPaths(home);
    const sharedSkill = join(paths.agentsSkillsDir, "requirements-to-acceptance");
    expect(existsSync(join(sharedSkill, "SKILL.md"))).toBe(true);
    expect(readlinkSync(join(paths.codexSkillsDir, "requirements-to-acceptance"))).toBe("../../.agents/skills/requirements-to-acceptance");
    expect(paths.geminiSkillsDir).toBe(join(home, ".gemini", "antigravity-cli", "skills"));
    expect(readlinkSync(join(paths.geminiSkillsDir, "requirements-to-acceptance"))).toBe("../../../.agents/skills/requirements-to-acceptance");
    expect(readlinkSync(join(paths.claudeSkillsDir, "requirements-to-acceptance"))).toBe("../../.agents/skills/requirements-to-acceptance");
    expect(existsSync(join(paths.cursorSkillsDir, "requirements-to-acceptance"))).toBe(false);

    const lockfile = JSON.parse(readFileSync(paths.lockfilePath, "utf8"));
    expect(lockfile.skills["requirements-to-acceptance"].linkMode).toBe("symlink");
    expect(lockfile.skills["requirements-to-acceptance"].skillFolderHash).toBe(hashDirectory(sharedSkill));
  });

  it("supports copy mode for native CLI folders", () => {
    const home = makeHome();
    installSkillGlobal("red-green-refactor-tdd", { homeDir: home, linkMode: "copy", now: new Date("2026-05-21T08:30:00.000Z") });

    const paths = resolveSkillPaths(home);
    expect(existsSync(join(paths.codexSkillsDir, "red-green-refactor-tdd", "SKILL.md"))).toBe(true);
    expect(hashDirectory(join(paths.codexSkillsDir, "red-green-refactor-tdd"))).toBe(hashDirectory(join(paths.agentsSkillsDir, "red-green-refactor-tdd")));

    const lockfile = JSON.parse(readFileSync(paths.lockfilePath, "utf8"));
    expect(lockfile.skills["red-green-refactor-tdd"].linkMode).toBe("copy");
  });

  it("aborts on an existing shared skill unless forced", () => {
    const home = makeHome();
    installSkillGlobal("requirements-to-acceptance", { homeDir: home });
    expect(() => installSkillGlobal("requirements-to-acceptance", { homeDir: home })).toThrow(/already installed/);
    expect(() => installSkillGlobal("requirements-to-acceptance", { homeDir: home, force: true })).not.toThrow();
  });

  it("backs up a corrupt lockfile when force installing", () => {
    const home = makeHome();
    const paths = resolveSkillPaths(home);
    mkdirSync(join(home, ".agents"), { recursive: true });
    writeFileSync(paths.lockfilePath, "{not-json");

    expect(() => installSkillGlobal("requirements-to-acceptance", { homeDir: home })).toThrow(/Unable to parse/);
    installSkillGlobal("requirements-to-acceptance", { homeDir: home, force: true });

    expect(JSON.parse(readFileSync(paths.lockfilePath, "utf8")).skills["requirements-to-acceptance"]).toBeDefined();
    expect(existsSync(paths.lockfilePath)).toBe(true);
  });
});

describe("shared skills verify and uninstall", () => {
  it("reports missing native links and can repair them", () => {
    const home = makeHome();
    installSkillGlobal("requirements-to-acceptance", { homeDir: home });
    const paths = resolveSkillPaths(home);
    rmSync(join(paths.codexSkillsDir, "requirements-to-acceptance"), { recursive: true, force: true });

    expect(verifySkillGlobal("requirements-to-acceptance", { homeDir: home }).ok).toBe(false);
    const repaired = verifySkillGlobal("requirements-to-acceptance", { homeDir: home, fix: true });
    expect(repaired.repaired.length).toBe(1);
    expect(verifySkillGlobal("requirements-to-acceptance", { homeDir: home }).ok).toBe(true);
  });

  it("repairs stale symlinks with verify --fix", () => {
    const home = makeHome();
    installSkillGlobal("requirements-to-acceptance", { homeDir: home });
    const paths = resolveSkillPaths(home);
    rmSync(join(paths.codexSkillsDir, "requirements-to-acceptance"), { recursive: true, force: true });
    symlinkSync("/tmp/not-the-skill", join(paths.codexSkillsDir, "requirements-to-acceptance"), "dir");

    expect(verifySkillGlobal("requirements-to-acceptance", { homeDir: home }).ok).toBe(false);
    expect(verifySkillGlobal("requirements-to-acceptance", { homeDir: home, fix: true }).repaired.length).toBe(1);
    expect(readlinkSync(join(paths.codexSkillsDir, "requirements-to-acceptance"))).toBe("../../.agents/skills/requirements-to-acceptance");
  });

  it("preserves a changed native copy instead of treating it as an older managed projection", () => {
    const home = makeHome();
    installSkillGlobal("requirements-to-acceptance", { homeDir: home, linkMode: "copy" });
    const paths = resolveSkillPaths(home);
    const nativeSkill = join(paths.codexSkillsDir, "requirements-to-acceptance");
    const skillFile = join(nativeSkill, "SKILL.md");
    writeFileSync(skillFile, "operator-owned content\n");

    const result = verifySkillGlobal("requirements-to-acceptance", { homeDir: home, fix: true });

    expect(result.ok).toBe(false);
    expect(result.errors.join("\n")).toMatch(/refusing to overwrite.*native skill/i);
    expect(readFileSync(skillFile, "utf8")).toBe("operator-owned content\n");
  });

  it("does not overwrite an unrecognized native path during a forced bundled-skill update", () => {
    const repoRoot = makeHome();
    const home = makeHome();
    writeSkill(repoRoot, "portable-skill", "Old bundled content.");
    installSkillGlobal("portable-skill", { repoRoot, homeDir: home, linkMode: "copy" });

    const paths = resolveSkillPaths(home);
    const nativeSkill = join(paths.codexSkillsDir, "portable-skill");
    const nativeFile = join(nativeSkill, "SKILL.md");
    writeFileSync(nativeFile, "unrecognized local content\n");
    writeSkill(repoRoot, "portable-skill", "Updated bundled content.");

    expect(() => installSkillGlobal("portable-skill", { repoRoot, homeDir: home, linkMode: "copy", force: true }))
      .toThrow(/refusing to overwrite an unmanaged skill path/i);
    expect(readFileSync(nativeFile, "utf8")).toBe("unrecognized local content\n");
    expect(readFileSync(join(paths.agentsSkillsDir, "portable-skill", "SKILL.md"), "utf8"))
      .toContain("Old bundled content.");
  });

  it("reconciles recorded older copies on update and remains idempotent", () => {
    const repoRoot = makeHome();
    const home = makeHome();
    writeSkill(repoRoot, "portable-skill", "Old bundled content.");
    installSkillGlobal("portable-skill", { repoRoot, homeDir: home, linkMode: "copy" });
    writeSkill(repoRoot, "portable-skill", "Updated bundled content.");

    installSkillGlobal("portable-skill", { repoRoot, homeDir: home, linkMode: "copy", force: true });
    const paths = resolveSkillPaths(home);
    const nativeSkill = join(paths.codexSkillsDir, "portable-skill");
    expect(readFileSync(join(nativeSkill, "SKILL.md"), "utf8")).toContain("Updated bundled content.");
    expect(verifySkillGlobal("portable-skill", { homeDir: home }).ok).toBe(true);

    const installedHash = readFileSync(join(nativeSkill, "SKILL.md"), "utf8");
    installSkillGlobal("portable-skill", { repoRoot, homeDir: home, linkMode: "copy", force: true });
    expect(readFileSync(join(nativeSkill, "SKILL.md"), "utf8")).toBe(installedHash);
    expect(verifySkillGlobal("portable-skill", { homeDir: home }).ok).toBe(true);
  });

  it("uninstalls artifacts while preserving unrelated lockfile fields", () => {
    const home = makeHome();
    installSkillGlobal("requirements-to-acceptance", { homeDir: home });
    const paths = resolveSkillPaths(home);
    const lockfile = JSON.parse(readFileSync(paths.lockfilePath, "utf8"));
    lockfile.dismissed = { findSkillsPrompt: true };
    writeFileSync(paths.lockfilePath, `${JSON.stringify(lockfile, null, 2)}\n`);

    uninstallSkillGlobal("requirements-to-acceptance", { homeDir: home });

    const updated = JSON.parse(readFileSync(paths.lockfilePath, "utf8"));
    expect(updated.skills["requirements-to-acceptance"]).toBeUndefined();
    expect(updated.dismissed.findSkillsPrompt).toBe(true);
    expect(existsSync(join(paths.agentsSkillsDir, "requirements-to-acceptance"))).toBe(false);
    expect(existsSync(join(paths.codexSkillsDir, "requirements-to-acceptance"))).toBe(false);
  });
});
