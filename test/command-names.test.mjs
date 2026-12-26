import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../bin/git-ts.cjs", import.meta.url));

function invoke(name, ...args) {
  // Supply the executable name directly so this also works without filesystem symlinks.
  return execFileSync(process.execPath, ["-e", `require(${JSON.stringify(entry)})`, name, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_PAGER: "cat" },
  });
}

test("the three Git names show their own usage and run ordinary commands", () => {
  for (const name of ["git", "git-ts", "git-typescript"]) {
    assert.ok(invoke(name, "--help").startsWith(`usage: ${name} `));
    assert.ok(invoke(name, "status", "-h").startsWith(`usage: ${name} status `));
    assert.match(invoke(name, "version"), /^git version /);
  }
});

test("other git-* names still dispatch to the corresponding builtin", () => {
  assert.match(invoke("git-version"), /^git version /);
});
