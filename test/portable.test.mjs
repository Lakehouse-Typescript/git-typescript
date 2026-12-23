import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateSync, deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { build } from "esbuild";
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
