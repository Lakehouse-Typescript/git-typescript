import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { createGit } from "../dist/index.js";
import { tempDir, writeFile } from "./helpers.mjs";

const cwd = tempDir();
const env = { ...process.env, HOME: cwd, XDG_CONFIG_HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
const git = createGit({ cwd, env });
function native(args, check = true) {
  const result = spawnSync(process.env.GIT_BINARY || "git", args, { cwd, env });
  if (result.error) throw result.error;
  if (check) assert.equal(result.status, 0, result.stderr.toString());
  return result;
}

console.log(native(["--version"]).stdout.toString().trim());
native(["init", "-q", "-b", "main"]);
writeFile(cwd, ".gitignore", "ignore*\n");
for (const file of ["a", "b", "sub/a", "sub/b", "sub/sp ace", "a.txt", "foo.txt", "é\t\n", "ignored.txt", "deep/dir/file"]) {
  writeFile(cwd, file, "one\ntwo\nthree\n");
}
native(["add", "."]);
unlinkSync(join(cwd, "a"));
for (const file of ["b", "sub/a", "untracked", "sub/new", "ignoreDir/foo"]) writeFile(cwd, file, "changed\n");

const modes = [
  "", "-d", "-m", "-dm", "-cdm", "-o", "-co", "--others --exclude-standard", "-ci --exclude-standard",
  "-oi --exclude-standard", "--stage", "--eol", "--error-unmatch", "--format=%(path)", "--format=%(objectmode)_%(path)",
];
const options = [
  "", "-v", "-t", "-f", "--deduplicate", "-v --deduplicate", "-t --deduplicate", "--directory",
  "--directory --no-empty-directory", "--full-name", "-z",
];
const paths = [[], ["a"], ["sub"], [":(exclude)sub"], ["*.txt"], ["a", "b"], ["sub/a", "sub/*"], ["ignoreDir/foo"]];
let checked = 0;
for (const mode of modes) {
  for (const option of options) {
    for (const path of paths) {
      const args = ["ls-files", ...mode.split(" ").filter(Boolean), ...option.split(" ").filter(Boolean), "--", ...path];
      const expected = native(args, false);
      const actual = await git.run(args, { accept: "any" });
      assert.equal(actual.exitCode, expected.status, args.join(" "));
      assert.deepEqual(Buffer.from(actual.stdoutBytes), expected.stdout, args.join(" "));
      checked++;
    }
  }
}
console.log(`${checked} ls-files comparisons passed`);
