import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ASSET = /^assets\/[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.(?:js|css|woff2?|ttf|png|svg|webp)$/;
const CONTENT_TYPES: Record<string,string> = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", png: "image/png", svg: "image/svg+xml", webp: "image/webp" };
const escapeAttribute = (value: string) => value.replace(/[&<>"']/g, char => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&#34;", "'":"&#39;" })[char]!);
interface FileRecord { size: number; sha256: string }

/** Read-only verifier shared by installed host and artifact smoke. Root must be
 * the loaded immutable release (production), or an explicitly extracted test root. */
export function loadDeskAssets(root: string) {
  const release = realpathSync(root);
  if (release !== root) throw new Error("Desk asset root must be canonical");
  const manifestPath=join(root,"manifest.json");
  if(!lstatSync(manifestPath).isFile() || realpathSync(manifestPath)!==manifestPath) throw new Error("Desk asset manifest unavailable");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { schema_version?: unknown; files?: unknown };
  if (manifest.schema_version !== 1 || !Array.isArray(manifest.files)) throw new Error("Desk asset manifest unavailable");
  const files = new Map<string, FileRecord>();
  for (const raw of manifest.files) {
    if (!raw || typeof raw.path !== "string" || !raw.path.startsWith("desk/")) continue;
    if (!raw.path.startsWith("desk/dist/")) throw new Error("Unexpected Desk package path");
    const name = raw.path.slice("desk/dist/".length);
    if (name !== "index.html" && name !== "THIRD-PARTY-NOTICES.txt" && !ASSET.test(name)) throw new Error("Unexpected Desk asset path");
    if (files.has(name) || (raw.type !== undefined && raw.type !== "file") || !Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > 16*1024*1024 || !/^[a-f0-9]{64}$/.test(raw.sha256)) throw new Error("Invalid Desk asset record");
    files.set(name, { size: raw.size, sha256: raw.sha256 });
  }
  if (!files.has("index.html") || !files.has("THIRD-PARTY-NOTICES.txt") || ![...files].some(([name]) => name.endsWith(".js"))) throw new Error("Desk assets unavailable");
  const read = (name: string): Buffer => {
    const record = files.get(name);
    if (!record) throw new Error("Unknown Desk asset");
    const path = join(root, "desk", "dist", name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size !== record.size || realpathSync(path) !== path) throw new Error("Desk asset is not manifest bound");
    const bytes = readFileSync(path);
    if (bytes.length !== record.size || createHash("sha256").update(bytes).digest("hex") !== record.sha256) throw new Error("Desk asset digest mismatch");
    return bytes;
  };
  // Only the built dist closure is permitted, even if an extra file was
  // omitted from the manifest. The archive verifier uses this same reader.
  const dir=join(root,"desk","dist");
  if (realpathSync(dir)!==dir || realpathSync(join(dir,"assets"))!==join(dir,"assets") ||
      readdirSync(join(root,"desk")).join(",")!=="dist" ||
      readdirSync(dir).sort().join(",")!==["THIRD-PARTY-NOTICES.txt","assets","index.html"].sort().join(",") ||
      readdirSync(join(dir,"assets")).some(name=>!files.has("assets/"+name))) throw new Error("Unexpected Desk package content");
  // Prove all admissible assets at startup but retain only the generated index.
  for (const name of files.keys()) read(name);
  const index = read("index.html").toString("utf8");
  const rootElement = '<div id="root"></div>';
  if (index.split(rootElement).length !== 2) throw new Error("Desk entry root unavailable");
  for (const match of index.matchAll(/(?:href|src)="([^\"]+)"/g)) {
    if (!match[1]!.startsWith("./") || !files.has(match[1]!.slice(2))) throw new Error("Desk entry references an unverified asset");
  }
  return {
    html(installationId: string, basePath: string): string {
      const prefix = basePath === "/" ? "" : basePath;
      return index.replace(rootElement, `<div id="root" data-installation-id="${escapeAttribute(installationId)}" data-api-base="${escapeAttribute(basePath)}"></div>`)
        .replace(/(href|src)="\.\/(assets\/[^\"]+)"/g, (_match, key: string, name: string) => `${key}="${prefix}/${name}"`);
    },
    asset(name: string): { bytes: Buffer; contentType: string } | null {
      if (name === "THIRD-PARTY-NOTICES.txt") return { bytes: read(name), contentType: "text/plain; charset=utf-8" };
      if (!ASSET.test(name) || !files.has(name)) return null;
      return { bytes: read(name), contentType: CONTENT_TYPES[name.slice(name.lastIndexOf(".")+1)]! };
    },
  };
}
