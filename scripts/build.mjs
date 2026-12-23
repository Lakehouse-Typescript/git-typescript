// Builds dist/: the bundled command line, and with --all the library too.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";

const all = process.argv.includes("--all");
const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? "dist";
const common = { bundle: true, minifySyntax: true, minifyWhitespace: true, target: "node22", logLevel: "warning", legalComments: "none" };

if (all) rmSync(out, { recursive: true, force: true });

await build({ ...common, entryPoints: ["src/cli/node.ts"], outfile: `${out}/cli.cjs`, platform: "node", format: "cjs" });

if (all) {
  execFileSync("npx", ["tsc", "-p", "tsconfig.json", "--outDir", out, "--declaration", "--noEmit", "false"], { stdio: "inherit" });
}
