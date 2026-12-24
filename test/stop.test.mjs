import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { gitIn, tempDir } from "./helpers.mjs";

/** Says yes to everything and then falls silent. */
const silent = {
  http: (heard) => http.createServer((_, res) => (res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" }), res.write("001e# service=git-upload-pack\n"), heard())),
  git: (heard) => net.createServer((c) => (c.on("error", () => {}), c.once("data", heard))),
};

for (const threads of [undefined, 1])
  test(`clone, fetch and run can be called off${threads ? " in a thread" : ""}`, async () => {
    const dir = tempDir();
    const git = gitIn(dir, { ...(threads ? { threads } : {}), config: { "core.sshCommand": "touch started; exec sleep 60; :", "ssh.variant": "ssh", "init.defaultBranch": "main" } });
    const repo = await git.init("repo");
    for (const [scheme, make] of Object.entries(silent)) {
      const stop = new AbortController();
      const server = make(() => setTimeout(() => stop.abort(), 20));
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const url = `${scheme}://127.0.0.1:${server.address().port}/x`;
      await assert.rejects(git.clone(url, "copy", { signal: stop.signal }), { name: "AbortError" });
      assert.deepEqual(fs.readdirSync(dir), ["repo"]);
      await assert.rejects(git.clone(url, "copy", { signal: stop.signal }), { name: "AbortError" });
      server.closeAllConnections?.();
      server.close();
    }
    const why = new Error("enough");
    const stop = new AbortController();
    const waiting = repo.fetch({ remote: "ssh://host/x", signal: stop.signal });
    while (!fs.existsSync(path.join(dir, "repo", "started"))) await new Promise((r) => setTimeout(r, 10));
    stop.abort(why);
    await assert.rejects(waiting, why);
    assert.equal((await repo.run(["version"], { signal: new AbortController().signal })).exitCode, 0);
    await git.close();
  });

for (const threads of [0, 1])
  test(`a slow hook can be called off${threads ? " in a thread" : ""}`, { skip: process.platform === "win32" }, async () => {
    const dir = tempDir();
    const git = gitIn(dir, { threads });
    const hub = await git.init("hub.git", { bare: true });
    const repo = await git.init("repo");
    const first = await repo.commit({ message: "one", allowEmpty: true });
    await repo.addRemote("origin", hub.directory);
    const hook = path.join(repo.gitDir, "hooks");
    const change = (signal) => repo.commit({ message: "two", allowEmpty: true, signal });
    const calls = {
      "pre-commit": change, "prepare-commit-msg": change, "commit-msg": change, "pre-push": (signal) => repo.push({ refspecs: ["main"], signal }),
      "post-checkout": (signal) => repo.run(["switch", "-q", "-c", "new"], { signal }),
    };
    for (const [name, call] of Object.entries(calls)) {
      fs.rmSync(path.join(dir, "started"), { force: true });
      fs.writeFileSync(path.join(hook, name), `#!/bin/sh\n: > ${dir}/started\nexec sleep 60\n`, { mode: 0o755 });
      const stop = new AbortController();
      const waiting = call(stop.signal);
      waiting.catch(() => {});
      while (!fs.existsSync(path.join(dir, "started"))) await new Promise((r) => setTimeout(r, 5));
      stop.abort();
      await assert.rejects(waiting, { name: "AbortError" }, name);
      fs.rmSync(path.join(hook, name));
      assert.equal(fs.existsSync(path.join(repo.gitDir, "index.lock")), false, name);
    }
    assert.equal(await repo.resolve("main"), first.oid);
    assert.deepEqual(await hub.branches(), []);
    // What was called off is in nobody's way.
    await repo.commit({ message: "two", allowEmpty: true });
    assert.equal((await repo.push({ refspecs: ["main"] }))[0].status, "new");
    await git.close();
  });

test("nobody waits for a login or for a busy server any more", async () => {
  const dir = tempDir();
  const answers = { 401: { "WWW-Authenticate": 'Basic realm="x"' }, 429: { "Retry-After": "60" } };
  for (const status of [401, 429]) {
    let asked;
    const reached = new Promise((r) => (asked = r));
    const server = http.createServer((_, res) => (res.writeHead(status, answers[status]).end(), status === 429 && asked()));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const git = gitIn(dir, { config: { "http.maxRetries": 3, "http.maxRetryTime": 100 }, onCredential: () => (asked(), new Promise(() => {})) });
    const stop = new AbortController();
    const waiting = git.lsRemote(`http://127.0.0.1:${server.address().port}/x`, [], { signal: stop.signal });
    waiting.catch(() => {});
    await reached;
    await new Promise((r) => setTimeout(r, 30));
    stop.abort();
    await assert.rejects(waiting, { name: "AbortError" }, String(status));
    server.closeAllConnections();
    server.close();
  }
});

test("a callback that fails ends the work with its own error", async () => {
  const dir = tempDir();
  const server = http.createServer((_, res) => res.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' }).end());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const why = new TypeError("no such secret");
  const git = gitIn(dir, { onCredential: async () => Promise.reject(why) });
  await assert.rejects(git.lsRemote(`http://127.0.0.1:${server.address().port}/x`), (e) => e === why);
  server.closeAllConnections();
  server.close();
});

test("work leaves nothing open and lets others work", { skip: process.platform !== "linux" }, async () => {
  const dir = tempDir();
  const git = gitIn(dir);
  const repo = await git.init("repo");
  for (let i = 0; i < 5; i++) await repo.commit({ message: `${i}`, allowEmpty: true });
  await repo.createTag("v1", { message: "v1" });
  await repo.gc();
  const calls = [() => repo.log(), () => repo.status(), () => repo.resolve("HEAD"), () => repo.readObject("HEAD"), () => repo.branches(), () => repo.describe(), () => repo.commit({ message: "x", allowEmpty: true }), () => git.open("repo"), () => repo.fetch({ remote: "." }), async () => {
    for await (const _ of repo.walk()) break;
  }];
  for (const call of calls) await call();
  const open = () => fs.readdirSync("/proc/self/fd").length;
  const before = open();
  for (const call of calls) for (let i = 0; i < 5; i++) await call();
  assert.ok(open() <= before + 2, `${before} descriptors became ${open()}`);

  // A hook that takes its time holds up nobody else.
  fs.writeFileSync(path.join(repo.gitDir, "hooks/pre-commit"), "#!/bin/sh\nsleep 0.5\n", { mode: 0o755 });
  let longest = 0;
  let last = performance.now();
  const tick = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  await repo.commit({ message: "slow", allowEmpty: true });
  clearInterval(tick);
  assert.ok(longest < 400, `${longest} ms without a turn for anybody else`);
});
