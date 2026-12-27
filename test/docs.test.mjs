import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { transform } from "esbuild";
import { files, programs, world } from "./docs.mjs";
import { tempDir } from "./helpers.mjs";

const top = path.join(import.meta.dirname, "..");
// Inside the project, so that the examples find the package by its name.
const work = path.join(top, ".cache", `docs-${process.pid}`);
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const all = programs();

test("links in the documentation lead somewhere", () => {
  const read = (file) => fs.readFileSync(path.join(top, file), "utf8");
  const anchors = (text) => [...text.matchAll(/^#+ (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\p{L}\d\s-]/gu, "").replace(/ /g, "-"));
  for (const file of files())
    for (const [, link] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:/.test(link)) continue;
      const [to, anchor] = link.split("#");
      const target = to ? path.join(path.dirname(file), to) : file;
      assert.ok(fs.existsSync(path.join(top, target)), `${file}: ${link}`);
      if (anchor) assert.ok(anchors(read(target)).includes(anchor), `${file}: ${link}`);
    }
});

test("the examples in the documentation fit the types", () => {
  fs.mkdirSync(work, { recursive: true });
  for (const p of all) fs.writeFileSync(path.join(work, `${p.name}.mts`), p.source);
  // Node's ambient types can hide a missing library reference in the browser declarations.
  for (const browser of [true, false]) {
    const files = all.filter((p) => p.browser === browser).map((p) => `${p.name}.mts`);
    const compilerOptions = { noEmit: true, strict: true, target: "es2023", module: "nodenext", lib: ["es2023", "dom", "dom.iterable"], types: [], skipDefaultLibCheck: true };
    fs.writeFileSync(path.join(work, "tsconfig.json"), JSON.stringify({ compilerOptions, files }));
    const r = spawnSync(process.execPath, [path.join(top, "node_modules/typescript/bin/tsc"), "-p", work], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
});

test("the examples in the documentation do what they say", { concurrency: 4, skip: !!process.env.GIT_BINARY }, async (t) => {
  const original = await world();
  const settings = (remote) => ({ [`url.file://${remote}/octocat/.insteadOf`]: "https://github.com/octocat/", [`url.file://${remote}/team/.insteadOf`]: "https://example.com/team/", "protocol.file.allow": "always", "init.defaultBranch": "main" });
  const variables = (remote) => Object.entries(settings(remote)).flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]]);
  await Promise.all(
    all.filter((p) => !p.browser).map((p) =>
      t.test(p.name, async () => {
        const { code } = await transform(p.checked, { loader: "ts", format: "esm", target: "node22" });
        const file = path.join(work, `${p.name}.mjs`);
        fs.mkdirSync(work, { recursive: true });
        fs.writeFileSync(file, code);
        const cwd = tempDir();
        // Some examples push, which the others are not to see.
        const remote = tempDir();
        fs.cpSync(original, remote, { recursive: true });
        const config = variables(remote);
        const env = { ...process.env, HOME: cwd, TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "ada@example.com", TOKEN: "secret", GIT_CONFIG_COUNT: String(config.length / 2), ...Object.fromEntries(config) };
        const child = spawn(process.execPath, ["--import", path.join(import.meta.dirname, "programs/docs-setup.mjs"), file], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
        const text = async (s) => Buffer.concat(await s.toArray()).toString();
        const [out, err, status] = await Promise.all([text(child.stdout), text(child.stderr), new Promise((r) => child.on("close", r))]);
        assert.equal(status, 0, `${p.where}\n${out}${err}`);
      }),
    ),
  );
});
