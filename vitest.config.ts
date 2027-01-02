import { configDefaults, defineConfig } from "vitest/config";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";

export default defineConfig({
  test: {
    // Standalone Desk's Node-native tests run in the mandatory static gate.
    // Do not discover them a second time with Vitest's different test runner.
    exclude: [...configDefaults.exclude, "desk/test/**"],
    env: {
      BRIDGE_SKIP_MEMORY_IMPORT: "1",
      BRIDGE_LEGACY_MEMORY_COMPACTION_ENABLED: "true",
    },
    globalSetup: ["./test/globalTempRoot.ts"],
    setupFiles: ["./test/setup.ts"],
    pool: "forks",
    // Bound aggregate memory without serializing the entire suite. Tests that
    // genuinely require ordering must scope it locally with sequential APIs.
    maxWorkers: 2,
  },
  plugins: [
    {
      name: "prefer-ts-over-js",
      enforce: "pre",
      resolveId(id, importer) {
        if (!id.endsWith(".js") || !importer) return;
        const tsPath = resolve(dirname(importer), id.replace(/\.js$/, ".ts"));
        if (existsSync(tsPath)) return tsPath;
      },
    },
  ],
});
