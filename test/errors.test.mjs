import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { GitCommandError, RefsRejectedError } from "../dist/index.js";
import { gitIn, newRepo, tempDir } from "./helpers.mjs";

/** An installed git tells no codes, only messages. */
const own = !process.env.GIT_BINARY;

async function fails(call, code, message, exitCode) {
  await assert.rejects(call, (e) => {
    if (own) assert.equal(e.code, code, `${e.code}: ${e.message}`);
    if (message instanceof RegExp) assert.match(e.message, message);
    else assert.equal(e.message, message);
    if (exitCode !== undefined) assert.equal(e.exitCode, exitCode);
    return true;
  });
}

test("a failure says what kind it is", { skip: !own }, async () => {
  const { dir, repo, write } = await newRepo();
  write("f", "1\n");
  await repo.add();
  const first = await repo.commit("one");
  await fails(repo.commit("again"), "NOTHING_TO_COMMIT", "nothing to commit, working tree clean", 1);
  await fails(repo.commit({ message: "", allowEmpty: true }), "ABORTED", "Aborting commit due to empty commit message.");
  await fails(repo.switch("nope"), "REVISION_NOT_FOUND", "invalid reference: nope");
  await fails(repo.log({ revisions: "nope" }), "REVISION_NOT_FOUND", "bad revision 'nope'");
  await fails(repo.archive("nope"), "REVISION_NOT_FOUND", "not a valid object name: nope");
  await fails(repo.stashApply(3), "REVISION_NOT_FOUND", "stash@{3} is not a valid reference");
  await fails(repo.deleteBranch("nope"), "REF_NOT_FOUND", "branch 'nope' not found");
  await fails(repo.deleteTag("nope"), "REF_NOT_FOUND", "tag 'nope' not found.");
  await fails(repo.add("nope"), "NOT_FOUND", "pathspec 'nope' did not match any files");
  await fails(repo.restore("nope"), "NOT_FOUND", /^pathspec 'nope' did not match/);
  await fails(repo.blame("nope"), "NOT_FOUND", "no such path 'nope' in HEAD");
  await fails(repo.removeRemote("nope"), "NOT_FOUND", "No such remote: 'nope'", 2);
  await fails(repo.createBranch("a..b"), "REF_INVALID", "'a..b' is not a valid branch name");
  await fails(repo.createBranch("main"), "ALREADY_EXISTS", "a branch named 'main' already exists");
  await fails(repo.updateRef("refs/heads/main", first.oid, { expected: "1".repeat(40) }), "REF_CONFLICT", /but expected 1{40}$/);
  await fails(repo.deleteBranch("main"), "IN_USE", /^cannot delete branch 'main' used by worktree at /);
  await fails(repo.setConfig("plain", 1), "INVALID_ARGUMENT", "key does not contain a section: plain");
  await fails(repo.apply("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-other\n+new\n"), "PATCH_REJECTED", "patch failed: f:1\nf: patch does not apply");
  await fails(repo.run(["nope"]), "USAGE", /^git: 'nope' is not a git command/);
  await fails(repo.run(["status", "--nope"]), "USAGE", "unknown option `nope'", 129);
  await fails(gitIn(dir).open("nowhere"), "NOT_FOUND", /^no such directory: /);

  fs.writeFileSync(path.join(dir, ".git/index.lock"), "");
  await fails(repo.add(), "LOCKED", /index\.lock': File exists\.$/);
  fs.unlinkSync(path.join(dir, ".git/index.lock"));

  fs.mkdirSync(path.join(dir, ".git/hooks"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git/hooks/pre-commit"), "#!/bin/sh\necho not on my watch >&2\nexit 1\n", { mode: 0o755 });
  await fails(repo.commit({ message: "hook", allowEmpty: true }), "HOOK_REJECTED", "not on my watch");
  fs.unlinkSync(path.join(dir, ".git/hooks/pre-commit"));
});

test("a ref update cannot turn into a deletion or lose an expected value", async () => {
  for (const [objectFormat, refFormat] of [["sha1", "files"], ["sha256", "reftable"]]) {
    const { repo } = await newRepo({ objectFormat, refFormat });
    const one = await repo.commit({ message: "one", allowEmpty: true });
    const two = await repo.commit({ message: "two", allowEmpty: true });
    const name = "refs/heads/saved";
    await repo.updateRef(name, "HEAD~", { expected: null });
    const zero = "0".repeat(one.oid.length);
    for (const value of ["", zero]) {
      await assert.rejects(repo.deleteRef(name, value), { code: "INVALID_ARGUMENT" });
      await assert.rejects(repo.updateRef(name, value, { expected: null }), { code: "INVALID_ARGUMENT" });
      await assert.rejects(repo.updateRef(name, two.oid, { expected: value }), { code: "INVALID_ARGUMENT" });
    }
    await assert.rejects(repo.deleteRef(name, null), { code: "INVALID_ARGUMENT" });
    assert.equal(await repo.resolve(name), one.oid);
    await assert.rejects(repo.deleteRef(name, two.oid));
    assert.equal(await repo.resolve(name), one.oid);
    await repo.updateRef(name, two.oid, { expected: one.oid });
    await repo.deleteRef(name, two.oid);
    assert.equal(await repo.resolve(name), null);
    await repo.updateRef(name, one.oid, { expected: null });
    await repo.run(["update-ref", name, zero, one.oid]);
    assert.equal(await repo.resolve(name), null);
  }
});

test("an empty restore source leaves local changes in place", async () => {
  const { repo, write, read } = await newRepo();
  write("f", "staged");
  await repo.add();
  write("f", "edited");
  await assert.rejects(repo.restore("f", { source: "" }), { code: "INVALID_ARGUMENT" });
  assert.equal(read("f"), "edited");
  await repo.restore("f");
  assert.equal(read("f"), "staged");
});

test("combining work that does not go together", { skip: !own }, async () => {
  const { repo, write } = await newRepo();
  write("f", "1\n");
  await repo.add();
  await repo.commit("one");
  await repo.switch("side", { create: true });
  write("f", "side\n");
  await repo.commit({ message: "side", all: true });
  await repo.switch("main");
  write("f", "mine\n");
  const inTheWay = (verb, next) => `Your local changes to the following files would be overwritten by ${verb}:\n\tf\nPlease commit your changes or stash them before you ${next}.\nAborting`;
  await fails(repo.switch("side"), "WOULD_OVERWRITE", inTheWay("checkout", "switch branches"));
  await fails(repo.merge("side"), "WOULD_OVERWRITE", inTheWay("merge", "merge"));
  await repo.commit({ message: "mine", all: true });
  await fails(repo.deleteBranch("side"), "NOT_MERGED", "the branch 'side' is not fully merged");
  await fails(repo.merge("side", { fastForward: "only" }), "MERGE_FAILED", "Not possible to fast-forward, aborting.");
  await fails(repo.merge("nope"), "REVISION_NOT_FOUND", "merge: nope - not something we can merge", 1);

  // Conflicts are an answer of `merge`, and a failure of the command.
  assert.deepEqual((await repo.merge("side")).conflicts, ["f"]);
  await fails(repo.commit("too early"), "MERGE_CONFLICT", /because you have unmerged files\./);
  await repo.resume("merge", "abort");
  await fails(repo.run(["merge", "side"]), "MERGE_CONFLICT", "Automatic merge failed; fix conflicts and then commit the result.");
  await repo.reset("HEAD", "hard");
  await fails(repo.run(["rebase", "side"]), "MERGE_CONFLICT", /^could not apply /);
  const r = await repo.run(["rebase", "--continue"], { accept: "any" });
  assert.deepEqual([r.exitCode, r.code], [1, "MERGE_CONFLICT"]);
  await repo.resume("rebase", "abort");
  assert.equal((await repo.run(["status"])).code, null);
});

test("invalid clone and fetch selections stop before creating files or updating refs", async () => {
  const { repo, dir } = await newRepo();
  const one = await repo.commit({ message: "one", allowEmpty: true });
  const root = tempDir();
  const git = gitIn(root);
  const copy = await git.clone(dir, "copy");
  const two = await repo.commit({ message: "two", allowEmpty: true });
  const invalid = { code: "INVALID_ARGUMENT" };
  for (const depth of [0, -1, 1.5, NaN, Infinity, 2 ** 31]) {
    await assert.rejects(git.clone(dir, "unused", { depth }), invalid);
    await assert.rejects(copy.fetch({ depth }), invalid);
  }
  for (const key of ["branch", "origin", "filter"]) {
    await assert.rejects(git.clone(dir, "unused", { [key]: "" }), invalid);
  }
  await assert.rejects(git.init("unused", { initialBranch: "" }), invalid);
  assert.equal(fs.existsSync(path.join(root, "unused")), false);
  assert.equal(await copy.resolve("origin/main"), one.oid);
  await copy.fetch();
  assert.equal(await copy.resolve("origin/main"), two.oid);
});

test("empty remote selections never fall back to the default branch or remote", async () => {
  const { repo, dir } = await newRepo();
  const one = await repo.commit({ message: "one", allowEmpty: true });
  const git = gitIn(tempDir());
  const hub = await git.clone(dir, "hub.git", { bare: true });
  const copy = await git.clone(hub.directory, "copy");
  const two = await repo.commit({ message: "two", allowEmpty: true });
  await repo.push({ remote: hub.directory, refspecs: "main" });
  await copy.createTag("local-only");
  await copy.updateRef("refs/remotes/origin/stale", one.oid);
  const calls = {
    force: () => copy.push({ refspecs: [], force: true }),
    tags: () => copy.push({ remote: "origin", refspecs: [], tags: true }),
    push: () => copy.push({ remote: "", force: true }),
    empty: () => copy.push({ refspecs: "" }),
    fetch: () => copy.fetch({ refspecs: [], prune: true }),
    mixed: () => copy.fetch({ refspecs: ["main", ""] }),
    remote: () => copy.fetch({ remote: "" }),
    all: () => copy.fetch({ all: true, refspecs: [] }),
    filtered: () => copy.fetch({ all: true, refspecs: ["main"] }),
    named: () => copy.fetch({ all: true, remote: "origin" }),
    pull: () => copy.pull({ branch: "" }),
  };
  for (const [name, call] of Object.entries(calls)) await assert.rejects(call(), { code: "INVALID_ARGUMENT" }, name);
  assert.equal(await hub.resolve("main"), two.oid);
  assert.equal(await hub.resolve("refs/tags/local-only"), null);
  assert.equal(await copy.resolve("HEAD"), one.oid);
  assert.equal(await copy.resolve("origin/main"), one.oid);
  assert.equal(await copy.resolve("origin/stale"), one.oid);
  assert.equal((await copy.fetch({ all: true }))[0].newOid, two.oid);
  await copy.pull();
  assert.equal(await copy.resolve("HEAD"), two.oid);
});

test("fetch reports the refspecs supplied before the call was queued", async () => {
  const { repo } = await newRepo();
  const one = await repo.commit({ message: "one", allowEmpty: true });
  const refspecs = ["main:copy"];
  const pending = repo.fetch({ remote: ".", refspecs });
  refspecs[0] = "other:copy";
  assert.deepEqual(await pending, [{ from: "main", to: "refs/heads/copy", status: "new", oldOid: null, newOid: one.oid }]);
  assert.equal(await repo.resolve("copy"), one.oid);
});

test("tags and excluded refs do not take the next FETCH_HEAD entry", async () => {
  const { repo, dir } = await newRepo();
  const first = await repo.commit({ message: "one", allowEmpty: true });
  await repo.createTag("v1");
  await repo.createBranch("skip");
  const second = await repo.commit({ message: "two", allowEmpty: true });
  const { repo: copy } = await newRepo();

  const tagged = await copy.fetch({ remote: dir, refspecs: ["tag", "v1", "main"] });
  assert.deepEqual(tagged.map((u) => [u.from, u.to, u.newOid]), [
    ["refs/tags/v1", "refs/tags/v1", first.oid],
    ["main", "FETCH_HEAD", second.oid],
  ]);
  const selected = await copy.fetch({ remote: dir, refspecs: ["refs/heads/skip", "refs/heads/main", "^refs/heads/sk*"] });
  assert.deepEqual(selected.map((u) => [u.from, u.to, u.newOid]), [["refs/heads/main", "FETCH_HEAD", second.oid]]);
  const short = await copy.fetch({ remote: dir, refspecs: ["skip", "main", "^refs/heads/skip"] });
  assert.deepEqual(short.map((u) => [u.from, u.newOid]), [["main", second.oid]]);
  // A negative refspec is matched against the resolved name, never the shorthand.
  const both = await copy.fetch({ remote: dir, refspecs: ["skip", "main", "^skip"] });
  assert.deepEqual(both.map((u) => [u.from, u.newOid]), [["skip", first.oid], ["main", second.oid]]);
});

test("fetch and push say what moved from where to where", async () => {
  const { repo, write } = await newRepo();
  const dir = tempDir();
  write("f", "1\n");
  await repo.add();
  const one = await repo.commit("one");
  await repo.createTag("v1", { message: "v1" });
  const git = gitIn(dir);
  await git.init("hub.git", { bare: true });
  await repo.addRemote("origin", path.join(dir, "hub.git"));
  const [m, t] = await repo.push({ refspecs: ["main", "v1"], setUpstream: true });
  assert.deepEqual(m, { from: "refs/heads/main", to: "refs/heads/main", status: "new", oldOid: null, newOid: one.oid });
  assert.deepEqual([t.from, t.to, t.status], ["refs/tags/v1", "refs/tags/v1", "new"]);

  const other = await git.clone("hub.git", "other");
  const two = await repo.commit({ message: "two", allowEmpty: true });
  assert.deepEqual(await repo.push(), [{ from: "refs/heads/main", to: "refs/heads/main", status: "updated", oldOid: one.oid, newOid: two.oid }]);
  await repo.push({ refspecs: ["HEAD:refs/heads/side"] });
  assert.deepEqual(await other.fetch(), [
    { from: "refs/heads/main", to: "refs/remotes/origin/main", status: "updated", oldOid: one.oid, newOid: two.oid },
    { from: "refs/heads/side", to: "refs/remotes/origin/side", status: "new", oldOid: null, newOid: two.oid },
  ]);
  const named = await other.fetch({ refspecs: ["main", "side:copy"] });
  assert.deepEqual(named.map((u) => [u.from, u.to]), [["main", "FETCH_HEAD"], ["side", "refs/heads/copy"]]);
  assert.deepEqual(await repo.push({ refspecs: ["side"], delete: true }), [{ from: null, to: "refs/heads/side", status: "deleted", oldOid: null, newOid: null }]);
  assert.deepEqual(await other.fetch({ prune: true }), [{ from: "refs/heads/side", to: "refs/remotes/origin/side", status: "deleted", oldOid: two.oid, newOid: null }]);

  const mine = await other.commit({ message: "mine", allowEmpty: true, amend: true });
  await assert.rejects(other.push({ refspecs: ["main", "main:extra"] }), (e) => {
    assert.ok(e instanceof RefsRejectedError);
    const [no, yes] = ["main", "extra"].map((n) => e.updates.find((u) => u.to === `refs/heads/${n}`));
    assert.deepEqual([no.status, no.newOid, no.reason], ["rejected", mine.oid, "non-fast-forward"]);
    assert.equal(yes.status, "new");
    assert.equal(e.message, "refs/heads/main was rejected: non-fast-forward");
    return !own || e.code === "PUSH_REJECTED";
  });
  await repo.commit({ message: "three", allowEmpty: true });
  await repo.push({ force: true });
  await other.run(["update-ref", "refs/remotes/origin/main", mine.oid]);
  await assert.rejects(other.fetch({ refspecs: ["main:refs/remotes/origin/main"] }), (e) => e instanceof RefsRejectedError && e.updates[0].reason === "non-fast-forward" && (!own || e.code === "REF_CONFLICT"));
  await assert.rejects(other.run(["push"]), (e) => e instanceof GitCommandError && (!own || e.code === "PUSH_REJECTED"));
  await assert.rejects(git.clone("nothing", "x"), (e) => !own || e.code === "NOT_A_REPOSITORY");
});
