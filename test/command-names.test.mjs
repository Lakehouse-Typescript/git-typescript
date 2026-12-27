import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PACKAGE_VERSION as browserVersion } from "../dist/browser.js";
import { GIT_VERSION, PACKAGE_VERSION, createGit } from "../dist/index.js";
import metadata from "../package.json" with { type: "json" };

const entry = fileURLToPath(new URL("../bin/git-ts.cjs", import.meta.url));

function invoke(name, ...args) {
  // Supply the executable name directly so this also works without filesystem symlinks.
  return execFileSync(process.execPath, ["-e", `require(${JSON.stringify(entry)})`, name, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_PAGER: "cat" },
  });
}

test("both library entries and the three Git names report the package version", async () => {
  assert.equal(PACKAGE_VERSION, metadata.version);
  assert.equal(browserVersion, metadata.version);
  const version = `git version ${GIT_VERSION} (git-ts ${metadata.version})`;
  assert.equal(await createGit().version(), version);
  for (const name of ["git", "git-ts", "git-typescript"]) {
    assert.ok(invoke(name, "--help").startsWith(`usage: ${name} `));
    assert.ok(invoke(name, "status", "-h").startsWith(`usage: ${name} status `));
    assert.equal(invoke(name, "version"), version + "\n");
  }
});

test("other git-* names still dispatch to the corresponding builtin", () => {
  assert.match(invoke("git-version"), /^git version /);
});
