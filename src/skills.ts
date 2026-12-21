/**
 * PURPOSE: Shared skills catalog installation, verification, and uninstall helpers.
 * INPUTS: Bundled skill folders, a target home directory, lockfile contents, and link mode options.
 * OUTPUTS: Installed skill folders, native CLI skill links or copies, lockfile records, and verification results.
 * NEIGHBORS: scripts/skill-manager.ts, scripts/install.sh
 * LOGIC: Maintains a shared ~/.agents/skills store, projects skills into native CLI skill directories, and preserves lockfile metadata and ownership.
 */

import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  chmodSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

export type SkillLinkMode = "symlink" | "copy";
export type SkillOwnership = "bundled" | "user";

export interface SkillCatalogEntry {
  name: string;
  description: string;
  path: string;
}

/**
 * Managed installs do not auto-project into Cursor. Cursor also discovers
 * Claude/Codex skill directories, and #552 observed ambiguous preference for the
 * Claude-compatible copy when duplicates exist. Use
 * projectManagedSkillToCursor() for an explicit Cursor-only projection that
 * preserves unmanaged ~/.cursor/skills content.
 */
export const CURSOR_SKILL_DISCOVERY_NOTE =
  "Canonical Cursor Skill projection is ~/.cursor/skills/<name>/SKILL.md. " +
  "Managed skill install does not auto-project into Cursor alongside Claude/Codex. " +
  "Use an explicit Cursor projection. Cursor may still discover .claude/skills and " +
  ".codex/skills; duplicate names are ambiguous and were observed to prefer the " +
  "Claude-compatible copy (#552).";

export interface SkillPaths {
  homeDir: string;
  agentsSkillsDir: string;
  codexSkillsDir: string;
  geminiSkillsDir: string;
  claudeSkillsDir: string;
  cursorSkillsDir: string;
  lockfilePath: string;
}

export interface InstallSkillOptions {
  homeDir?: string;
  repoRoot?: string;
  force?: boolean;
  linkMode?: SkillLinkMode;
  ownership?: SkillOwnership;
  now?: Date;
  /** Explicit opt-in Cursor-native projection; never part of universal auto-projection. */
  projectCursor?: boolean;
}

export interface VerifySkillOptions {
  homeDir?: string;
  repoRoot?: string;
  fix?: boolean;
}

export interface UninstallSkillOptions {
  homeDir?: string;
  expectedOwnership?: SkillOwnership;
}

export interface VerifySkillResult {
  ok: boolean;
  errors: string[];
  repaired: string[];
}

type SkillLockRecord = {
  source?: string;
  sourceType?: string;
  skillPath?: string;
  skillFolderHash?: string;
  linkMode?: SkillLinkMode;
  ownership?: SkillOwnership;
  installedAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
};

type SkillLockfile = {
  version?: number;
  skills?: Record<string, SkillLockRecord>;
  [key: string]: unknown;
};

const moduleDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = join(moduleDir, "..");
const skillLockVersion = 4;

// Frozen at the v4 ownership migration. Never derive this from the current
// catalog: a later release may add a bundled name that already belongs to a
// legacy user-authored v3 skill, and that collision must remain user-owned.
const legacyBundledSkillsAtOwnershipV4 = new Set([
  "advisor",
  "autonomous-work",
  "cli-auth-telegram",
  "delivery-directives",
  "git-sandbox",
  "health-troubleshooting",
  "manage-mcp",
  "manage-skills",
  "red-green-refactor-tdd",
  "release-readiness-review",
  "requirements-to-acceptance",
  "risk-based-test-strategy",
  "systematic-debugging",
  "ui-engineering",
]);

export function getSharedSkillsHomeDir(env: { SHARED_MEMORY_HOME?: string; HOME?: string } = process.env, fallbackHome = homedir()): string {
  return env.SHARED_MEMORY_HOME || env.HOME || fallbackHome;
}

