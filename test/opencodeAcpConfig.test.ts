import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertOpenCodeAcpVersion, OPENCODE_ACP_VERSION, resolveOpenCodeAcpCommand } from "../src/providers/opencodeAcpConfig.js";
import { normalizeProviderVersion } from "../src/providers/qualification.js";
import { inspectResolvedProviderRuntime } from "../src/providers/doctor.js";
import { resolveProviderRuntime } from "../src/providers/acpRuntime.js";

const tempDirs: string[] = [];

function fakeOpenCodeBinary(output: string): string {
  const dir = mkdtempSync(join(tmpdir(), "opencode-ver-test-"));
  tempDirs.push(dir);
  const bin = join(dir, "opencode");
  writeFileSync(bin, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(output)}\n`, "utf8");
  chmodSync(bin, 0o755);
  return bin;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("opencodeAcpConfig", () => {
  it("resolves default or explicit OPENCODE_ACP_COMMAND", () => {
    expect(resolveOpenCodeAcpCommand({})).toBe("/usr/local/bin/opencode");
    expect(resolveOpenCodeAcpCommand({ OPENCODE_ACP_COMMAND: "opencode" })).toBe("/usr/local/bin/opencode");
    expect(resolveOpenCodeAcpCommand({ OPENCODE_ACP_COMMAND: "/custom/opencode" })).toBe("/custom/opencode");
  });

  it.each([
    `opencode v${OPENCODE_ACP_VERSION}`,
    `v${OPENCODE_ACP_VERSION}`,
    OPENCODE_ACP_VERSION,
    `opencode ${OPENCODE_ACP_VERSION}`,
    `opencode v${OPENCODE_ACP_VERSION} (linux-x64)`,
  ])("accepts exact release-locked version output %j", (output) => {
    const bin = fakeOpenCodeBinary(output);
    expect(() => assertOpenCodeAcpVersion(bin)).not.toThrow();
  });

  it.each([
    "",
    "opencode v2.3.1",
    "opencode v2.3.20",
    `opencode v${OPENCODE_ACP_VERSION}-rc.1`,
    `opencode v${OPENCODE_ACP_VERSION}+dirty`,
    `opencode v${OPENCODE_ACP_VERSION}.1`,
    `${OPENCODE_ACP_VERSION}.1`,
    `opencode 0.${OPENCODE_ACP_VERSION}`,
    `0.${OPENCODE_ACP_VERSION}`,
    `${OPENCODE_ACP_VERSION}-rc.1`,
    `1.0.0 v${OPENCODE_ACP_VERSION}`,
    `x 1.0.0\nopencode v${OPENCODE_ACP_VERSION}`,
    `foov${OPENCODE_ACP_VERSION}`,
    "opencode unknown",
  ])("rejects mismatched or malformed version output %j", (output) => {
    const bin = fakeOpenCodeBinary(output);
    expect(() => assertOpenCodeAcpVersion(bin)).toThrow(
      `OpenCode ACP executable version mismatch: expected ${OPENCODE_ACP_VERSION}`,
    );
  });

  it("normalizes leading v prefix in qualification and doctor version checks", () => {
    expect(normalizeProviderVersion(`opencode v${OPENCODE_ACP_VERSION}`)).toBe(OPENCODE_ACP_VERSION);
    expect(normalizeProviderVersion(`v${OPENCODE_ACP_VERSION}`)).toBe(OPENCODE_ACP_VERSION);
    const runtime = resolveProviderRuntime("opencode", {});
    const okCheck = inspectResolvedProviderRuntime(
      runtime,
      () => true,
      () => `opencode v${OPENCODE_ACP_VERSION}`,
    );
    expect(okCheck.status).toBe("available");
    expect(okCheck.reason).toBeUndefined();
    const mismatchCheck = inspectResolvedProviderRuntime(
      runtime,
      () => true,
      () => "opencode v2.3.1",
    );
    expect(mismatchCheck.status).toBe("invalid");
    expect(mismatchCheck.reason).toContain("observed 2.3.1");
  });
});
