// Builds dist/: the bundled command line, and with --all the library modules and their types.
import { build, transform } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import metadata from "../package.json" with { type: "json" };

const all = process.argv.includes("--all");
const out = process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? "dist";

writeFileSync(new URL("../src/package-version.ts", import.meta.url),
  `// Generated from package.json by scripts/build.mjs.\nexport const PACKAGE_VERSION = ${JSON.stringify(metadata.version)};\n`);

if (all) {
  rmSync(out, { recursive: true, force: true });
  const r = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--outDir", out, "--noEmit", "false"], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
  keepPublicTypes(["index.d.ts", "browser.d.ts", "error-catalog.d.ts"]);
}

/** Declarations that nobody gets to from the entries only fill up search results. */
function keepPublicTypes(entries) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, to] of readFileSync(file, "utf8").matchAll(/(?:from |import\()"(\.[^"]+)\.js"/g)) visit(resolve(dirname(file), `${to}.d.ts`));
  };
  for (const e of entries) visit(resolve(out, e));
  for (const e of readdirSync(out, { recursive: true, withFileTypes: true })) {
    const file = resolve(e.parentPath, e.name);
    if (e.name.endsWith(".d.ts") && !seen.has(file)) rmSync(file);
  }
}

// The command line comes in pieces, so that a command loads only what it uses. esbuild splits ES modules
// only and require() starts faster, so the pieces are converted afterwards.
const ENTRY = "src/cli/node.ts";
/** Commands that people run all the time are part of the common piece. */
const USUAL = ["status", "diff", "log", "add", "commit", "checkout", "branch"];
const minify = { minifySyntax: true, minifyWhitespace: true };
const target = "node22";
const bundle = (plugins) =>
  build({
    entryPoints: { cli: ENTRY },
    outdir: out,
    chunkNames: "git-ts/[name]-[hash]",
    bundle: true,
    splitting: true,
    platform: "node",
    format: "esm",
    target,
    ...minify,
    legalComments: "none",
    logLevel: "warning",
    metafile: true,
    write: false,
    plugins,
  });

const { inputs } = (await bundle([])).metafile;
const lazy = new Set(Object.values(inputs).flatMap((m) => m.imports.filter((i) => i.kind === "dynamic-import" && !i.external).map((i) => resolve(i.path))));
// Every piece needs the common part anyway. Saying so keeps that in one piece, where calls are cheapest.
const common = {
  name: "common",
  setup(b) {
    b.onResolve({ filter: /^common$/ }, () => ({ path: resolve(ENTRY), sideEffects: true }));
    b.onResolve({ filter: /^\.\.?\// }, (i) => ({ path: resolve(i.resolveDir, i.path.replace(/\.js$/, ".ts")), sideEffects: true }));
    b.onLoad({ filter: /\.ts$/ }, ({ path }) => {
      const more = path === resolve(ENTRY) ? USUAL.map((c) => `import "../commands/${c}.js";`) : lazy.has(path) ? ['import "common";'] : [];
      return more.length ? { contents: [readFileSync(path, "utf8"), ...more].join("\n"), loader: "ts" } : null;
    });
  },
};
const { outputFiles } = await bundle([common]);
rmSync(`${out}/git-ts`, { recursive: true, force: true });
mkdirSync(`${out}/git-ts`, { recursive: true });
await Promise.all(
  outputFiles.map(async ({ path, text }) => {
    const { code } = await transform(text, { format: "cjs", platform: "node", target, ...minify, supported: { "dynamic-import": false } });
    writeFileSync(path.replace(/\.js$/, ".cjs"), code.replace(/(require\("\.\.?\/[^"]*)\.js"\)/g, '$1.cjs")'));
  }),
);
