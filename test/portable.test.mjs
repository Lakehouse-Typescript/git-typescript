import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateSync, deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { createGit as browserGit } from "../dist/browser.js";
import { Git, MemoryFileSystem, portablePlatform } from "../dist/index.js";

const bytes = (s) => new TextEncoder().encode(s);

test("the browser entry needs no Node.js modules", async () => {
  const r = await build({ entryPoints: ["dist/browser.js"], bundle: true, platform: "browser", format: "esm", write: false, metafile: true, logLevel: "silent" });
  const outside = Object.values(r.metafile.inputs).flatMap((i) => i.imports).filter((i) => i.external);
  assert.deepEqual(outside, []);
});

test("compression and hashes without native code", () => {
  const { zlib, hash } = portablePlatform();
  let seed = 7;
  const next = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (const size of [0, 1, 100, 5000, 70000, 200000]) {
    const data = Uint8Array.from({ length: size }, (_, i) => (i % 700 < 500 ? 65 + (i % 9) : next(256)));
    assert.deepEqual(new Uint8Array(inflateSync(zlib.deflate(data))), data);
    assert.deepEqual(zlib.inflate(deflateSync(data), size).data, data);
    assert.equal(hash("sha1", data), createHash("sha1").update(data).digest("hex"));
    assert.equal(hash("sha256", data), createHash("sha256").update(data).digest("hex"));
  }
});

test("files in memory behave like files on disk", () => {
  const fs = new MemoryFileSystem();
  fs.mkdir("/d");
  fs.writeFile("/d/a", bytes("hello"));
  fs.link("/d/a", "/d/b");
  fs.symlink("a", "/d/l");
  assert.equal(new TextDecoder().decode(fs.readFile("/d/l")), "hello");
  assert.equal(fs.lstat("/d/a").nlink, 2);
  assert.equal(fs.realpath("/d/l"), "/d/a");
  assert.throws(() => fs.rmdir("/d"), { code: "ENOTEMPTY" });
  assert.throws(() => fs.writeFile("/d/a", bytes(""), { flag: "wx" }), { code: "EEXIST" });
  assert.throws(() => fs.readFile("/x/y"), { code: "ENOENT" });
  fs.rename("/d", "/e");
  const copy = new MemoryFileSystem();
  copy.load(fs.takeChanges());
  assert.deepEqual(copy.readdir("/e").map((e) => [e.name, e.kind]), [["a", "file"], ["b", "file"], ["l", "symlink"]]);
});

test("files by their names in text", async () => {
  const git = await browserGit({ cwd: "/home", author: { name: "Ada", email: "ada@example.com" } });
  const { files } = git;
  const repo = await git.init("arbeit", { initialBranch: "main" });
  files.writeFile("arbeit/größe/m.txt", "ä\n");
  files.writeFile("/home/arbeit/run", new Uint8Array([35, 33]), { executable: true });
  await repo.add();
  await repo.commit("Größe");
  assert.deepEqual((await repo.listTree("HEAD", { recursive: true })).map((e) => [e.path, e.mode]), [["größe/m.txt", 0o100644], ["run", 0o100755]]);
  assert.deepEqual(files.list("arbeit").filter((e) => e.name !== ".git"), [{ name: "größe", kind: "dir" }, { name: "run", kind: "file" }]);
  files.rename("arbeit/run", "arbeit/größe/run");
  assert.deepEqual([files.readTextFile("arbeit/größe/m.txt"), files.info("arbeit/run"), files.info("arbeit/größe/m.txt").size], ["ä\n", null, 3]);
  files.remove("arbeit/größe");
  assert.deepEqual((await repo.status()).entries.map((e) => [e.path, e.unstaged]), [["größe/m.txt", "deleted"], ["run", "deleted"]]);
  assert.throws(() => files.readFile("ü"), { code: "ENOENT", message: "ENOENT: no such file or directory, open '/home/ü'" });
});

test("conflicts below a work tree rooted at / use the opened directory", async () => {
  const git = await browserGit();
  const repo = await git.init("/");
  git.files.writeFile("/nested/file", "ours");
  const oid = await repo.writeBlob("ours");
  await repo.run(["update-index", "--index-info"], { stdin: `100644 ${oid} 2\tnested/file\n` });
  const nested = await git.open("/nested");
  const conflict = await nested.conflict("./file");
  assert.equal(conflict?.path, "nested/file");
  assert.equal(conflict.ours.oid, oid);
  assert.deepEqual(await nested.conflict("/nested/file"), conflict);
});

test("a whole session in memory", async () => {
  const fs = new MemoryFileSystem();
  const git = new Git(portablePlatform({ fs }), { cwd: "/", author: { name: "Ada", email: "ada@example.com" } }, () => ({ HOME: "/", GIT_CONFIG_NOSYSTEM: "1" }));
  const repo = await git.init("work", { initialBranch: "main" });
  fs.writeFile("/work/f", bytes("1\n2\n3\n"));
  await repo.add();
  await repo.commit("one");
  await repo.switch("topic", { create: true });
  fs.writeFile("/work/f", bytes("1\n2\n3\n4\n"));
  await repo.commit({ message: "two", all: true });
  await repo.switch("main");
  fs.writeFile("/work/f", bytes("0\n1\n2\n3\n"));
  await repo.commit({ message: "three", all: true });
  assert.equal((await repo.merge("topic")).status, "merged");
  assert.equal(new TextDecoder().decode(fs.readFile("/work/f")), "0\n1\n2\n3\n4\n");
  assert.equal((await repo.rebase("topic")).status, "done");
  await repo.gc();
  assert.deepEqual(await repo.fsck(), []);
  const copy = await git.clone("/work", "copy");
  assert.deepEqual((await copy.log()).map((c) => c.subject), (await repo.log()).map((c) => c.subject));
  assert.equal((await copy.status()).clean, true);
});

test("a listing remembered in the second of a change is not trusted later", async () => {
  let now = 1_700_000_000_000;
  const fs = new MemoryFileSystem(() => now);
  const git = new Git(portablePlatform({ fs }), { cwd: "/", author: { name: "Ada", email: "ada@example.com" } }, () => ({ HOME: "/", GIT_CONFIG_NOSYSTEM: "1" }));
  fs.writeFile("/a", bytes("1\n"));
  const repo = await git.init("/");
  await repo.add();
  await repo.commit("one");
  await repo.run(["update-index", "--force-untracked-cache"]);
  const untracked = async () => (await repo.run(["status", "-s"])).stdout.match(/(?<=\?\? ).*/g) ?? [];
  now += 5000;
  fs.mkdir("/u");
  fs.writeFile("/u/u", bytes("u\n"));
  fs.writeFile("/b.o", bytes("b\n"));
  fs.mkdir("/.git/info", { recursive: true });
  fs.writeFile("/.git/info/exclude", bytes("*.o\n"));
  assert.deepEqual(await untracked(), ["u/"]);
  now += 100;
  fs.unlink("/u/u");
  fs.writeFile("/.git/info/exclude", bytes("*.c\n"));
  now += 1000;
  // This writes the index with a timestamp later than both changes.
  await repo.run(["update-index", "--chmod=+x", "a"]);
  assert.deepEqual(await untracked(), ["b.o"]);
});
