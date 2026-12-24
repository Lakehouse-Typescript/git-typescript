// Ctrl-C and its relatives leave no locks and no half-made clones behind.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers.mjs";

const program = new URL("../bin/git-ts.cjs", import.meta.url).pathname;
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };

const git = (cwd, ...args) => assert.equal(spawnSync(process.execPath, [program, ...args], { cwd, env }).status, 0, args.join(" "));

/** Start a command, send the signal as soon as `file` is there, and wait for the end. */
async function interrupted(cwd, args, file, signal) {
  const child = spawn(process.execPath, [program, ...args], { cwd, env, stdio: "ignore", detached: true });
  const end = new Promise((resolve) => child.on("exit", (status, by) => resolve(by ?? status)));
  while (!existsSync(file)) await new Promise((r) => setTimeout(r, 20));
  process.kill(-child.pid, signal);
  return end;
}

test("signals", { skip: process.platform === "win32", timeout: 60_000 }, async (t) => {
  const dir = tempDir();
  env.HOME = dir;
  const src = join(dir, "src");
  git(dir, "init", "-q", "src");
  writeFileSync(join(src, "a"), "one\n");
  git(src, "add", ".");
  git(src, "commit", "-qm", "one");

  for (const signal of ["SIGINT", "SIGTERM"]) {
    await t.test(`a hook at work, ${signal}`, async () => {
      mkdirSync(join(src, ".git/hooks"), { recursive: true });
      writeFileSync(join(src, ".git/hooks/pre-commit"), `#!/bin/sh\n>${signal}\nsleep 20\n`, { mode: 0o755 });
      writeFileSync(join(src, "a"), `${signal}\n`);
      assert.equal(await interrupted(src, ["commit", "-qam", "two"], join(src, signal), signal), signal);
      assert.deepEqual(readdirSync(join(src, ".git")).filter((f) => f.endsWith(".lock")), []);
      git(src, "commit", "-qam", "two", "--no-verify");
    });
  }

  for (const signal of ["SIGINT", "SIGTERM"]) {
    await t.test(`a clone that waits for the other side, ${signal}`, async () => {
      const started = join(dir, signal);
      const args = ["clone", "-q", "-u", `sh -c '>"${started}"; sleep 20' x`, `file://${src}`, "copy"];
      assert.equal(await interrupted(dir, args, started, signal), signal);
      assert.equal(existsSync(join(dir, "copy")), false);
    });
  }
});
