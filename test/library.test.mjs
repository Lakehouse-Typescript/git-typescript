import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { author, gitIn, newRepo, tempDir, writeFile } from "./helpers.mjs";

test("commits, history and status", async () => {
  const { repo, write } = await newRepo();
  let s = await repo.status();
  assert.deepEqual([s.branch, s.head, s.clean], ["main", null, true]);

  write("a.txt", "one\ntwo\n");
  write("dir/ünïcode näme.txt", "x\n");
  s = await repo.status({ untracked: "all" });
  assert.deepEqual(s.untracked, ["a.txt", "dir/ünïcode näme.txt"]);

  await repo.add();
  assert.deepEqual((await repo.status()).entries.map((e) => [e.path, e.staged, e.unstaged]), [["a.txt", "added", null], ["dir/ünïcode näme.txt", "added", null]]);
  const first = await repo.commit({ message: "Fïrst\nstill subject\n\nbody line 1\n\nbody line 2", date: new Date(1700000000000) });
  assert.equal(first.subject, "Fïrst still subject");
  assert.equal(first.body, "body line 1\n\nbody line 2");
  assert.equal(first.author.name, author.name);
  assert.equal(first.committer.date.getTime(), 1700000000000);
  assert.deepEqual(first.parents, []);
  assert.deepEqual(first.refs, ["refs/heads/main"]);

  write("a.txt", "one\n2\nthree\n");
  const second = await repo.commit({ message: "second", all: true });
  assert.deepEqual(second.parents, [first.oid]);
  assert.deepEqual((await repo.log()).map((c) => c.subject), ["second", "Fïrst still subject"]);
  assert.deepEqual((await repo.log({ paths: ["dir"] })).map((c) => c.oid), [first.oid]);
  assert.equal((await repo.log({ grep: "sec" })).length, 1);
  const walked = [];
  for await (const c of repo.walk({}, 1)) walked.push(c.oid);
  assert.deepEqual(walked, [second.oid, first.oid]);

  const amended = await repo.commit({ message: "second, better", amend: true });
  assert.deepEqual(amended.parents, [first.oid]);
  assert.equal((await repo.reflog())[0].previous, second.oid);
});

test("typed history and blame preserve Unicode and explicit follow options", async () => {
  const { repo, write } = await newRepo();
  await repo.setConfig("i18n.logOutputEncoding", "ISO-8859-1");
  await repo.setConfig("log.follow", true);
  write("old", "café\n");
  await repo.add();
  const first = await repo.commit({ message: "café", author: { name: "André", email: "a@example.com" } });
  assert.equal(first.subject, "café");
  assert.equal(first.author.name, "André");
  await repo.move("old", "new");
  await repo.commit("move");
  assert.equal((await repo.run(["log", "-1", "--format=%s", "HEAD~"])).stdoutBytes[3], 0xe9);
  const [line] = await repo.blame("new");
  assert.deepEqual([line.summary, line.author.name, line.text], ["café", "André", "café"]);
  for (const follow of [true, false]) {
    const query = { paths: "new", follow };
    const commits = await repo.log(query);
    assert.deepEqual(commits.map((c) => c.subject), follow ? ["move", "café"] : ["move"]);
    assert.deepEqual(await Array.fromAsync(repo.walk(query)), commits);
  }
});

test("the author that was asked for wins over the surroundings", async () => {
  const { dir, repo } = await newRepo();
  await repo.run(["config", "user.name", "From Settings"]);
  const names = async (r, o) => {
    await r.run(["commit", "-q", "--allow-empty", "-m", "x"], o);
    const [c] = await r.log();
    return [c.author.name, c.committer.email];
  };
  const old = { ...process.env };
  Object.assign(process.env, { GIT_AUTHOR_NAME: "Surroundings", GIT_AUTHOR_EMAIL: "around@example.com", GIT_COMMITTER_EMAIL: "around@example.com" });
  try {
    assert.deepEqual(await names(repo), [author.name, author.email]);
    assert.deepEqual(await names(repo, { env: { GIT_AUTHOR_NAME: "Grace" } }), ["Grace", author.email]);
    const own = await gitIn(dir, { author: undefined }).open(dir);
    if (!process.env.GIT_BINARY) assert.deepEqual(await names(own), ["Surroundings", "around@example.com"]);
  } finally {
    process.env = old;
  }
});

