import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { MemoryFileSystem, Git, nodeListener, nodePlatform, portablePlatform } from "../dist/index.js";
import { author, gitIn, tempDir } from "./helpers.mjs";

const root = tempDir();
const log = [];
let server, base;

/** "ada" with the password "engine" may come in. */
function user(request) {
  const [kind, given] = (request.headers.get("authorization") ?? "").split(" ");
  if (kind === "Basic" && atob(given) === "ada:engine") return "ada";
  return new Response("Who are you?\n", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Analytical Society"', "Content-Type": "text/plain" } });
}

before(async () => {
  const git = gitIn(root);
  await git.init("open.git", { bare: true });
  fs.writeFileSync(path.join(root, "open.git", "git-daemon-export-ok"), "");
  await git.init("closed.git", { bare: true });
  const handler = git.httpHandler({ root, prefix: "/git", user, log: (text) => log.push(text) });
  server = http.createServer(nodeListener(handler));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}/git`;
});
after(() => server.close());

const login = ({ rejected }) => (rejected ? null : { username: "ada", password: "engine" });

test("push, clone and fetch over HTTP", async () => {
  const asked = [];
  const bars = new Map();
  const git = gitIn(tempDir(), {
    onCredential: (request) => (asked.push(request), login(request)),
    onProgress: (p) => bars.set(`${p.remote ? "their " : ""}${p.title}`, p),
  });
  const one = await git.init("one");
  fs.writeFileSync(path.join(one.workTree, "a.txt"), "one\n");
  await git.run(["add", "."], { cwd: one.workTree });
  await git.run(["commit", "-qm", "first"], { cwd: one.workTree });
  await git.run(["push", "-q", `${base}/open.git`, "main"], { cwd: one.workTree });
  assert.deepEqual(asked[0], { url: `${base}/open.git`, realm: "Analytical Society", rejected: null });
  const two = await git.clone(`${base}/open.git`, "two");
  assert.equal(fs.readFileSync(path.join(two.workTree, "a.txt"), "utf8"), "one\n");
  assert.deepEqual(bars.get("Receiving objects"), { title: "Receiving objects", done: 3, total: 3, bytes: bars.get("Receiving objects").bytes, finished: true, remote: false });
  assert.deepEqual(bars.get("their Counting objects"), { title: "Counting objects", done: 3, total: 3, finished: true, remote: true });
  assert.equal(bars.get("Updating files").done, 1);
  await git.run(["commit", "-qam", "second", "--allow-empty"], { cwd: one.workTree });
  await git.run(["push", "-q", `${base}/open.git`, "main"], { cwd: one.workTree });
  await git.run(["pull", "-q"], { cwd: two.workTree });
  const { stdout } = await git.run(["log", "--format=%s"], { cwd: two.workTree });
  assert.equal(stdout, "second\nfirst\n");
});

test("a login that is refused is asked for again", async () => {
  const tries = [];
  const git = gitIn(tempDir(), {
    onCredential: ({ rejected }) => {
      tries.push(rejected);
      return tries.length === 1 ? { username: "ada", password: "enigma" } : { username: "ada", password: "engine" };
    },
  });
  assert.equal((await git.lsRemote(`${base}/open.git`)).length > 0, true);
  assert.deepEqual(tries, [null, { username: "ada", password: "enigma" }]);
  const wrong = gitIn(tempDir(), { onCredential: ({ rejected }) => (rejected ? null : { username: "bob", password: "x" }) });
  await assert.rejects(wrong.lsRemote(`${base}/open.git`), { message: `Authentication failed for '${base}/open.git/'` });
});

test("what is not served", async () => {
  const git = gitIn(tempDir(), { onCredential: login });
  await assert.rejects(git.lsRemote(`${base}/closed.git`), { message: `repository '${base}/closed.git/' not found` });
  assert.match(log.join(""), /Repository not exported: '.*closed\.git'/);
  await assert.rejects(git.lsRemote(`${base}/none.git`), /not found/);
  const answer = await fetch(`${base}/%2e%2e/secret/HEAD`, { headers: { authorization: `Basic ${btoa("ada:engine")}` } });
  assert.equal(answer.status, 404);
});

test("a server and a client that live in memory", async () => {
  const there = new Git(portablePlatform({ fs: new MemoryFileSystem() }), { author, config: { "init.defaultBranch": "main" } });
  const origin = await there.init("/srv/work");
  await there.platform.fs.writeFile("/srv/work/readme", new TextEncoder().encode("hello\n"));
  await there.run(["add", "readme"], { cwd: origin.workTree });
  await there.run(["commit", "-qm", "greeting"], { cwd: origin.workTree });
  const handler = there.httpHandler({ root: "/srv", exportAll: true });
  const network = {
    ...nodePlatform.network,
    async http(req) {
      const parts = [];
      if (req.body instanceof Uint8Array) parts.push(req.body);
      else if (req.body) for (let p = await req.body.read(); p; p = await req.body.read()) parts.push(p.slice());
      const init = { method: req.method, headers: req.headers.map(([k, v]) => [k, v]), ...(parts.length ? { body: new Blob(parts) } : {}) };
      const r = await handler(new Request(req.url, init));
      const reader = r.body?.getReader();
      return { status: r.status, statusText: "", url: req.url, headers: r.headers, body: { read: async () => (reader ? ((await reader.read()).value ?? null) : null), close() {} } };
    },
  };
  const here = new Git({ ...portablePlatform({ fs: new MemoryFileSystem() }), network }, { author });
  const copy = await here.clone("http://server/work", "/copy", { depth: 1 });
  assert.equal(new TextDecoder().decode(here.platform.fs.readFile("/copy/readme")), "hello\n");
  assert.equal((await here.run(["log", "--format=%s"], { cwd: copy.workTree })).stdout, "greeting\n");
});
