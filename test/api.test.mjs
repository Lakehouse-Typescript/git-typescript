import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { inspect } from "node:util";
import { clone, createGit, GitCommandError, init, open } from "../dist/index.js";
import { author, gitIn, newRepo, tempDir, writeFile } from "./helpers.mjs";

const own = !process.env.GIT_BINARY;

/** Two branches that both change `f`. */
async function forked() {
  const r = await newRepo();
  r.write("f", "base\n");
  r.write("g", "kept\n");
  await r.repo.add();
  await r.repo.commit("base");
  await r.repo.switch("side", { create: true });
  r.write("f", "theirs\n");
  await r.repo.commit({ message: "side", all: true });
  await r.repo.switch("main");
  r.write("f", "ours\n");
  await r.repo.commit({ message: "main", all: true });
  return r;
}

test("UTF-8 reads preserve a leading U+FEFF in the index and commit", async () => {
  const { repo, write } = await newRepo();
  const text = "\uFEFFtitle\n";
  write("note", text);
  await repo.add("note");
  assert.equal(await repo.readTextFile("", "note"), text);
  await repo.commit("save text");
  assert.equal(await repo.readTextFile("HEAD", "note"), text);
});

test("paths stand for themselves", async () => {
  const { repo, write } = await newRepo();
  const odd = ["*.txt", "[a].txt", ":x", "a.txt", "-n", "sp ace", "ü.txt"];
  for (const name of odd) write(name, `${name}\n`);
  await repo.add("*.txt");
  assert.deepEqual(await repo.listFiles(), ["*.txt"]);
  await repo.add(["[a].txt", ":x", "-n"]);
  assert.deepEqual((await repo.status()).untracked, ["a.txt", "sp ace", "ü.txt"]);
  await repo.add({ pathspec: "*.txt" });
  assert.deepEqual((await repo.status()).untracked, ["sp ace"]);
  assert.deepEqual(await repo.clean({ dryRun: true }), ["sp ace"]);
  await repo.add();
  await repo.commit("all of them");
  for (const name of odd) write(name, "changed\n");
  assert.deepEqual((await repo.diff({ paths: "*.txt" })).map((f) => f.newPath), ["*.txt"]);
  assert.deepEqual((await repo.diff({ paths: [{ pathspec: "*.txt" }, { pathspec: ":(exclude)a*" }] })).map((f) => f.newPath), ["*.txt", "[a].txt", "ü.txt"]);
  await repo.restore([":x", "-n"]);
  await repo.commit({ message: "one", paths: "[a].txt" });
  assert.deepEqual((await repo.status()).entries.map((e) => e.path).sort(), ["*.txt", "a.txt", "sp ace", "ü.txt"]);
  assert.deepEqual((await repo.log({ paths: "[a].txt" })).map((c) => c.subject), ["one", "all of them"]);
  assert.deepEqual((await repo.log({ paths: "[a].txt", follow: true })).map((c) => c.subject), ["one", "all of them"]);
  await assert.rejects(repo.add("n*pe"), (e) => /^pathspec 'n\*pe' did not match any files$/.test(e.message) && (!own || e.code === "NOT_FOUND"));
  assert.deepEqual((await repo.grep("changed", { paths: "[a].txt" })).map((m) => m.path), ["[a].txt"]);
});