export function resolveSkillPaths(homeDir = getSharedSkillsHomeDir()): SkillPaths {
  return {
    homeDir,
    agentsSkillsDir: join(homeDir, ".agents", "skills"),
    codexSkillsDir: join(homeDir, ".codex", "skills"),
    geminiSkillsDir: join(homeDir, ".gemini", "antigravity-cli", "skills"),
    claudeSkillsDir: join(homeDir, ".claude", "skills"),
    cursorSkillsDir: join(homeDir, ".cursor", "skills"),
    lockfilePath: join(homeDir, ".agents", ".skill-lock.json"),
  };
}

export function listLocalCatalog(repoRoot = defaultRepoRoot): SkillCatalogEntry[] {
  const skillsDir = join(repoRoot, "skills");
  if (!existsSync(skillsDir)) return [];

  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readCatalogEntry(join(skillsDir, entry.name)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function listRegisteredSkillCatalog(options: { homeDir?: string } = {}): SkillCatalogEntry[] {
  const paths = resolveSkillPaths(options.homeDir);
  const lockfile = readLockfile(paths.lockfilePath, { force: false });
  const names = Object.keys(lockfile.skills ?? {}).sort((a, b) => a.localeCompare(b));
  if (names.length === 0) return [];
  assertCanonicalSharedSkillsRoot(paths);

  return names.map((name) => {
    const entry = readCatalogEntry(join(paths.agentsSkillsDir, name));
    const actualHash = hashDirectory(entry.path);
    const expectedHash = lockfile.skills?.[name]?.skillFolderHash;
    if (expectedHash && expectedHash !== actualHash) {
      throw new Error(`Installed skill hash mismatch: ${name}`);
    }
    return entry;
  });
}

function assertCanonicalSharedSkillsRoot(paths: SkillPaths): void {
  try {
    const expected = join(realpathSync(paths.homeDir), ".agents", "skills");
    if (realpathSync(paths.agentsSkillsDir) !== expected || !lstatSync(paths.agentsSkillsDir).isDirectory()) {
      throw new Error("non-canonical root");
    }
  } catch {
    throw new Error(`Canonical shared Skills root is not canonical: ${paths.agentsSkillsDir}`);
  }
}

export function isUserOwnedSkill(skillName: string): boolean {
  const paths = resolveSkillPaths();
  const lockfile = readLockfile(paths.lockfilePath, { force: false });
  const record = lockfile.skills?.[skillName];
  return record !== undefined && resolveSkillOwnership(skillName, record) === "user";
}

export function installSkillGlobal(skillName: string, options: InstallSkillOptions = {}): void {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const paths = resolveSkillPaths(options.homeDir);
  const linkMode = options.linkMode ?? "symlink";
  const requestedOwnership = options.ownership ?? "bundled";
  const sourceDir = join(repoRoot, "skills", skillName);
  if (!existsSync(sourceDir)) throw new Error(`Unknown bundled skill: ${skillName}`);
  validateLinkMode(linkMode);
  readCatalogEntry(sourceDir);

  mkdirSync(paths.agentsSkillsDir, { recursive: true });
  const destDir = join(paths.agentsSkillsDir, skillName);
  const destinationExists = existsSync(destDir);
  // Force may repair a corrupt lock only when no canonical skill can be lost.
  // Existing canonical content requires readable ownership metadata.
  const lockfile = readLockfile(paths.lockfilePath, { force: Boolean(options.force && !destinationExists) });
  const previous = lockfile.skills?.[skillName];
  if (previous) {
    const existingOwnership = resolveSkillOwnership(skillName, previous);
    if (existingOwnership !== requestedOwnership) {
      throw new Error(`Refusing to replace ${existingOwnership}-owned skill with ${requestedOwnership}-owned skill: ${skillName}`);
    }
  } else if (destinationExists && requestedOwnership === "bundled") {
    throw new Error(`Refusing to replace unowned shared skill path with bundled skill: ${skillName}`);
  }

  const sharedDir = join(paths.agentsSkillsDir, skillName);
  for (const nativeDir of nativeSkillDirs(paths)) {
    assertReplaceableManagedProjection(join(nativeDir, skillName), sharedDir, previous);
  }
  const cursorPath = join(paths.cursorSkillsDir, skillName);
  if (options.projectCursor && previous?.cursorProjected === true) {
    assertReplaceableManagedProjection(cursorPath, sharedDir, previous);
  }
  // A managed Cursor copy follows its bundled Skill on update. A copy the user
  // changed no longer matches the recorded hash and is left untouched.
  const refreshManagedCursorCopy = !options.projectCursor && previous?.cursorProjected === true
    && previous.linkMode === "copy" && isManagedProjection(cursorPath, sharedDir, previous);

  if (destinationExists) {
    const currentHash = hashDirectory(destDir);
    const sourceHash = hashDirectory(sourceDir);
    if (!options.force) throw new Error(`Skill already installed: ${skillName}`);
    // Force authorises replacing hash-verified managed copies. A copy that
    // differs from the release needs write access even when the shared Skill
    // already holds the release (an interrupted earlier update).
    if (previous?.linkMode === "copy") {
      for (const nativeDir of nativeSkillDirs(paths)) {
        const nativePath = join(nativeDir, skillName);
        if (isManagedProjection(nativePath, sharedDir, previous) && hashDirectory(nativePath) !== sourceHash) {
          makeOwnerWritable(nativePath);
        }
      }
    }
    if (currentHash !== sourceHash) {
      // Historical copies made from immutable releases inherited read-only
      // directory modes. Make only this hash-verified managed copy writable.
      makeOwnerWritable(destDir);
      rmSync(destDir, { recursive: true, force: true });
    }
  }
  if (!existsSync(destDir)) {
    cpSync(sourceDir, destDir, { recursive: true });
    // A release tree is read-only; copies inherit that mode and could never be replaced or removed.
    makeOwnerWritable(destDir);
  }

  const installedHash = hashDirectory(destDir);
  const now = (options.now ?? new Date()).toISOString();
  lockfile.version = Math.max(lockfile.version ?? 0, skillLockVersion);
  lockfile.skills ??= {};
  lockfile.skills[skillName] = {
    ...(previous ?? {}),
    source: "shared-local",
    sourceType: "local",
    skillPath: `skills/${skillName}/SKILL.md`,
    skillFolderHash: installedHash,
    linkMode,
    ownership: requestedOwnership,
    installedAt: typeof previous?.installedAt === "string" ? previous.installedAt : now,
    updatedAt: now,
  };

  for (const nativeDir of nativeSkillDirs(paths)) {
    projectNativeSkill({ skillName, sharedDir: destDir, nativeDir, linkMode, force: options.force });
  }

  writeJsonAtomic(paths.lockfilePath, lockfile);

  if (refreshManagedCursorCopy) {
    makeOwnerWritable(cursorPath);
    rmSync(cursorPath, { recursive: true, force: true });
  }
  if (options.projectCursor || refreshManagedCursorCopy) {
    projectManagedSkillToCursor(skillName, {
      homeDir: options.homeDir,
      linkMode,
      now: options.now,
    });
  }
}

export function verifySkillGlobal(skillName?: string, options: VerifySkillOptions = {}): VerifySkillResult {
  const paths = resolveSkillPaths(options.homeDir);
  const errors: string[] = [];
  const repaired: string[] = [];
  let lockfile: SkillLockfile;
  try {
    lockfile = readLockfile(paths.lockfilePath, { force: false });
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)], repaired };
  }

  const names = skillName ? [skillName] : Object.keys(lockfile.skills ?? {}).sort();
  for (const name of names) {
    const record = lockfile.skills?.[name];
    if (!record) {
      errors.push(`Skill is not registered in lockfile: ${name}`);
      continue;
    }
    let ownership: SkillOwnership;
    try {
      ownership = resolveSkillOwnership(name, record);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const sharedDir = join(paths.agentsSkillsDir, name);
    if (!existsSync(sharedDir)) {
      errors.push(`Installed skill folder is missing: ${sharedDir}`);
      continue;
    }
    const sharedHash = hashDirectory(sharedDir);
    if (record.skillFolderHash && record.skillFolderHash !== sharedHash) {
      errors.push(`Installed skill hash mismatch: ${name}`);
    }

    const linkMode = record.linkMode === "copy" ? "copy" : "symlink";
    for (const nativeDir of nativeSkillDirs(paths)) {
      const nativePath = join(nativeDir, name);
      const problem = verifyNativeSkill({ nativePath, sharedDir, linkMode, expectedHash: sharedHash });
      if (!problem) continue;
      if (options.fix && ownership === "bundled") {
        const safeToRepair = !pathExists(nativePath)
          || (linkMode === "symlink" && (() => {
            try {
              return lstatSync(nativePath).isSymbolicLink();
            } catch {
              return false;
            }
          })())
          || (linkMode === "copy" && Boolean(record.skillFolderHash) && (() => {
            try {
              return lstatSync(nativePath).isDirectory() && hashDirectory(nativePath) === record.skillFolderHash;
            } catch {
              return false;
            }
          })());
        if (!safeToRepair) {
          errors.push(`${problem}; refusing to overwrite an unmanaged native skill path: ${nativePath}`);
          continue;
        }
        projectNativeSkill({ skillName: name, sharedDir, nativeDir, linkMode, force: true });
        repaired.push(nativePath);
      } else if (options.fix) {
        errors.push(`${problem}; refusing generic --fix for user-owned skill ${name}; use project-user`);
      } else {
        errors.push(problem);
      }
    }

    if (record.cursorProjected === true) {
      const cursorPath = join(paths.cursorSkillsDir, name);
      const problem = verifyNativeSkill({
        nativePath: cursorPath,
        sharedDir,
        linkMode,
        expectedHash: sharedHash,
      });
      if (!problem) continue;
      if (options.fix && ownership === "bundled") {
        try {
          const canForceRepair = !pathExists(cursorPath) || isExpectedNativeEntry(cursorPath, sharedDir, linkMode)
            || (linkMode === "copy" && Boolean(record.skillFolderHash) && (() => {
              try {
                return lstatSync(cursorPath).isDirectory() && hashDirectory(cursorPath) === record.skillFolderHash;
              } catch {
                return false;
              }
            })())
            || (() => {
              try {
                return lstatSync(cursorPath).isSymbolicLink();
              } catch {
                return false;
              }
            })();
          if (!canForceRepair) {
            errors.push(`${problem}; refusing to overwrite unmanaged Cursor skill path: ${cursorPath}`);
            continue;
          }
          projectNativeSkill({
            skillName: name,
            sharedDir,
            nativeDir: paths.cursorSkillsDir,
            linkMode,
            force: true,
          });
          repaired.push(cursorPath);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      } else if (options.fix) {
        errors.push(`${problem}; refusing generic --fix for user-owned skill ${name}; use project-cursor`);
      } else {
        errors.push(problem);
      }
    }
  }

  return { ok: errors.length === 0, errors, repaired };
}

// Bundled Skills removed from the catalog. Only a bundled-owned entry is retired.
const retiredBundledSkills = new Set(["advisor"]);

export interface ReconcileBundledSkillsOptions {
  homeDir?: string;
  repoRoot?: string;
  now?: Date;
}

export interface ReconcileBundledSkillsResult {
  updated: string[];
  retired: string[];
  /** Registered user-owned Skills, left untouched. */
  userOwned: string[];
  /** Bundled copies changed on disk since install; left untouched. */
  locallyModified: string[];
  errors: string[];
}

/**
 * Brings already-installed bundled-owned Skills in line with the release that
 * is running. A guarded rollout replaces the release tree but never touches the
 * runtime user's shared Skills home, so without this the Skills a Run loads stay
 * at whatever version was last installed. User-owned Skills and copies edited
 * since install are never overwritten, and nothing new is installed.
 */
export function reconcileBundledSkills(options: ReconcileBundledSkillsOptions = {}): ReconcileBundledSkillsResult {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const paths = resolveSkillPaths(options.homeDir);
  const result: ReconcileBundledSkillsResult = { updated: [], retired: [], userOwned: [], locallyModified: [], errors: [] };
  const lockfile = readLockfile(paths.lockfilePath, { force: false });
  for (const name of Object.keys(lockfile.skills ?? {}).sort((a, b) => a.localeCompare(b))) {
    const record = lockfile.skills![name]!;
    try {
      if (resolveSkillOwnership(name, record) !== "bundled") {
        result.userOwned.push(name);
        continue;
      }
      const sourceDir = join(repoRoot, "skills", name);
      const sharedDir = join(paths.agentsSkillsDir, name);
      const installedHash = existsSync(sharedDir) ? hashDirectory(sharedDir) : null;
      // Without a recorded hash an edit cannot be told from an old install, so leave it.
      const editedSinceInstall = installedHash !== null
        && (typeof record.skillFolderHash !== "string" || installedHash !== record.skillFolderHash);
      if (!existsSync(sourceDir)) {
        if (retiredBundledSkills.has(name)) {
          if (editedSinceInstall) result.locallyModified.push(name);
          else {
            uninstallSkillGlobal(name, { homeDir: options.homeDir });
            result.retired.push(name);
          }
        }
        continue;
      }
      const sourceHash = hashDirectory(sourceDir);
      if (installedHash === sourceHash && record.skillFolderHash === sourceHash) continue;
      if (editedSinceInstall && installedHash !== sourceHash) {
        result.locallyModified.push(name);
        continue;
      }
      installSkillGlobal(name, {
        homeDir: options.homeDir,
        repoRoot,
        force: true,
        linkMode: record.linkMode === "copy" ? "copy" : "symlink",
        now: options.now,
      });
      result.updated.push(name);
    } catch (error) {
      result.errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

export function uninstallSkillGlobal(skillName: string, options: UninstallSkillOptions = {}): void {
  const paths = resolveSkillPaths(options.homeDir);
  const lockfile = readLockfile(paths.lockfilePath, { force: false });
  const record = lockfile.skills?.[skillName];
  if (!record) throw new Error(`Skill is not registered in lockfile: ${skillName}`);
  const expectedOwnership = options.expectedOwnership ?? "bundled";
  const ownership = resolveSkillOwnership(skillName, record);
  if (ownership !== expectedOwnership) {
    throw new Error(`Refusing to uninstall ${ownership}-owned skill as ${expectedOwnership}-owned skill: ${skillName}`);
  }

  const sharedDir = join(paths.agentsSkillsDir, skillName);
  const linkMode = record.linkMode === "copy" ? "copy" : "symlink";
  const nativePaths = nativeSkillDirs(paths).map((nativeDir) => join(nativeDir, skillName));
  for (const nativePath of nativePaths) {
    if (pathExists(nativePath) && !isExpectedNativeEntry(nativePath, sharedDir, linkMode)) {
      throw new Error(`Refusing to remove an unmanaged native skill path: ${nativePath}`);
    }
  }
  const cursorPath = join(paths.cursorSkillsDir, skillName);
  if (pathExists(cursorPath) && !isExpectedNativeEntry(cursorPath, sharedDir, linkMode) && record.cursorProjected === true) {
    throw new Error(`Native skill path already exists and is not this managed projection: ${cursorPath}`);
  }
  for (const nativePath of nativePaths) {
    if (!pathExists(nativePath)) continue;
    if (linkMode === "copy") makeOwnerWritable(nativePath);
    rmSync(nativePath, { recursive: true, force: true });
  }
  if (pathExists(cursorPath)) {
    if (isExpectedNativeEntry(cursorPath, sharedDir, linkMode)) {
      if (linkMode === "copy") makeOwnerWritable(cursorPath);
      rmSync(cursorPath, { recursive: true, force: true });
    } else if (record.cursorProjected === true) {
      throw new Error(`Native skill path already exists and is not this managed projection: ${cursorPath}`);
    }
  }
  if (linkMode === "copy" && existsSync(sharedDir)) makeOwnerWritable(sharedDir);
  rmSync(sharedDir, { recursive: true, force: true });
  if (lockfile.skills) delete lockfile.skills[skillName];
  lockfile.version = Math.max(lockfile.version ?? 0, skillLockVersion);
  writeJsonAtomic(paths.lockfilePath, lockfile);
}

function makeOwnerWritable(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  chmodSync(path, stat.mode | (stat.isDirectory() ? 0o700 : 0o600));
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) makeOwnerWritable(join(path, entry));
  }
}

export function hashDirectory(dir: string): string {
  const hash = createHash("sha1");
  for (const file of listFilesRecursive(dir)) {
    const rel = relative(dir, file).split("\\").join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function readCatalogEntry(skillDir: string): SkillCatalogEntry {
  if (!existsSync(skillDir) || !lstatSync(skillDir).isDirectory()) {
    throw new Error(`Skill directory is invalid: ${skillDir}`);
  }
  const skillPath = join(skillDir, "SKILL.md");
  if (!existsSync(skillPath)) throw new Error(`Missing SKILL.md: ${skillDir}`);
  if (!lstatSync(skillPath).isFile()) throw new Error(`SKILL.md is not a regular file: ${skillPath}`);

  const frontmatter = readSkillFrontmatter(skillPath);
  validateSkillName(frontmatter.name, skillPath);
  validateSkillDescription(frontmatter.description, skillPath);
  if (frontmatter.name !== basename(skillDir)) throw new Error(`Skill name does not match folder: ${skillDir}`);

  return { name: frontmatter.name, description: frontmatter.description, path: skillDir };
}

function readSkillFrontmatter(skillPath: string): { name: string; description: string } {
  const frontmatter = readFileSync(skillPath, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!frontmatter) throw new Error(`SKILL.md frontmatter is invalid: ${skillPath}`);

  let parsed: unknown;
  try {
    parsed = parseYaml(frontmatter);
  } catch {
    throw new Error(`SKILL.md frontmatter is invalid: ${skillPath}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`SKILL.md frontmatter is invalid: ${skillPath}`);
  }
  const metadata = parsed as { name?: unknown; description?: unknown };
  if (typeof metadata.name !== "string" || typeof metadata.description !== "string") {
    throw new Error(`SKILL.md frontmatter is invalid: ${skillPath}`);
  }
  const name = metadata.name;
  const description = metadata.description;
  return { name, description };
}

function validateSkillName(name: string, skillPath: string): void {
  if (name.length < 1 || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error(`SKILL.md frontmatter name is invalid: ${skillPath}`);
  }
}

function validateSkillDescription(description: string, skillPath: string): void {
  if (description.trim().length < 1 || description.length > 1024) {
    throw new Error(`SKILL.md frontmatter description is invalid: ${skillPath}`);
  }
}


function readLockfile(path: string, options: { force?: boolean }): SkillLockfile {
  const lockfileExists = pathExists(path);
  try {
    const agentsDir = dirname(path);
    if (pathExists(agentsDir)) {
      const expectedAgentsDir = join(realpathSync(dirname(agentsDir)), ".agents");
      if (basename(agentsDir) !== ".agents"
        || realpathSync(agentsDir) !== expectedAgentsDir
        || !lstatSync(agentsDir).isDirectory()) {
        throw new Error("non-canonical lockfile parent");
      }
    } else if (lockfileExists) {
      throw new Error("missing lockfile parent");
    }
    if (basename(path) !== ".skill-lock.json" || (lockfileExists && !lstatSync(path).isFile())) {
      throw new Error("non-canonical lockfile");
    }
  } catch {
    throw new Error(`Unable to parse skill lockfile: ${path}`);
  }
  if (!lockfileExists) return { version: skillLockVersion, skills: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid lockfile root");
    const lockfile = parsed as SkillLockfile;
    if (lockfile.skills !== undefined && (!lockfile.skills || typeof lockfile.skills !== "object" || Array.isArray(lockfile.skills))) {
      throw new Error("invalid skills map");
    }
    lockfile.skills ??= {};
    for (const [name, record] of Object.entries(lockfile.skills)) {
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`invalid skill record: ${name}`);
      validateSkillName(name, path);
      if (record.linkMode !== undefined) validateLinkMode(record.linkMode);
      if (record.skillFolderHash !== undefined
        && (typeof record.skillFolderHash !== "string" || !/^[0-9a-f]{40}$/i.test(record.skillFolderHash))) {
        throw new Error(`invalid skill hash: ${name}`);
      }
      record.ownership = resolveSkillOwnership(name, record);
    }
    lockfile.version = Math.max(lockfile.version ?? 0, skillLockVersion);
    return lockfile;
  } catch {
    if (!options.force) throw new Error(`Unable to parse skill lockfile: ${path}`);
    const backup = `${path}.bak.${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(path, backup);
    return { version: skillLockVersion, skills: {} };
  }
}

function resolveSkillOwnership(skillName: string, record: SkillLockRecord): SkillOwnership {
  if (record.ownership === "bundled" || record.ownership === "user") return record.ownership;
  if (record.ownership !== undefined) throw new Error(`Invalid skill ownership for ${skillName}`);
  return legacyBundledSkillsAtOwnershipV4.has(skillName) ? "bundled" : "user";
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function nativeSkillDirs(paths: SkillPaths): string[] {
  // Cursor is intentionally excluded from automatic multi-provider projection.
  // See CURSOR_SKILL_DISCOVERY_NOTE and projectManagedSkillToCursor().
  return [paths.codexSkillsDir, paths.geminiSkillsDir, paths.claudeSkillsDir];
}

/**
 * Explicitly project one already-installed managed skill into Cursor's native
 * skill directory only. Refuses to overwrite unmanaged Cursor skill content.
 */
export function projectManagedSkillToCursor(
  skillName: string,
  options: { homeDir?: string; linkMode?: SkillLinkMode; now?: Date } = {},
): void {
  const paths = resolveSkillPaths(options.homeDir);
  const sharedDir = join(paths.agentsSkillsDir, skillName);
  if (!existsSync(sharedDir)) {
    throw new Error(`Installed skill folder is missing: ${sharedDir}`);
  }
  const lockfile = readLockfile(paths.lockfilePath, { force: false });
  const previous = lockfile.skills?.[skillName];
  if (!previous) {
    throw new Error(`Skill is not registered in lockfile: ${skillName}`);
  }
  const linkMode = options.linkMode
    ?? (previous.linkMode === "copy" || previous.linkMode === "symlink" ? previous.linkMode : "symlink");
  validateLinkMode(linkMode);
  const nativePath = join(paths.cursorSkillsDir, skillName);
  if (pathExists(nativePath) && !isExpectedNativeEntry(nativePath, sharedDir, linkMode)) {
    throw new Error(`Native skill path already exists and is not this managed projection: ${nativePath}`);
  }
  projectNativeSkill({
    skillName,
    sharedDir,
    nativeDir: paths.cursorSkillsDir,
    linkMode,
    force: false,
  });
  const now = (options.now ?? new Date()).toISOString();
  lockfile.version = Math.max(lockfile.version ?? 0, skillLockVersion);
  lockfile.skills ??= {};
  lockfile.skills[skillName] = {
    ...previous,
    linkMode,
    cursorProjected: true,
    updatedAt: now,
  };
  writeJsonAtomic(paths.lockfilePath, lockfile);
}

function projectNativeSkill(input: { skillName: string; sharedDir: string; nativeDir: string; linkMode: SkillLinkMode; force?: boolean }): void {
  mkdirSync(input.nativeDir, { recursive: true });
  const nativePath = join(input.nativeDir, input.skillName);
  if (pathExists(nativePath)) {
    if (!input.force && !isExpectedNativeEntry(nativePath, input.sharedDir, input.linkMode)) {
      throw new Error(`Native skill path already exists: ${nativePath}`);
    }
    if (input.linkMode === "copy" && isExpectedNativeEntry(nativePath, input.sharedDir, input.linkMode)) {
      makeOwnerWritable(nativePath);
    }
    rmSync(nativePath, { recursive: true, force: true });
  }

  if (input.linkMode === "copy") {
    cpSync(input.sharedDir, nativePath, { recursive: true });
    return;
  }
  const target = relative(input.nativeDir, input.sharedDir);
  symlinkSync(target, nativePath, "dir");
}

function isManagedProjection(nativePath: string, sharedDir: string, record: SkillLockRecord): boolean {
  if (!pathExists(nativePath)) return false;
  if (record.linkMode !== "copy") return isExpectedNativeEntry(nativePath, sharedDir, "symlink");
  try {
    return Boolean(record.skillFolderHash) && lstatSync(nativePath).isDirectory() && hashDirectory(nativePath) === record.skillFolderHash;
  } catch {
    return false;
  }
}

function assertReplaceableManagedProjection(nativePath: string, sharedDir: string, record: SkillLockRecord | undefined): void {
  if (!pathExists(nativePath)) return;
  if (!record || !isManagedProjection(nativePath, sharedDir, record)) {
    throw new Error(`Refusing to overwrite an unmanaged skill path: ${nativePath}`);
  }
}

function isExpectedNativeEntry(nativePath: string, sharedDir: string, linkMode: SkillLinkMode): boolean {
  try {
    const stat = lstatSync(nativePath);
    if (linkMode === "symlink") {
      return stat.isSymbolicLink() && resolve(dirname(nativePath), readlinkSync(nativePath)) === resolve(sharedDir);
    }
    return stat.isDirectory() && hashDirectory(nativePath) === hashDirectory(sharedDir);
  } catch {
    return false;
  }
}

function verifyNativeSkill(input: { nativePath: string; sharedDir: string; linkMode: SkillLinkMode; expectedHash: string }): string | null {
  if (!pathExists(input.nativePath)) return `Native skill entry is missing: ${input.nativePath}`;
  if (!existsSync(join(input.nativePath, "SKILL.md"))) return `Native skill SKILL.md is missing or unreadable: ${input.nativePath}`;
  const stat = lstatSync(input.nativePath);
  if (input.linkMode === "symlink") {
    if (!stat.isSymbolicLink()) return `Native skill entry is not a symlink: ${input.nativePath}`;
    if (resolve(dirname(input.nativePath), readlinkSync(input.nativePath)) !== resolve(input.sharedDir)) return `Native skill symlink target is stale: ${input.nativePath}`;
    return null;
  }
  if (!stat.isDirectory()) return `Native skill entry is not a directory copy: ${input.nativePath}`;
  if (hashDirectory(input.nativePath) !== input.expectedHash) return `Native skill copied directory hash mismatch: ${input.nativePath}`;
  return null;
}

function listFilesRecursive(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(full));
    else if (entry.isFile()) files.push(full);
    else if (entry.isSymbolicLink()) throw new Error(`Skill directory contains unsupported symbolic link: ${full}`);
  }
  return files;
}

function validateLinkMode(linkMode: string): asserts linkMode is SkillLinkMode {
  if (linkMode !== "symlink" && linkMode !== "copy") throw new Error(`Invalid link mode: ${linkMode}`);
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
