/** npm test: bundles the tests with the Worker's code, then runs every file at the same time. */
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dirname;
const files = readdirSync(here).filter((name) => name.endsWith(".test.ts"));
// Inside the project, so that installed packages are found.
const out = mkdtempSync(join(here, ".build-"));
let status = 1;
try {
  await build({
    entryPoints: files.map((name) => join(here, name)), outdir: out, outExtension: { ".js": ".mjs" }, bundle: true, format: "esm", platform: "node",
    packages: "external", alias: { "cloudflare:workers": join(here, "workers-stub.mjs") }, sourcemap: "inline", logLevel: "warning",
  });
  status = spawnSync(process.execPath, ["--test", "--enable-source-maps", "--test-reporter=spec", ...files.map((name) => join(out, name.replace(/\.ts$/, ".mjs")))],
    { stdio: "inherit", env: { ...process.env, PROJECT: join(here, "..") } }).status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exit(status);
