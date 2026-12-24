/**
 * PURPOSE: CLI entry for runtime readiness diagnostics (npm run doctor).
 * NEIGHBORS: src/providers/doctor.ts, src/providers/qualificationStatus.ts
 */

import { requestsCliHelp } from "./cliHelp.js";
import { loadInteractiveEnvFile } from "./interactiveEnv.js";
import { runDoctor, formatDoctorReport } from "./providers/doctor.js";
import { formatQualificationSummary } from "./providers/qualificationStatus.js";

const args = process.argv.slice(2);
if (requestsCliHelp(args)) {
  console.log("Usage: npm run doctor -- [--help|-h]\nReport runtime readiness and retained provider qualification. BRIDGE_ENV_FILE selects the interactive environment file.");
  process.exit(0);
}
if (args.length !== 0) {
  console.error("Unknown doctor argument; see --help");
  process.exit(2);
}
loadInteractiveEnvFile();
const report = runDoctor();
console.log(formatDoctorReport(report));
console.log(formatQualificationSummary());
process.exit(report.ok ? 0 : 1);