test("diffs as data and as patches", async () => {
  const { repo, write, read } = await newRepo();
  write("a.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n");
  write("b.bin", new Uint8Array([0, 1, 2, 255]));
  write("old name.txt", "same\ncontent\nhere\n");
  await repo.add();
  await repo.commit("base");
  write("a.txt", "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\nxx\n15\n16");
  write("b.bin", new Uint8Array([0, 1, 2, 254]));
  const patch = await repo.patch();
  const d = await repo.diff();
  assert.deepEqual(d.map((f) => [f.kind, f.newPath, f.binary, f.added, f.deleted]), [["modified", "a.txt", false, 3, 2], ["modified", "b.bin", true, 0, 0]]);
  assert.deepEqual(d[0].hunks.map((h) => [h.oldStart, h.oldLines, h.newStart, h.newLines]), [[1, 3, 1, 4], [11, 6, 12, 6]]);
  assert.deepEqual(d[0].hunks[0].lines[0], { kind: "added", text: "0", oldLine: null, newLine: 1 });
  assert.equal(d[0].hunks[1].lines.at(-1).noNewline, true);

  await repo.restore(["a.txt", "b.bin"]);
  assert.equal((await repo.status()).clean, true);
  await repo.apply(patch, { index: true });
  assert.equal(read("a.txt").startsWith("0\n1\n"), true);
  await repo.commit("change");

  await repo.move("old name.txt", "new näme.txt");
  const [r] = await repo.diff({ staged: true });
  assert.deepEqual([r.kind, r.oldPath, r.newPath, r.similarity], ["renamed", "old name.txt", "new näme.txt", 100]);
  assert.equal((await repo.status()).entries[0].from, "old name.txt");
  assert.equal((await repo.diff({ from: "HEAD~1", to: "HEAD" })).length, 2);
});

test("typed patches from subdirectories apply to the same files with diff.relative enabled", async () => {
  const { repo, dir, write, read } = await newRepo();
  write("file", "outside\n");
  write("sub/file", "inside\n");
  await repo.add();
  await repo.commit("base");
  await repo.setConfig("diff.relative", true);
  const nested = await repo.git.open(path.join(dir, "sub"));
  write("sub/file", "updated\n");
  assert.equal((await nested.run(["diff", "--name-only"])).stdout, "file\n");
  assert.deepEqual((await nested.diff({ paths: "file" })).map((f) => f.newPath), ["sub/file"]);
  const patch = await nested.patchBytes({ paths: "file" });
  await nested.restore("file");
  await nested.apply(patch, { index: true });
  assert.equal(read("sub/file"), "updated\n");
  assert.equal(read("file"), "outside\n");
  assert.equal(await nested.readTextFile("", "file"), "updated\n");
});

test("patches preserve non-UTF-8 lines in the worktree and index", async () => {
  const { dir, repo, write } = await newRepo();
  write("notes", "base\n");
  write("other", "base\n");
  await repo.add();
  await repo.commit("base");

  const latin1 = Buffer.from("café\n", "latin1");
  write("notes", latin1);
  write("other", "a real \uFFFD and a café\n");
  await assert.rejects(repo.patch(), { code: "INVALID_ENCODING", message: /patchBytes/ });
  const text = await repo.patch({ paths: "other" });
  assert.match(text, /a real \uFFFD and a café/);
  assert.deepEqual(Buffer.from(await repo.patchBytes({ paths: "other" })), Buffer.from(text));

  const patch = await repo.patchBytes({ paths: "notes" });
  await repo.restore(["notes", "other"]);
  await repo.apply(patch, { index: true });
  assert.deepEqual(fs.readFileSync(path.join(dir, "notes")), latin1);
  assert.deepEqual(Buffer.from(await repo.readFile("", "notes")), latin1);
  assert.deepEqual(await repo.patchBytes({ staged: true }), patch);
  await assert.rejects(repo.patch({ staged: true }), { code: "INVALID_ENCODING" });
  await repo.apply(patch, { index: true, reverse: true });
  assert.equal((await repo.status()).clean, true);
});

test("queued apply keeps the supplied bytes when a buffer is reused", async () => {
  const { repo, write, read } = await newRepo();
  write("f", "base\n");
  await repo.add();
  await repo.commit("base");
  const buffer = Buffer.from("padding--- a/f\n+++ b/f\n@@ -1 +1 @@\n-base\n+first\n");
  const pending = repo.apply(buffer.subarray(7));
  buffer.write("later", buffer.indexOf("first"));
  await pending;
  assert.equal(read("f"), "first\n");
});