test("typed paths keep their own matching rules when the environment sets Git defaults", async () => {
  const { dir, repo, write, read } = await newRepo();
  for (const name of ["a", "A", "[a]", "dir/a"]) write(name, "first\n");
  const withEnv = (env) => gitIn(dir, { env: { ...repo.git.options.env, ...env } }).open(dir);
  const insensitive = await withEnv({ GIT_ICASE_PATHSPECS: "1" });
  await insensitive.add("a");
  assert.deepEqual(await repo.listFiles(), ["a"]);
  assert.deepEqual(await insensitive.clean({ dryRun: true, paths: "a" }), []);
  await repo.add();
  await repo.commit("first");
  write("A", "upper\n");
  write("a", "lower\n");
  await insensitive.restore("a");
  assert.equal(read("A"), "upper\n");
  assert.deepEqual((await insensitive.status({ paths: "a" })).entries, []);
  assert.deepEqual(await insensitive.diff({ paths: "a" }), []);
  assert.equal(await insensitive.patch({ paths: "a" }), "");
  assert.deepEqual(await insensitive.grep("upper", { paths: "a" }), []);
  await insensitive.commit({ message: "upper", paths: "A" });
  assert.deepEqual((await insensitive.log({ paths: "a" })).map((c) => c.subject), ["first"]);
  assert.deepEqual(await Array.fromAsync(insensitive.walk({ paths: "a" }), (c) => c.subject), ["first"]);
  assert.deepEqual(await insensitive.listFiles({ paths: { pathspec: ":(icase)a" } }), ["A", "a"]);
  assert.equal((await insensitive.run(["ls-files", "--", "a"])).stdout, "A\na\n");

  for (const key of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS"]) {
    const configured = await withEnv({ [key]: "1" });
    assert.deepEqual(await configured.listFiles({ paths: "[a]" }), ["[a]"], key);
    assert.deepEqual(await configured.listFiles({ paths: { pathspec: "*a" } }), ["a", "dir/a"], key);
  }
});

test("clean reports only removed paths when another repository stays in place", async () => {
  const { repo, write, read } = await newRepo();
  await repo.git.init("out/keep");
  write("out/keep/file", "safe");
  write("out/foo", "one");
  write("out/bar\nxyz", "two");
  const paths = ["out/bar\nxyz", "out/foo"];
  assert.deepEqual((await repo.clean({ directories: true, dryRun: true })).sort(), paths);
  assert.equal(read("out/foo"), "one");
  assert.deepEqual((await repo.clean({ directories: true })).sort(), paths);
  assert.equal(read("out/keep/file"), "safe");
  assert.deepEqual(await repo.clean({ directories: true, dryRun: true }), []);
});

test("an empty path list never selects the whole repository", async () => {
  const { repo, write, read } = await newRepo();
  write("tracked", "base");
  await repo.add();
  await repo.commit("base");
  write("tracked", "edited");
  write("untracked", "keep");
  const before = await repo.status();
  const paths = [];
  const calls = {
    clean: () => repo.clean({ paths }),
    add: () => repo.add(paths, { updateOnly: true }),
    commit: () => repo.commit({ message: "wrong files", paths, all: true }),
    stash: () => repo.stash({ paths, includeUntracked: true }),
    remove: () => repo.remove(paths),
    restore: () => repo.restore(paths),
    updateSubmodules: () => repo.updateSubmodules({ paths }),
    status: () => repo.status({ paths }),
    listFiles: () => repo.listFiles({ paths }),
    log: () => repo.log({ paths }),
    walk: () => repo.walk({ paths }).next(),
    diff: () => repo.diff({ paths }),
    patch: () => repo.patch({ paths }),
    patchBytes: () => repo.patchBytes({ paths }),
    grep: () => repo.grep("edited", { paths }),
    archive: () => repo.archive("HEAD", { paths }),
  };
  for (const [name, call] of Object.entries(calls)) await assert.rejects(call(), { code: "INVALID_ARGUMENT" }, name);
  assert.deepEqual(await repo.status(), before);
  assert.equal(read("tracked"), "edited");
  assert.equal(read("untracked"), "keep");
  assert.deepEqual(await repo.clean({ dryRun: true }), ["untracked"]);
});

