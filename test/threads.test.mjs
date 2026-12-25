import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createGit, nodeListener } from "../dist/index.js";
import { author, gitIn, tempDir, writeFile } from "./helpers.mjs";

async function filled(git, dir, bytes = 0) {
  const repo = await git.init(dir);
  writeFile(repo.workTree, "a.txt", "one\n");
  if (bytes) fs.writeFileSync(path.join(repo.workTree, "big"), randomBytes(bytes));
  await repo.add();
  await repo.commit("first");
  return repo;
}
async function serve(git, root, o = {}) {
  const server = http.createServer(nodeListener(git.httpHandler({ root, exportAll: true, ...o })));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test("work in threads looks like work without them", async () => {
  const git = gitIn(tempDir(), { threads: 2 });
  const repo = await filled(git, "one");
  const [status, log] = await Promise.all([repo.status(), repo.log()]);
  assert.deepEqual([status.clean, log.length, log[0].subject], [true, 1, "first"]);
  assert.equal((await repo.run(["cat-file", "--batch-check"], { stdin: "HEAD:a.txt\n" })).stdout.split(" ")[1], "blob");
  await assert.rejects(repo.show("nowhere"), { name: "GitCommandError" });
  await assert.rejects(repo.run(["log", "--no-such-option"]), { exitCode: 128 });
  await git.close();
  assert.equal((await repo.log()).length, 1);
  await git.close();
});

test("logins and progress cross over", async () => {
  const root = tempDir();
  await filled(gitIn(root), "one");
  const user = (request) => (request.headers.get("authorization") === `Basic ${btoa("ada:engine")}` ? "ada" : new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="x"' } }));
  const there = gitIn(root, { threads: 2 });
  const { server, url } = await serve(there, root, { user });
  const asked = [];
  const bars = new Set();
  const here = gitIn(tempDir(), { threads: 1, onCredential: (q) => (asked.push(q.rejected), asked.length === 1 ? { username: "ada", password: "enigma" } : { username: "ada", password: "engine" }), onProgress: (p) => bars.add(p.title) });
  try {
    const copy = await here.clone(`${url}/one`, "two");
    assert.deepEqual(asked, [null, { username: "ada", password: "enigma" }]);
    assert.ok(bars.has("Receiving objects"));
    writeFile(copy.workTree, "a.txt", "two\n");
    await copy.commit({ message: "second", all: true });
    await copy.push({ refspecs: ["main:other"] });
    assert.equal((await (await there.open("one")).show("other")).subject, "second");
    const shy = here.with({ onCredential: () => Promise.reject(new Error("nobody is at home")) });
    await assert.rejects(shy.lsRemote(`${url}/one`));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("clients that hang up leave the server working", async () => {
  const root = tempDir();
  const git = gitIn(root, { threads: 1 });
  await filled(git, "one", 8 << 20);
  const { server, url } = await serve(git, root);
  try {
    const want = (await (await git.open("one")).log())[0].oid;
    const line = (s) => (s.length + 4).toString(16).padStart(4, "0") + s;
    const body = `${line(`want ${want} side-band-64k\n`)}0000${line("done\n")}`;
    const headers = { "Content-Type": "application/x-git-upload-pack-request" };
    for (let i = 0; i < 3; i++) {
      const stop = new AbortController();
      const r = await fetch(`${url}/one/git-upload-pack`, { method: "POST", body, headers, signal: stop.signal });
      assert.equal(r.status, 200);
      await r.body.getReader().read();
      stop.abort();
    }
    const copy = await gitIn(tempDir()).clone(`${url}/one`, "two");
    assert.equal(fs.statSync(path.join(copy.workTree, "big")).size, 8 << 20);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("an idle thread lets the program end, and closing ends work in progress", async () => {
  const dir = tempDir();
  await filled(gitIn(dir), "one");
  const program = `
    import { createGit } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
    const git = createGit({ cwd: ${JSON.stringify(path.join(dir, "one"))}, threads: 2 });
    console.log((await git.run(["log", "--format=%s"])).stdout);
    const long = git.run(["-c", "alias.wait=!sleep 60", "wait"]).then(() => "done", (e) => e.code);
    await git.close();
    console.log(await long);
    await git.run(["version"]);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8", timeout: 20000 });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, "first\n\nABORTED\n", ""]);
  for (const threads of [-1, 1.5, "2"]) assert.throws(() => createGit({ threads }), RangeError);
  for (const threads of [0, undefined]) assert.match(await createGit({ threads }).version(), /^git version /);
});

test("threads end when nothing is left to do and to read", async (t) => {
  const threads = [];
  const added = (w) => threads.push(w);
  process.on("worker", added);
  t.after(() => process.off("worker", added));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const git = createGit({ cwd: tempDir(), threads: 2, author });
  const repo = await filled(git, "one", 3_000_000);
  const [first] = threads;
  let ended = false;
  first.once("exit", () => (ended = true));

  const reader = (await repo.stream(["cat-file", "blob", "HEAD:big"])).getReader();
  let size = (await reader.read()).value.length;
  t.mock.timers.tick(60_000);
  await setImmediate();
  for (let r = await reader.read(); !r.done; r = await reader.read()) size += r.value.length;
  assert.deepEqual([size, ended, threads.length], [3_000_000, false, 1]);

  t.mock.timers.tick(5000);
  assert.equal((await repo.log()).length, 1);
  t.mock.timers.tick(9999);
  assert.equal((await repo.log()).length, 1);
  assert.equal(threads.length, 1);
  first.ref();
  const exit = once(first, "exit");
  t.mock.timers.tick(10_000);
  await exit;

  assert.equal((await repo.log()).length, 1);
  assert.equal(threads.length, 2);
  await git.close();
});

test("scoped disposal closes workers after a failed clone", async () => {
  const git = createGit({ threads: 1 });
  const dir = tempDir();
  try {
    await assert.rejects(git.clone(path.join(dir, "missing"), path.join(dir, "copy")));
  } finally {
    await git[Symbol.asyncDispose]();
  }
  try {
    assert.match(await git.version(), /git version/);
  } finally {
    await git.close();
  }
});