test("diff keeps both halves of a type change with the right path", async () => {
  const { repo, write } = await newRepo();
  write("a", "first\nsecond\n");
  write("b", new Uint8Array([0, 1, 2]));
  write("z", "before\n");
  await repo.add();
  await repo.commit("files");

  // Stage links without needing symlink support on the host.
  for (const name of ["a", "b"]) {
    const oid = await repo.writeBlob("target-" + name);
    await repo.run(["update-index", "--cacheinfo", "120000", oid, name]);
  }
  write("z", "after\n");
  await repo.add("z");
  const staged = await repo.diff({ staged: true });
  assert.deepEqual(staged.map((f) => [f.newPath, f.kind, f.binary, f.added, f.deleted]), [
    ["a", "type-changed", false, 1, 2],
    ["b", "type-changed", true, 1, 0],
    ["z", "modified", false, 1, 1],
  ]);
  assert.deepEqual(staged[0].hunks.map((h) => h.lines.map((l) => l.text)), [["first", "second"], ["target-a"]]);
  assert.deepEqual(staged[0].hunks[1].lines[0], { kind: "added", text: "target-a", oldLine: null, newLine: 1, noNewline: true });
  assert.deepEqual(staged[2].hunks[0].lines.map((l) => l.text), ["before", "after"]);
  await repo.commit("links");
  assert.deepEqual(await repo.diff({ from: "HEAD~1", to: "HEAD" }), staged);
  assert.deepEqual((await repo.diff()).map((f) => [f.newPath, f.binary, f.added, f.deleted]), [
    ["a", false, 2, 1],
    ["b", true, 0, 1],
  ]);
});

test("branches, tags and merging", async () => {
  const { repo, write, read } = await newRepo();
  write("f", "a\nb\nc\n");
  await repo.add();
  const base = await repo.commit("base");
  await repo.switch("topic", { create: true });
  write("f", "a\nb\nC\n");
  await repo.commit({ message: "topic", all: true });
  await repo.switch("main");
  assert.equal(await repo.currentBranch(), "main");
  assert.deepEqual(await repo.merge("topic").then((m) => m.status), "fast-forward");
  assert.deepEqual(await repo.merge("topic").then((m) => m.status), "up-to-date");
  await repo.switch("side", { create: true, startPoint: base.oid });
  write("g", "g\n");
  await repo.add("g");
  await repo.commit("side");
  const m = await repo.merge("main", { message: "joined" });
  assert.equal(m.status, "merged");
  assert.equal((await repo.show()).parents.length, 2);

  write("f", "a\nb\nmine\n");
  await repo.commit({ message: "mine", all: true });
  await repo.switch("other", { create: true, startPoint: "main" });
  write("f", "a\nb\nother\n");
  await repo.commit({ message: "other", all: true });
  const clash = await repo.merge("side");
  assert.deepEqual([clash.status, clash.conflicts], ["conflicts", ["f"]]);
  assert.equal((await repo.status()).entries.find((e) => e.path === "f").conflict, "both-modified");
  assert.match(read("f"), /<<<<<<< HEAD\nother\n=======\nmine\n>>>>>>> side/);
  write("f", "a\nb\nboth\n");
  await repo.add("f");
  assert.equal((await repo.resume("merge")).status, "done");
  assert.equal((await repo.status()).clean, true);

  await repo.createTag("v1");
  await repo.createTag("v2", { message: "Second\n\nnotes", target: base.oid });
  const tags = await repo.tags();
  assert.deepEqual(tags.map((t) => [t.name, t.object === null, t.message]), [["v1", true, null], ["v2", false, "Second\n\nnotes"]]);
  assert.equal(tags[1].target, base.oid);
  assert.equal(tags[1].tagger.email, author.email);
  assert.equal(await repo.describe("HEAD"), await repo.describe());
  const b = await repo.branches();
  assert.deepEqual(b.map((x) => [x.name, x.current]), [["main", false], ["other", true], ["side", false], ["topic", false]]);
  await repo.deleteBranch("topic");
  await repo.renameBranch("side", "aside");
  assert.equal(await repo.resolve("side"), null);
  assert.equal(await repo.isAncestor(base.oid, "HEAD"), true);
  assert.equal(await repo.mergeBase("main", "aside"), await repo.resolve("main"));
});

