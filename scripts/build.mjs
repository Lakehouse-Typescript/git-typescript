// Builds dist/: the bundled command line, and with --all the library modules and their types.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

const all = process.argv.includes("--all");
const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? "dist";

if (all) {
  rmSync(out, { recursive: true, force: true });
  const r = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--outDir", out, "--noEmit", "false"], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
await build({
  entryPoints: ["src/cli/node.ts"],
  outfile: `${out}/cli.cjs`,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: "none",
  logLevel: "warning",
});
