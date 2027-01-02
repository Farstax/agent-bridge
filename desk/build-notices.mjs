import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const notices = ["Agent Bridge Desk third-party notices\n",
  "The following includes installed build dependencies as well as runtime dependencies.",
  "elkjs is distributed unmodified under EPL-2.0. Corresponding source is available at https://github.com/kieler/elkjs/tree/0.9.3.",
  "The Apache-2.0 option is selected for the dual-licensed DOMPurify dependency.", ""];
const documentedExceptions = new Map([
  ["node_modules/@esbuild/linux-x64@0.28.2", "esbuild-0.28.2.txt"],
  ["node_modules/remark-math@6.0.0", "remark-math-6.0.0.txt"],
]);
for (const [name, meta] of Object.entries(lock.packages)) {
  if (!name || !existsSync(join(root, name, "package.json"))) continue;
  const path = join(root, name);
  const files = readdirSync(path).filter(file =>
    /^(license|licence|copying|notice)(\.|$|[-_])/i.test(file) && statSync(join(path, file)).isFile()).sort();
  notices.push(`=== ${name} ${meta.version} (${meta.license ?? "license text below"}) ===`);
  if (!files.length) {
    const exception = documentedExceptions.get(name + "@" + meta.version);
    if (!exception) throw new Error("No corresponding notice for installed " + name + "@" + meta.version);
    notices.push(readFileSync(join(root, "licenses", exception), "utf8"));
  } else {
    for (const file of files) notices.push(file + "\n" + readFileSync(join(path, file), "utf8"));
  }
}
notices.push("=== KaTeX fonts ===", readFileSync(join(root, "licenses/katex-fonts.txt"), "utf8"));
writeFileSync(join(root, "dist", "THIRD-PARTY-NOTICES.txt"), notices.join("\n\n"));