test("rebase, cherry-pick, revert and stash", async () => {
  const { repo, write, read } = await newRepo();
  write("f", "1\n2\n3\n");
  await repo.add();
  await repo.commit("base");
  await repo.switch("topic", { create: true });
  for (const n of ["x", "y"]) {
    write(n, `${n}\n`);
    await repo.add(n);
    await repo.commit(`add ${n}`);
  }
  await repo.switch("main");
  write("f", "1\n2\nthree\n");
  await repo.commit({ message: "three", all: true });
  assert.equal((await repo.rebase("main", { branch: "topic" })).status, "done");
  assert.deepEqual((await repo.log()).map((c) => c.subject), ["add y", "add x", "three", "base"]);
  await repo.switch("main");
  await repo.cherryPick("topic", { recordOrigin: true });
  assert.match((await repo.show()).message, /cherry picked from commit/);
  await repo.revert("HEAD");
  assert.equal((await repo.show()).subject, 'Revert "add y"');

  write("f", "stashed\n");
  write("new", "n\n");
  await repo.stash({ message: "later", includeUntracked: true });
  assert.equal((await repo.status()).clean, true);
  assert.deepEqual((await repo.stashes()).map((s) => s.message), ["On main: later"]);
  await repo.stashApply(0, { drop: true });
  assert.equal(read("f"), "stashed\n");
  assert.equal(read("new"), "n\n");
  assert.deepEqual(await repo.stashes(), []);
  await repo.reset("HEAD", "hard");
  write("f", "clash\n");
  await repo.commit({ message: "clash", all: true });
  await repo.switch("topic");
  write("f", "topic\n");
  await repo.commit({ message: "topic", all: true });
  const c = await repo.cherryPick("main");
  assert.deepEqual([c.status, c.conflicts], ["conflicts", ["f"]]);
  await repo.resume("cherry-pick", "abort");
  assert.equal((await repo.show()).subject, "topic");
});

test("clone, fetch, push and pull between directories", async () => {
  const { repo: origin, dir } = await newRepo();
  writeFile(dir, "f", "1\n");
  await origin.add();
  await origin.commit("one");
  const root = tempDir();
  const git = gitIn(root);
  const bare = await git.clone(dir, "hub.git", { bare: true });
  assert.equal(bare.workTree, null);
  const a = await git.clone(path.join(root, "hub.git"), "a");
  const b = await git.clone(path.join(root, "hub.git"), "b");
  writeFile(a.directory, "f", "2\n");
  const two = await a.commit({ message: "two", all: true });
  assert.deepEqual((await a.push()).map((u) => [u.to, u.status]), [["refs/heads/main", "updated"]]);
  const got = await b.fetch();
  assert.deepEqual(got.map((u) => [u.to, u.status, u.newOid]), [["refs/remotes/origin/main", "updated", two.oid]]);
  assert.deepEqual((await b.branches()).map((x) => [x.upstream, x.ahead, x.behind]), [["origin/main", 0, 1]]);
  assert.equal((await b.status()).behind, 1);
  assert.equal((await b.pull()).status, "done");
  assert.equal(await b.resolve("HEAD"), two.oid);
  await b.commit({ message: "three", allowEmpty: true });
  await a.commit({ message: "drei", allowEmpty: true });
  await b.push();
  await assert.rejects(a.push(), /^RefsRejectedError: refs\/heads\/main was rejected: fetch first$/);
  assert.deepEqual((await a.push({ force: true })).map((u) => u.status), ["forced"]);
  assert.deepEqual((await a.remotes()).map((r) => [r.name, r.url]), [["origin", path.join(root, "hub.git")]]);
  assert.ok((await git.lsRemote(path.join(root, "hub.git"))).some((r) => r.name === "HEAD"));
});

test("reads a complete chart from one revision with directory-relative names and independent bytes", async () => {
  const { repo, write } = await newRepo();
  write("chart/Chart.yaml", "v1");
  write("chart/templates/+ Å.yaml", "v1");
  write("excluded.txt", "outside");
  await repo.add();
  const initial = await repo.commit("feat: add a chart");
  write("chart/Chart.yaml", "v2");
  await repo.commit({ message: "feat: advance the chart", all: true });
  const files = await repo.readTreeFiles(initial.oid, { path: "chart/", maxFiles: 2, maxBytes: 4 });
  assert.deepEqual([...files.keys()], ["Chart.yaml", "templates/+ Å.yaml"]);
  assert.deepEqual(files.get("templates/+ Å.yaml"), await repo.readFile(initial.oid, "chart/templates/+ Å.yaml"));
  files.get("Chart.yaml")[1] = 0;
  assert.equal(new TextDecoder().decode(files.get("templates/+ Å.yaml")), "v1");
  assert.equal(new TextDecoder().decode((await repo.readTreeFiles()).get("chart/Chart.yaml")), "v2");
  await assert.rejects(repo.readTreeFiles("HEAD", { path: "chart", maxBytes: 3 }), /maxBytes/);
  await assert.rejects(repo.readTreeFiles("HEAD", { path: "chart", maxFiles: 1 }), /maxFiles/);
  await assert.rejects(repo.readTreeFiles("HEAD", { maxBytes: -1 }), /maxBytes/);
  await assert.rejects(repo.readTreeFiles("HEAD", { path: "missing" }), { code: "REVISION_NOT_FOUND" });
  const link = await repo.writeTree([{ path: "current", oid: await repo.writeBlob("Chart.yaml"), mode: 0o120000 }]);
  await assert.rejects(repo.readTreeFiles(link), /regular file/);
});