test("empty and NUL paths reject the entire selection before a change", async () => {
  const { repo, write, read } = await newRepo();
  write("keep", "keep");
  for (const bad of ["", "x\0y", { pathspec: "" }, { pathspec: "*\0" }, null]) {
    await assert.rejects(repo.clean({ paths: bad }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(repo.clean({ paths: ["keep", bad] }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(repo.add(["keep", bad]), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(read("keep"), "keep");
  assert.deepEqual(await repo.listFiles(), []);
});

test("an empty revision list never selects HEAD or the upstream", async () => {
  const { repo, write, read } = await newRepo();
  write("f", "base");
  await repo.add();
  const base = await repo.commit("base");
  await repo.switch("next", { create: true });
  write("f", "next");
  await repo.commit({ message: "next", all: true });
  await repo.switch("main");
  await repo.setUpstream("main", "next");
  const calls = {
    merge: () => repo.merge([]),
    rebase: () => repo.rebase("next", { onto: "" }),
    cherryPick: () => repo.cherryPick([]),
    revert: () => repo.revert([]),
    log: () => repo.log({ revisions: [] }),
    walk: () => repo.walk({ revisions: [] }).next(),
  };
  for (const [name, call] of Object.entries(calls)) await assert.rejects(call(), { code: "INVALID_ARGUMENT" }, name);
  assert.equal(await repo.resolve("HEAD"), base.oid);
  assert.equal(read("f"), "base");
  assert.deepEqual((await repo.log()).map((c) => c.subject), ["base"]);
  assert.equal((await repo.merge(["next"])).status, "fast-forward");
  assert.equal(read("f"), "next");
});

test("queued changes keep the paths selected at the time of the call", async () => {
  const { repo, write, read } = await newRepo();
  write("a", "base");
  write("b", "base");
  await repo.add();
  await repo.commit("base");
  write("a", "edit");
  write("b", "edit");
  write("keep", "keep");
  write("drop", "drop");

  const paths = ["a"];
  const commit = repo.commit({ paths, message: "only a" });
  paths[0] = "b";
  const stash = repo.stash({ paths });
  paths[0] = "drop";
  const clean = repo.clean({ paths });
  paths.length = 0;

  const [head, saved, removed] = await Promise.all([commit, stash, clean]);
  assert.equal(await repo.readTextFile(head.oid, "a"), "edit");
  assert.equal(await repo.readTextFile(head.oid, "b"), "base");
  assert.equal(await repo.readTextFile(saved.oid, "b"), "edit");
  assert.equal(read("b"), "base");
  assert.deepEqual(removed, ["drop"]);
  assert.equal(read("keep"), "keep");
});

test("reusing commit options cannot change messages already in the queue", async () => {
  const { repo } = await newRepo();
  const options = { message: "one", allowEmpty: true };
  const one = repo.commit(options);
  options.message = "two";
  const two = repo.commit(options);
  options.message = "unused";
  options.signal = AbortSignal.abort();
  const commits = await Promise.all([one, two]);
  assert.deepEqual(commits.map((c) => c.message), ["one", "two"]);
  assert.deepEqual((await repo.log()).map((c) => c.message), ["two", "one"]);
});

test("merge and grep report the options used by the command", async () => {
  const { repo, write } = await newRepo();
  write("f", "one\n");
  await repo.add();
  await repo.commit("one");
  await repo.switch("side", { create: true });
  write("f", "two\n");
  const two = await repo.commit({ message: "two", all: true });
  await repo.switch("main");

  const grep = { revision: "side" };
  const hits = repo.grep("two", grep);
  grep.revision = "main";
  assert.deepEqual(await hits, [{ path: "f", revision: "side", line: 1, column: 1, text: "two" }]);

  const options = { squash: false };
  const merge = repo.merge("side", options);
  options.squash = true;
  options.signal = AbortSignal.abort();
  assert.deepEqual(await merge, { status: "fast-forward", head: two.oid, conflicts: [] });
});

test("a long list of paths matches whole components and accounts for every argument", async () => {
  const { dir, repo, write } = await newRepo();
  const files = Array.from({ length: 32 }, (_, i) => `src/${i}/file`);
  const paths = [...files, "src/1", "src/1/file", "src/./1", "doc", "literal/*.txt"];
  const selected = [...files, "src/1/sub/other", "doc/sub/page", "literal/*.txt"].sort();
  for (const name of [...selected, "src/10/other", "docs/page", "literal/other.txt"]) write(name, "one\n");
  await repo.add(paths);
  assert.deepEqual(await repo.listFiles(), selected);
  await repo.add();
  assert.deepEqual(await repo.listFiles({ paths }), selected);
  const git = gitIn(dir);
  const listed = await git.run(["--literal-pathspecs", "ls-files", "--error-unmatch", "--", ...paths]);
  assert.equal(listed.stdout, selected.join("\n") + "\n");
  await assert.rejects(repo.add([...paths, "src/1/missing"]), /pathspec 'src\/1\/missing' did not match/);
  assert.deepEqual(await repo.listFiles({ paths: [...files, { pathspec: ":(exclude)src/1" }] }), files.filter((p) => p !== "src/1/file").sort());
});

test("values never turn into options", async () => {
  const { dir, repo } = await forked();
  const bad = `--exec=touch ${path.join(dir, "gotcha")}`;
  const calls = {
    switch: () => repo.switch("--detach"), merge: () => repo.merge(["side", bad]), rebase: () => repo.rebase(bad), onto: () => repo.rebase("side", { branch: bad }), cherryPick: () => repo.cherryPick(bad),
    revert: () => repo.revert(bad), reset: () => repo.reset(bad, "hard"), describe: () => repo.describe(bad), archive: () => repo.archive("--output=x"), blame: () => repo.blame("f", { revision: bad }),
    grep: () => repo.grep("x", { revision: "--open-files-in-pager=touch x" }), fetch: () => repo.fetch({ remote: "--upload-pack=touch x" }), refspec: () => repo.push({ remote: "origin", refspecs: ["--receive-pack=touch x"] }), pull: () => repo.pull({ branch: "--upload-pack=touch x" }),
  };
  for (const [name, call] of Object.entries(calls)) await assert.rejects(call(), { code: "INVALID_ARGUMENT", message: /cannot start with a dash/ }, name);
  for (const revision of ["--all", "--output=x", "--no-index"]) {
    await assert.rejects(repo.log({ revisions: revision }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(repo.diff({ from: revision, to: "HEAD" }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(repo.addRemote("--mirror", "x"), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(fs.readdirSync(dir).sort(), [".git", "f", "g"]);
});

test("changes that are asked for at the same time follow each other", async () => {
  const { repo, write } = await newRepo();
  const names = Array.from({ length: 12 }, (_, i) => `f${i}`);
  await Promise.all(names.map(async (n) => {
    write(n, n);
    await repo.add(n);
  }));
  assert.deepEqual(await repo.listFiles(), [...names].sort());
  const [first, state, ...rest] = await Promise.all([repo.commit("one"), repo.status(), ...names.map((n) => repo.createTag(n)), repo.commit({ message: "two", allowEmpty: true })]);
  assert.equal(first.subject, "one");
  assert.ok(state.entries.length === 0 || state.entries.length === 12);
  assert.equal(rest.at(-1).subject, "two");
  // One that fails holds up nobody.
  const all = await Promise.allSettled([repo.switch("nope"), repo.createBranch("b"), repo.switch("b")]);
  assert.deepEqual(all.map((r) => r.status), ["rejected", "fulfilled", "fulfilled"]);
  assert.equal((await repo.status()).branch, "b");
  // And neither does one that gives up while it waits.
  const stop = new AbortController();
  const calls = [repo.commit({ message: "three", allowEmpty: true }), repo.commit({ message: "never", allowEmpty: true, signal: stop.signal }), repo.commit({ message: "four", allowEmpty: true })];
  stop.abort();
  await assert.rejects(calls[1], { name: "AbortError" });
  await Promise.all([calls[0], calls[2]]);
  assert.deepEqual((await repo.log({ maxCount: 2 })).map((c) => c.subject), ["four", "three"]);
});

test("a walk snapshots its query when created and opens the stream on the first read", async () => {
  const { repo, write } = await newRepo();
  write("a", "a");
  await repo.add();
  await repo.commit({ message: "one", date: new Date("2023-01-01Z") });
  write("b", "b");
  await repo.add();
  await repo.commit({ message: "two", date: new Date("2023-01-02Z") });
  const pattern = { pathspec: "a*" };
  const options = { maxCount: 1, revisions: ["main"], paths: [pattern], since: new Date("2022-01-01Z") };
  const history = repo.walk(options);
  options.maxCount = 0;
  options.revisions[0] = "missing";
  options.since.setUTCFullYear(2030);
  pattern.pathspec = "b*";
  write("a", "later");
  await repo.commit({ message: "three", all: true, date: new Date("2023-01-03Z") });
  assert.deepEqual(await Array.fromAsync(history, (c) => c.subject), ["three"]);
});

test("log and walk agree on pagination and reject invalid bounds", async () => {
  const { repo } = await newRepo();
  for (const message of ["one", "two", "three"]) await repo.commit({ message, allowEmpty: true });
  for (const options of [{ maxCount: 0 }, { skip: 0, maxCount: 1 }, { skip: 1, maxCount: 1 }, { skip: 3 }]) {
    const commits = await repo.log(options);
    assert.deepEqual(commits.map((c) => c.subject), ["three", "two", "one"].slice(options.skip ?? 0, (options.skip ?? 0) + (options.maxCount ?? 3)));
    assert.deepEqual(await Array.fromAsync(repo.walk(options)), commits);
  }
  for (const field of ["maxCount", "skip", "since", "until"]) {
    const invalid = field === "since" || field === "until" ? [new Date(NaN)] : [-1, 1.5, NaN, Infinity, 2 ** 31];
    for (const value of invalid) {
      const opts = { [field]: value };
      await assert.rejects(repo.log(opts), { code: "INVALID_ARGUMENT" });
      await assert.rejects(repo.walk(opts).next(), { code: "INVALID_ARGUMENT" });
    }
  }
});

test("history cancellation uses the original signal even for buffered commits", { skip: !own }, async () => {
  const { repo } = await newRepo();
  for (const message of ["one", "two", "three"]) await repo.commit({ message, allowEmpty: true });
  const stop = new AbortController();
  const options = { signal: stop.signal };
  const walk = repo.walk(options);
  options.signal = undefined;
  assert.equal((await walk.next()).value.subject, "three");
  const why = new Error("stop reading");
  stop.abort(why);
  await assert.rejects(walk.next(), (e) => e === why);
  assert.equal((await walk.next()).done, true);
  await assert.rejects(repo.log({ signal: stop.signal }), (e) => e === why);
  await assert.rejects(repo.walk({ signal: stop.signal }).next(), (e) => e === why);
  assert.equal((await repo.log()).length, 3);
});

test("commands keep input bytes, accepted statuses and error arguments from the call", { skip: !own }, async () => {
  const { repo } = await newRepo();
  const expected = await repo.writeBlob("first");
  const stdin = Buffer.from("..first..").subarray(2, 7);
  const result = repo.run(["hash-object", "--stdin"], { stdin });
  const stream = repo.stream(["hash-object", "--stdin"], { stdin });
  stdin.write("later");
  assert.equal((await result).stdout.trim(), expected);
  assert.equal((await new Response(stream).text()).trim(), expected);

  const shared = new Uint8Array(new SharedArrayBuffer(5));
  shared.set(Buffer.from("first"));
  const pending = repo.run(["hash-object", "--stdin"], { stdin: shared });
  shared.fill(0);
  assert.equal((await pending).stdout.trim(), expected);

  const args = ["rev-parse", "--verify", "missing"];
  const accept = [0];
  const failed = repo.git.run(args, { accept });
  args[2] = "changed";
  accept.push(128);
  await assert.rejects(failed, (e) => {
    assert.ok(e instanceof GitCommandError);
    assert.deepEqual(e.args, ["rev-parse", "--verify", "missing"]);
    return true;
  });
});

test("aborting a stream discards unread output and preserves the reason", { skip: !own }, async () => {
  const { repo } = await newRepo();
  for (const subject of ["first", "second", "third"]) {
    await repo.commit({ message: subject + "\n\n" + "x".repeat(70000), allowEmpty: true });
  }
  const stop = new AbortController();
  const reader = repo.stream(["log", "--format=%B"], { signal: stop.signal }).getReader();
  assert.equal((await reader.read()).done, false);
  const why = new Error("finished reading");
  stop.abort(why);
  await assert.rejects(reader.read(), (e) => e === why);
  await assert.rejects(reader.closed, (e) => e === why);
  assert.equal((await repo.show()).subject, "third");
});

test("history and output while they are read", async () => {
  const { repo } = await newRepo();
  const n = 700;
  let input = "";
  for (let i = 1; i <= n; i++) input += `commit refs/heads/main\nmark :${i}\ncommitter A <a@b> ${1e9 + i} +0000\ndata <<E\nNº ${i}\n\nbody\nE\n${i > 1 ? `from :${i - 1}\n` : ""}\n`;
  await repo.run(["fast-import", "--quiet"], { stdin: input });
  const seen = [];
  for await (const c of repo.walk()) seen.push(c.subject);
  assert.deepEqual(seen, Array.from({ length: n }, (_, i) => `Nº ${n - i}`));
  let some = 0;
  for await (const c of repo.walk({ revisions: "main~10" })) {
    assert.equal(c.subject, `Nº ${n - 10 - some}`);
    if (++some === 3) break;
  }
  await assert.rejects(async () => {
    for await (const _ of repo.walk({ revisions: "nope" })) assert.fail();
  }, (e) => !own || e.code === "REVISION_NOT_FOUND");
  const text = await new Response(repo.stream(["log", "--format=%s"])).text();
  assert.equal(text.split("\n").length, n + 1);
  await assert.rejects(new Response(repo.stream(["cat-file", "blob", "HEAD"])).text(), GitCommandError);
  if (!own) return;
  const stop = new AbortController();
  const reader = repo.stream(["-c", "alias.wait=!echo here; sleep 60", "wait"], { signal: stop.signal }).getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "here\n");
  stop.abort();
  await assert.rejects(async () => {
    while (!(await reader.read()).done);
  }, { name: "AbortError" });
});

test("both sides of a conflict", async () => {
  const { repo, write, read } = await forked();
  assert.equal(await repo.conflict("f"), null);
  const r = await repo.merge("side");
  assert.deepEqual([r.status, r.conflicts], ["conflicts", ["f"]]);
  const c = await repo.conflict("f");
  assert.deepEqual([c.path, ...[c.base, c.ours, c.theirs].map((s) => Buffer.from(s.data).toString())], ["f", "base\n", "ours\n", "theirs\n"]);
  assert.equal(c.ours.mode, 0o100644);

  const [d, ...others] = await repo.diff();
  assert.deepEqual(others, []);
  assert.deepEqual([d.kind, d.oldPath, d.newPath], ["unmerged", "f", "f"]);
  assert.deepEqual(d.hunks[0].lines.map((l) => l.kind[0] + l.text), ["a<<<<<<< HEAD", "cours", "a=======", "atheirs", "a>>>>>>> side"]);
  assert.deepEqual((await repo.diff({ staged: true })).map((f) => [f.kind, f.newPath, f.hunks.length]), [["unmerged", "f", 0]]);

  // Nothing new starts now, and going on needs the conflict solved.
  const inTheWay = (e) => !own || e.code === "IN_PROGRESS";
  for (const start of [() => repo.merge("side"), () => repo.cherryPick("side"), () => repo.revert("HEAD"), () => repo.pull({ remote: ".", branch: "side" }), () => repo.stash(), () => repo.switch("side")]) if (own) await assert.rejects(start(), inTheWay);
  assert.deepEqual(await repo.resume("merge"), { status: "conflicts", head: r.head, conflicts: ["f"] });
  write("f", "both\n");
  await repo.add("f");
  assert.equal((await repo.resume("merge")).status, "done");
  assert.equal(read("f"), "both\n");
  await assert.rejects(repo.resume("merge"), (e) => !own || e.code === "NOT_IN_PROGRESS");
});

test("one side of a conflict can be missing", async () => {
  const { repo, write } = await newRepo();
  write("sub/f", "base\n");
  await repo.add();
  await repo.commit("base");
  await repo.switch("side", { create: true });
  await repo.remove("sub/f");
  write("sub/new", "side\n");
  await repo.add();
  await repo.commit("side");
  await repo.switch("main");
  write("sub/f", "changed\n");
  write("sub/new", "main\n");
  await repo.add();
  await repo.commit("main");
  assert.deepEqual((await repo.merge("side")).conflicts, ["sub/f", "sub/new"]);
  const inside = await repo.git.open(path.join(repo.workTree, "sub"));
  const [f, added] = [await inside.conflict("f"), await inside.conflict("new")];
  assert.deepEqual([f.path, f.base !== null, f.ours !== null, f.theirs], ["sub/f", true, true, null]);
  assert.deepEqual([added.base, added.ours !== null, added.theirs !== null], [null, true, true]);
  assert.deepEqual(await inside.conflict(path.join(repo.workTree, "sub/f")), f);
  assert.equal(await inside.conflict("f/."), null);
  await assert.rejects(inside.conflict("../../f"), { code: "INVALID_ARGUMENT" });
});

test("names for a commit, and none", async () => {
  const { repo, write } = await newRepo();
  write("f", "1\n");
  await repo.add();
  const { oid } = await repo.commit("one");
  assert.equal(await repo.describe(), null);
  assert.equal(await repo.describe("HEAD", { always: true }), oid.slice(0, 7));
  await assert.rejects(repo.describe("nope"), { code: "REVISION_NOT_FOUND" });
  await repo.createTag("light");
  assert.equal(await repo.describe(), null);
  await repo.createTag("v1", { message: "v1" });
  await repo.createTag("w1", { message: "w1" });
  await repo.commit({ message: "two", allowEmpty: true });
  assert.equal(await repo.describe("HEAD", { match: "v*", abbrev: 0 }), "v1");
  assert.match(await repo.describe("HEAD", { exclude: ["v*", "x*"] }), /^w1-1-g[0-9a-f]{7}$/);
  assert.equal(await repo.describe("HEAD~1", { tags: true, match: "l*" }), "light");
  write("f", "2\n");
  assert.match(await repo.describe("HEAD", { dirty: true, match: "v*" }), /^v1-1-g[0-9a-f]{7}-dirty$/);
  await assert.rejects(repo.describe("HEAD~1", { dirty: true }), { code: "INVALID_ARGUMENT" });
});

test("what is put aside", async () => {
  const { repo, write } = await newRepo();
  write("f", "1\n");
  await repo.add();
  await repo.commit("one");
  assert.equal(await repo.stash(), null);
  write("f", "2\n");
  const entry = await repo.stash({ message: "later" });
  assert.deepEqual([entry.index, entry.message, entry.oid], [0, "On main: later", await repo.resolve("stash")]);
  assert.equal(await repo.stash(), null);
  assert.equal((await repo.stashes()).length, 1);
  assert.equal((await repo.stashApply(0, { drop: true })).status, "done");
});

test("an upstream that is gone", async () => {
  const dir = tempDir();
  const git = gitIn(dir);
  const hub = await git.init("hub");
  await hub.commit({ message: "one", allowEmpty: true });
  await hub.createBranch("topic");
  const copy = await git.clone("hub", "copy", { branch: "topic" });
  assert.deepEqual((({ upstream, upstreamGone, ahead }) => [upstream, upstreamGone, ahead])(await copy.status()), ["origin/topic", false, 0]);
  await hub.deleteBranch("topic", { force: true });
  await copy.fetch({ prune: true });
  assert.deepEqual((({ upstream, upstreamGone }) => [upstream, upstreamGone])(await copy.status()), ["origin/topic", true]);
  await copy.switch("main");
  assert.equal((await copy.status()).upstreamGone, false);
});

test("places, settings and undefined options", { skip: !own }, async () => {
  const dir = tempDir();
  const set = { author, env: { HOME: dir, GIT_CONFIG_NOSYSTEM: "1" }, config: { "init.defaultBranch": "main", "user.useConfigOnly": true } };
  const repo = await init(path.join(dir, "one"), { ...set, initialBranch: "trunk", bare: undefined });
  writeFile(repo.directory, "sub/a", "1\n");
  await repo.add();
  await repo.commit({ message: "one", author: undefined, date: undefined, amend: undefined, signal: undefined });
  assert.equal((await repo.status()).branch, "trunk");
  assert.equal((await repo.run(["rev-parse", "--show-prefix"], { cwd: "sub" })).stdout, "sub/\n");
  assert.equal((await repo.run(["rev-parse", "--show-prefix"], { cwd: undefined, signal: undefined })).stdout, "\n");
  assert.equal((await createGit({ ...set, cwd: path.relative(process.cwd(), dir) }).open("one")).directory, repo.directory);
  assert.equal((await repo.git.with({ author: undefined, cwd: undefined }).open(repo.directory)).git.options.author, author);
  assert.equal((await open(path.join(repo.directory, "sub"), set)).workTree, repo.directory);
  const copy = await clone(repo.directory, path.join(dir, "two"), { ...set, depth: undefined, branch: "trunk" });
  assert.equal((await copy.log({ maxCount: undefined, paths: undefined }))[0].author.name, author.name);
  const nobody = await init(path.join(dir, "three"), { ...set, author: undefined });
  await assert.rejects(nobody.commit({ message: "x", allowEmpty: true }), { code: "IDENTITY_MISSING", message: "no email was given and auto-detection is disabled" });
});

test("a result shows and stores its text once", { skip: !own }, async () => {
  const r = await gitIn(tempDir()).run(["version"]);
  assert.equal(JSON.parse(JSON.stringify(r)).stdout, r.stdout);
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(r))).sort(), ["code", "exitCode", "stderr", "stdout"]);
  assert.doesNotMatch(inspect(r), /Uint8Array/);
  assert.equal(new TextDecoder().decode(r.stdoutBytes), r.stdout);
});

test("ls-files collapses an ignored directory reached by a partial pathspec", async (t) => {
  const { dir, write } = await newRepo();
  write(".gitignore", "ignore*\n");
  write("ignoreDir/sub/file", "x");
  write("ignored.txt", "x");
  const git = gitIn(dir);
  const args = ["ls-files", "-oi", "--exclude-standard", "--directory"];
  const list = async (...paths) => (await git.run([...args, ...paths])).stdout;
  assert.equal(await list("--", "*.txt"), "ignoreDir/\nignored.txt\n");
  assert.equal(await list("--", "other/*"), "");
  assert.equal(await list("--no-empty-directory", "--", "*.txt"), "ignored.txt\n");
  const nested = ["--no-empty-directory", "--", "ignoreDir/sub/file"];
  assert.equal(await list(...nested, "other/*"), "ignoreDir/\n");
  await t.test("a single path with a prefix longer than the directory", async (t) => {
    const result = await git.run([...args, ...nested], { accept: "any" });
    if (!own && result.exitCode === 128 && result.stderr.includes("directory entry not superset of prefix")) {
      return t.skip(`installed Git failed internally: ${result.stderr.trim()}`);
    }
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "ignoreDir/\n");
  });
});
