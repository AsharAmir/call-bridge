import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
rmSync(at("dist"), { recursive: true, force: true });
mkdirSync(at("dist"));
cpSync(at("public"), at("dist"), { recursive: true });
const common = { bundle: true, minify: true, format: "iife", target: "safari16.4", logLevel: "warning" };
await build({ ...common, entryPoints: [at("src/app.ts")], outfile: at("dist/app.js") });
// The worker's bytes must change whenever the app's do, or phones keep the old cached files.
const files = ["app.js", "style.css", "index.html"].map((f) => readFileSync(at(`dist/${f}`)));
const version = createHash("sha256").update(Buffer.concat(files)).digest("hex").slice(0, 12);
await build({ ...common, entryPoints: [at("src/sw.ts")], outfile: at("dist/sw.js"), define: { VERSION: JSON.stringify(version) } });
writeFileSync(at("dist/.assetsignore"), ".assetsignore\n");
console.log("web app built", version);