test("a snapshot accepts regular files written with the historical group-writable mode", async () => {
  const { repo } = await newRepo();
  const blob = await repo.writeBlob("name: receipts\n");
  const { stdout } = await repo.run(["mktree"], { stdin: `100664 blob ${blob}\tChart.yaml\n` });
  const tree = stdout.trim();
  assert.equal((await repo.listTree(tree))[0].mode, 0o100664);
  assert.deepEqual((await repo.readTreeFiles(tree)).get("Chart.yaml"), await repo.readFile(tree, "Chart.yaml"));
});

test("objects, files of a revision, blame, grep and config", async () => {
  const { repo, write } = await newRepo();
  write("src/a.txt", "alpha\nbeta\n");
  await repo.add();
  const one = await repo.commit("one");
  write("src/a.txt", "alpha\nBETA\ngämma\n");
  const two = await repo.commit({ message: "two", all: true });
  assert.equal(await repo.readTextFile("HEAD~1", "src/a.txt"), "alpha\nbeta\n");
  assert.deepEqual((await repo.listTree("HEAD", { recursive: true, sizes: true })).map((e) => [e.path, e.size]), [["src/a.txt", 18]]);
  assert.deepEqual((await repo.blame("src/a.txt")).map((l) => [l.oid, l.line, l.text]), [[one.oid, 1, "alpha"], [two.oid, 2, "BETA"], [two.oid, 3, "gämma"]]);
  assert.deepEqual(await repo.grep("^b", { ignoreCase: true }), [{ path: "src/a.txt", line: 2, column: 1, text: "BETA" }]);
  assert.deepEqual((await repo.grep("beta", { revision: "HEAD~1" })).map((m) => m.path), ["src/a.txt"]);

  const blob = await repo.writeBlob("héllo");
  assert.deepEqual(await repo.readObject(blob).then((o) => [o.type, new TextDecoder().decode(o.data)]), ["blob", "héllo"]);
  const tree = await repo.writeTree([{ path: "z", oid: blob }, { path: "a", oid: blob, mode: 0o100755 }]);
  assert.deepEqual((await repo.listTree(tree)).map((e) => e.path), ["a", "z"]);
  await repo.updateRef("refs/custom/x", one.oid, { expected: null });
  assert.ok((await repo.refs("refs/custom/")).some((r) => r.oid === one.oid));
  await assert.rejects(repo.updateRef("refs/custom/x", two.oid, { expected: null }));
  await repo.deleteRef("refs/custom/x");

  await repo.setConfig("demo.key", "välue with = and #");
  assert.equal(await repo.getConfig("demo.key"), "välue with = and #");
  await repo.unsetConfig("demo.key");
  assert.equal(await repo.getConfig("demo.key"), null);
  assert.deepEqual(await repo.fsck(), []);
});

