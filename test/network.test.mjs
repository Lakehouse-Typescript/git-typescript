import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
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
  // An address is enough where no remote is set up.
  await git.run(["push", "-q", `${base}/open.git`], { cwd: one.workTree });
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

test("guests may fetch, and get asked for a login when they push", async () => {
  const names = new Map([[`Basic ${btoa("ada:engine")}`, "ada"]]);
  const seen = [];
  const handler = gitIn(root).httpHandler({ root, exportAll: true, user: (r) => (seen.push(r.headers.has("authorization")), names.get(r.headers.get("authorization")) ?? null) });
  const guests = http.createServer(nodeListener(handler));
  await new Promise((r) => guests.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${guests.address().port}/guests.git`;
  await gitIn(root).init("guests.git", { bare: true });
  const git = gitIn(tempDir(), { onCredential: login });
  const repo = await git.init("mine");
  const first = await repo.commit({ message: "first", allowEmpty: true });
  const [sent] = await repo.push({ remote: url, refspecs: ["main"] });
  assert.equal(sent.status, "new");
  assert.deepEqual([seen[0], seen.at(-1)], [false, true]);
  seen.length = 0;
  assert.deepEqual((await git.lsRemote(url, ["main"])).map((r) => r.oid), [first.oid]);
  assert.deepEqual(new Set(seen), new Set([false]));
  const stranger = gitIn(tempDir(), { onCredential: ({ rejected }) => (rejected ? null : { username: "bob", password: "x" }) });
  await assert.rejects(stranger.run(["push", "-q", url, "main"], { cwd: repo.workTree }), { message: `Authentication failed for '${url}/'` });
  guests.closeAllConnections();
  guests.close();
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

/** Serves the files of a directory, as far as reading them needs it. */
async function ftpServer(dir) {
  const said = [];
  const server = net.createServer((c) => {
    let cwd = "/";
    let file = null;
    const say = (text) => c.write(`${text}\r\n`);
    const real = (name) => path.join(dir, path.posix.resolve(cwd, name));
    const is = (name, kind) => fs.statSync(real(name), { throwIfNoEntry: false })?.[kind]() ?? false;
    const commands = {
      USER: () => say("331 and the password?"),
      PASS: (v) => say(v === "engine" ? "230 come in" : "530 no"),
      PWD: () => say('257 "/" is where you are'),
      TYPE: () => say("200 fine"),
      CWD: (v) => {
        if (!is(v, "isDirectory")) return say("550 no such place");
        cwd = path.posix.resolve(cwd, v);
        say("250-moved\r\n250 there");
      },
      EPSV: () => say("500 what?"),
      PASV: () => {
        const s = net.createServer((d) => (file(d), s.close())).listen(0, "127.0.0.1", () => say(`227 at (127,0,0,1,${s.address().port >> 8},${s.address().port & 255})`));
        const came = new Promise((r) => (file = r));
        commands.RETR = (v) => {
          say("150 here");
          void came.then((d) => d.end(fs.readFileSync(real(v)), () => say("226 done")));
        };
      },
      SIZE: (v) => say(is(v, "isFile") ? `213 ${fs.statSync(real(v)).size}` : "550 no such file"),
    };
    c.on("error", () => {});
    c.on("data", (d) => {
      const [verb, ...rest] = d.toString("latin1").trimEnd().split(" ");
      said.push(verb);
      commands[verb](rest.join(" "));
    });
    say("220 hello");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, said, port: server.address().port };
}

test("clone from an FTP server", async () => {
  const dir = tempDir();
  const git = gitIn(dir);
  const one = await git.init("one");
  fs.writeFileSync(path.join(one.workTree, "a.txt"), "one\n");
  await git.run(["add", "."], { cwd: one.workTree });
  await git.run(["commit", "-qm", "first"], { cwd: one.workTree });
  await git.run(["update-server-info"], { cwd: one.workTree });
  const { server, said, port } = await ftpServer(dir);
  try {
    await git.clone(`ftp://ada:engine@127.0.0.1:${port}/one/.git`, "two");
    assert.equal(fs.readFileSync(path.join(dir, "two", "a.txt"), "latin1"), "one\n");
    assert.ok(said.includes("RETR") && said.includes("PASV"));
    await assert.rejects(git.clone(`ftp://ada:wrong@127.0.0.1:${port}/one/.git`, "three"), /Access denied: 530/);
    await assert.rejects(git.clone(`ftp://ada:engine@127.0.0.1:${port}/none`, "four"), /denied you to change to the given directory/);
  } finally {
    server.close();
  }
});
