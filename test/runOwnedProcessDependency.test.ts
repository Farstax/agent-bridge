import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, accessSync: (path: Parameters<typeof fs.accessSync>[0], ...rest: Parameters<typeof fs.accessSync> extends [unknown, ...infer R] ? R : never) => {
    if (path === "/usr/bin/prlimit") throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return fs.accessSync(path, ...rest);
  } };
});

import { withOwnerLimit } from "../src/runOwnedProcesses.js";

describe("Run process attribution dependency", () => {
  it("refuses an owned provider launch when prlimit is unavailable", () => {
    expect(() => withOwnerLimit({ command: process.execPath, args: [] }, { runId: "run" }, process.cwd(), process.env))
      .toThrow(/prlimit/);
  });
});