test("file and tree reads use the opened directory, even when the root has the same names", async () => {
  const { dir, repo, write } = await newRepo();
  write("src/main", "root");
  write("app/src/main", "nested");
  await repo.add();
  await repo.commit("base");
  const app = await repo.git.open(path.join(dir, "app"));
  const absolute = path.join(dir, "app/src/main");
  write("app/src/main", "staged");
  await app.add("src/main");
  write("app/src/main", "unstaged");

  assert.equal(await app.readTextFile("HEAD", "src/main"), "nested");
  assert.equal(await app.readTextFile("", "src/main"), "staged");
  assert.equal(await app.readTextFile("HEAD", absolute), "nested");
  assert.equal(await app.readTextFile("", absolute), "staged");
  assert.equal(await app.readTextFile("HEAD", "../src/main"), "root");
  assert.equal(await app.readTextFile("HEAD", "src/../src/main"), "nested");
  for (const name of ["", "src/main\0"]) {
    await assert.rejects(app.readFile("HEAD", name), { code: "INVALID_ARGUMENT" });
    await assert.rejects(app.listTree("HEAD", { path: name }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(app.conflict(name), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(app.readFile("HEAD", "../../src/main"), { code: "INVALID_ARGUMENT" });
  await assert.rejects(app.readFile("", "src/main/."), { code: "REVISION_NOT_FOUND" });
  await assert.rejects(app.readFile("HEAD", "src/main/"), { code: "REVISION_NOT_FOUND" });
  const [file] = await app.listTree("HEAD", { path: "src/" });
  assert.equal(file.path, "src/main");
  assert.equal(file.oid, await repo.resolve("HEAD:app/src/main"));
  assert.equal((await app.listTree("HEAD", { path: path.dirname(absolute) }))[0].oid, file.oid);
  assert.deepEqual(await app.listTree(), await repo.listTree());
  assert.equal((await app.readObject("HEAD:src/main")).oid, await repo.resolve("HEAD:src/main"));
});

test("staged filenames starting with a digit and colon are literal, even during a conflict", async () => {
  const { repo, write } = await newRepo();
  write("f", "ordinary");
  for (let stage = 0; stage <= 3; stage++) write(`${stage}:f`, `literal ${stage}`);
  await repo.add();
  assert.equal(await repo.readTextFile("", "0:f"), "literal 0");
  const oid = await repo.writeBlob("conflict");
  await repo.run(["update-index", "--index-info"], { stdin: `0 ${"0".repeat(oid.length)}\tf\n100644 ${oid} 2\tf\n` });
  for (let stage = 0; stage <= 3; stage++) assert.equal(await repo.readTextFile("", `${stage}:f`), `literal ${stage}`);
  assert.equal((await repo.readObject(":2:f")).oid, oid);
  await assert.rejects(repo.readFile("", "f"), { code: "REVISION_NOT_FOUND" });
});

test("grep keeps newlines in paths and separates revisions from filenames", async () => {
  const { repo, write } = await newRepo();
  const name = "src/東京\npart:two.txt";
  write(name, "a hit\nhit again");
  write("main", "unrelated\n");
  write("z", "last hit\n");
  await repo.add();
  await repo.commit("base");
  const hits = [
    { path: name, line: 1, column: 3, text: "a hit" },
    { path: name, line: 2, column: 1, text: "hit again" },
    { path: "z", line: 1, column: 6, text: "last hit" },
  ];
  assert.deepEqual(await repo.grep("hit"), hits);
  write(name, "changed\n");
  assert.deepEqual(await repo.grep("hit", { revision: "main" }), hits.map((h) => ({ ...h, revision: "main" })));
  assert.deepEqual(await repo.grep("hit", { paths: name }), []);
});

test("blame returns the original filename across a rename with either core.quotePath setting", async () => {
  const { repo, write } = await newRepo();
  const name = 'src/東京\n"quoted"\\tab\t.txt';
  write(name, "first\nsecond\n");
  await repo.add();
  await repo.commit("base");
  await repo.move(name, "now.txt");
  await repo.commit("rename");
  for (const quote of [true, false]) {
    await repo.setConfig("core.quotePath", quote);
    assert.deepEqual((await repo.blame("now.txt")).map((l) => l.path), [name, name]);
  }
});

test("paths count from the directory of the caller", async () => {
  const { dir, repo, write, read } = await newRepo();
  write(".github/workflows/ci.yml", "one\n");
  write("lib/a.txt", "a\n");
  write("lib/b.up", "b\n");
  write("notes.txt", "note\n");
  await repo.add();
  await repo.commit("one");
  const at = (cwd, args, o) => repo.git.run(args, { cwd: path.join(dir, cwd), ...o }).then((r) => r.stdout);

  // Directories may start with a dot.
  assert.equal(await at(".github", ["show", "HEAD:./workflows/ci.yml"]), "one\n");
  assert.equal(await at(".github/workflows", ["show", "HEAD:../../lib/a.txt"]), "a\n");
  assert.equal((await at(".github", ["rev-parse", "HEAD:"])).trim(), (await at(".", ["rev-parse", "HEAD^{tree}"])).trim());

  // Programs for files outside of any commit start where the names do.
  write("lib/.gitattributes", "*.up diff=up\n");
  await repo.setConfig("diff.up.textconv", "tr a-z A-Z <");
  assert.match(await at("lib", ["diff", "--no-index", "a.txt", "b.up"], { accept: [1] }), /^\+B$/m);

  // Lines are followed without files, too.
  await at(".", ["clone", "-q", "--bare", ".", "bare.git"]);
  assert.match(await at("bare.git", ["log", "--format=%s", "-L1,1:lib/a.txt"]), /^one\n/);

  // A work tree named relative to the caller stays the same one for all steps of a command.
  write("lib/a.txt", "A\n");
  await at("lib", ["commit", "-q", "-m", "two", "a.txt"]);
  const env = { GIT_DIR: "../.git", GIT_WORK_TREE: ".." };
  await at("lib", ["rebase", "-q", "--apply", "--force-rebase", "HEAD~1"], { env });
  await at("lib", ["revert", "--no-edit", "HEAD"], { env });
  assert.equal(read("lib/a.txt"), "a\n");
  assert.equal(fs.existsSync(path.join(path.dirname(dir), "lib")), false);
});

test("packing keeps every version of a file", async () => {
  const { dir, repo, write } = await newRepo();
  const texts = [];
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i}: ${(i * 7919) % 1009} ${(i * 104729) % 9973}`);
  for (let n = 0; n < 15; n++) {
    lines[(n * 37) % 400] += ` changed ${n}`;
    lines.splice((n * 53) % 390, n % 3, `new in ${n}`);
    texts.push(lines.join("\n"));
    write("a.txt", texts[n]);
    write("sub/b.txt", texts[n] + `\nend ${n}`);
    await repo.add();
    await repo.commit(`version ${n}`);
  }
  for (const how of [["repack", "-a", "-d", "-f", "-q"], ["repack", "-a", "-d", "-q"], ["repack", "-a", "-d", "-f", "-q", "--path-walk"]]) {
    await repo.run(how);
    assert.deepEqual(await gitIn(dir).open(dir).then((r) => r.fsck()), [], how.join(" "));
  }
  const fresh = await gitIn(dir).open(dir);
  for (let n = 0; n < texts.length; n++) assert.equal(await fresh.readTextFile(`HEAD~${texts.length - 1 - n}`, "a.txt"), texts[n]);
  const deltas = (await repo.run(["verify-pack", "-v", ...fs.readdirSync(path.join(dir, ".git/objects/pack")).filter((f) => f.endsWith(".idx")).map((f) => `.git/objects/pack/${f}`)])).stdout;
  assert.match(deltas, /^chain length = 1: /m);
});

test("work trees, submodules and archives", async () => {
  const { repo, write, dir } = await newRepo();
  write("f", "1\n");
  await repo.add();
  await repo.commit("one");
  const other = path.join(tempDir(), "linked");
  const w = await repo.addWorktree(other, { branch: "linked", create: true });
  assert.equal(await w.currentBranch(), "linked");
  assert.deepEqual((await repo.worktrees()).map((x) => [x.path, x.branch]), [[dir, "main"], [other, "linked"]]);
  await repo.removeWorktree(other);
  assert.equal(fs.existsSync(other), false);

  const lib = await newRepo();
  lib.write("l", "l\n");
  await lib.repo.add();
  const l = await lib.repo.commit("lib");
  await repo.run(["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", "--name", "the lib", lib.dir, "vendor/lib"]);
  assert.deepEqual(await repo.submodules(), [{ name: "the lib", path: "vendor/lib", url: lib.dir, recorded: l.oid, state: "current" }]);
  const tar = await repo.archive("HEAD", { prefix: "p/" });
  assert.equal(new TextDecoder("latin1").decode(tar.subarray(0, 512 * 6)).includes("p/f"), true);
});

test("submodule names and recorded commits survive display punctuation and a different checkout", async () => {
  const { dir, repo } = await newRepo();
  const lib = await newRepo();
  const first = await lib.repo.commit({ message: "lib", allowEmpty: true });
  const location = "vendor/東京 (copy)";
  await repo.run(["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", "--name", "my lib", lib.dir, location]);
  const expected = { name: "my lib", path: location, url: lib.dir, recorded: first.oid, state: "current" };
  assert.deepEqual(await repo.submodules(), [expected]);
  const checkout = await repo.git.open(path.join(dir, location));
  await checkout.commit({ message: "another", allowEmpty: true });
  const vendor = await repo.git.open(path.join(dir, "vendor"));
  assert.deepEqual(await vendor.submodules(), [{ ...expected, path: "東京 (copy)", state: "different" }]);
  fs.unlinkSync(path.join(dir, ".gitmodules"));
  assert.deepEqual(await repo.submodules(), [{ ...expected, state: "different" }]);
});

test("submodule status keeps newlines and conflict stages separate from names", async () => {
  const { repo, write } = await newRepo();
  const { oid } = await repo.commit({ message: "base", allowEmpty: true });
  const location = "vendor/a\nb";
  write(".gitmodules", '[submodule "lib"]\n\tpath = "vendor/a\\nb"\n\turl = ../lib\n');
  await repo.run(["update-index", "--add", "--cacheinfo", "160000", oid, location]);
  const link = { name: "lib", path: location, url: null, recorded: oid, state: "uninitialized" };
  assert.deepEqual(await repo.submodules(), [link]);
  const zero = "0".repeat(oid.length);
  await repo.run(["update-index", "-z", "--index-info"], { stdin: `0 ${zero}\t${location}\0` + `160000 ${oid} 2\t${location}\0` });
  assert.deepEqual(await repo.submodules(), [{ ...link, recorded: zero, state: "conflicted" }]);
});

test("a quilt series becomes commits", async () => {
  const { repo, write, read } = await newRepo();
  write("f", "1\n2\n3\n");
  await repo.add();
  await repo.commit("base");
  const patch = (from, to) => `--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n${["1", "2", "3"].map((n) => (n === from ? `-${n}\n+${to}\n` : ` ${n}\n`)).join("")}`;
  write("patches/series", "# first\nnamed.patch\nbare.patch -p1\n");
  write("patches/named.patch", `From: Grace <grace@example.com>\nSubject: [PATCH] third line\n\nWhy.\n\n${patch("3", "drei")}`);
  write("patches/bare.patch", patch("1", "eins").replace(" 3\n", " drei\n"));
  await repo.run(["quiltimport", "--author", "Ada <ada@example.com>"]);
  assert.equal(read("f"), "eins\n2\ndrei\n");
  assert.deepEqual((await repo.log()).map((c) => [c.author.name, c.subject]), [["Ada", "bare"], ["Grace", "third line"], ["Ada Lovelace", "base"]]);
});

test("failures say what went wrong", async () => {
  const { repo } = await newRepo();
  await assert.rejects(repo.show("nope"), (e) => e instanceof Error && /nope/.test(e.message));
  await assert.rejects(repo.run(["checkout", "nowhere"]), { name: "GitCommandError" });
  await assert.rejects(gitIn("/").open("/"), /not a git repository/i);
  assert.equal(await repo.resolve("nope"), null);
});

test("writeTree checks one directory level before storing the tree", async () => {
  const { repo } = await newRepo();
  const oid = await repo.writeBlob("hello");
  const dir = await repo.writeTree([]);
  const bad = { code: "INVALID_ARGUMENT" };
  for (const path of ["", "a/b", "a\0b", ".", "..", ".Git"]) {
    await assert.rejects(repo.writeTree([{ path, oid }]), bad);
  }
  await assert.rejects(repo.writeTree([{ path: "a", oid }, { path: "a", oid }]), bad);
  await assert.rejects(repo.writeTree([
    { path: "a", oid }, { path: "a.", oid }, { path: "a", oid: dir, mode: 0o040000 },
  ]), bad);
  await assert.rejects(repo.writeTree([{ path: "a", oid, mode: 0o100600 }]), bad);
  await assert.rejects(repo.writeTree([{ path: ".gitmodules", oid, mode: 0o120000 }]), bad);
  for (const id of [oid.slice(1), "g".repeat(oid.length), "0".repeat(oid.length)]) {
    await assert.rejects(repo.writeTree([{ path: "a", oid: id }]), bad);
  }
  const absent = "f".repeat(oid.length);
  await assert.rejects(repo.writeTree([{ path: "a", oid: absent }]), { code: "OBJECT_NOT_FOUND" });
  await assert.rejects(repo.writeTree([{ path: "a", oid: dir }]), { code: "OBJECT_TYPE_MISMATCH" });
  await assert.rejects(repo.writeTree([{ path: "a", oid, mode: 0o040000 }]), { code: "OBJECT_TYPE_MISMATCH" });
  const tree = await repo.writeTree([
    { path: "sub", oid: absent, mode: 0o160000 },
    { path: "d", oid: dir, mode: 0o040000 },
    { path: "d.txt", oid: oid.toUpperCase() },
    { path: "link", oid, mode: 0o120000 },
  ]);
  assert.deepEqual((await repo.listTree(tree)).map((e) => e.path), ["d.txt", "d", "link", "sub"]);
});
