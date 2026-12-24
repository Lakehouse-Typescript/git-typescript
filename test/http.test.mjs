import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { nodeListener } from "../dist/index.js";
import { gitIn, tempDir, writeFile } from "./helpers.mjs";

/** Everything that stands between a client and its repository: other addresses, plain files, cookies, passwords, proxies. */
const root = tempDir();
const log = [];
let server, port, at, first;

for (const k of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) delete process.env[k], delete process.env[k.toUpperCase()];

const listen = async (s) => (await new Promise((r) => s.listen(0, "127.0.0.1", r)), s.address().port);
const secret = `Basic ${btoa("ada:engine")}`;

before(async () => {
  const git = gitIn(root);
  const { workTree: cwd } = await git.init("one");
  for (let i = 0; i < 40; i++) writeFile(cwd, `d${i % 5}/f${i}`, `${i}\n`.repeat(200));
  await git.run(["add", "."], { cwd });
  await git.run(["commit", "-qm", "first"], { cwd });
  await git.run(["tag", "-am", "a tag", "v1"], { cwd });
  first = (await git.run(["rev-parse", "HEAD"], { cwd })).stdout.trim();
  await git.run(["clone", "-q", "--bare", "one", "packed.git"]);
  await git.run(["repack", "-adq"], { cwd: `${root}/packed.git` });
  await git.run(["bundle", "create", "-q", "../first.bundle", "main"], { cwd });
  fs.writeFileSync(`${cwd}/more`, "more\n");
  await git.run(["add", "more"], { cwd });
  await git.run(["commit", "-qm", "second"], { cwd });
  await git.run(["push", "-q", "../packed.git", "main"], { cwd });
  await git.run(["bundle", "create", "-q", "../second.bundle", `${first}..main`], { cwd });
  await git.run(["update-server-info"], { cwd });
  await git.run(["update-server-info"], { cwd: `${root}/packed.git` });
  await git.run(["config", "set", "http.receivepack", "true"], { cwd: `${root}/packed.git` });

  const serve = nodeListener(git.httpHandler({ root, prefix: "/git", exportAll: true }));
  server = http.createServer((q, a) => {
    log.push(`${q.method} ${q.url}`);
    const [, kind, rest] = /^\/(\w+)\/(.*)$/.exec(q.url) ?? [];
    const refuse = (status, headers = {}) => a.writeHead(status, headers).end("no\n");
    const on = () => ((q.url = `/git/${rest}`), serve(q, a));
    if (kind === "git") return serve(q, a);
    if (kind === "old") return a.writeHead(301, { Location: `/git/${rest}` }).end();
    if (kind === "round") return a.writeHead(302, { Location: `/round/${rest}` }).end();
    if (kind === "basic") return q.headers.authorization === secret ? on() : refuse(401, { "WWW-Authenticate": 'Basic realm="here"' });
    if (kind === "header") return q.headers["x-pass"] === "engine" ? on() : refuse(403);
    if (kind === "cookie") {
      a.setHeader("Set-Cookie", ["seen=yes; Path=/; Max-Age=3600", "gone=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT", "session=2; Path=/cookie"]);
      return /\bpass=1\b/.test(q.headers.cookie ?? "") ? on() : refuse(403);
    }
    if (kind === "files") {
      const file = path.join(root, decodeURIComponent(rest.replace(/\?.*/, "")));
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return refuse(404);
      const from = Number(/^bytes=(\d+)-$/.exec(q.headers.range ?? "")?.[1] ?? 0);
      return a.writeHead(from ? 206 : 200).end(fs.readFileSync(file).subarray(from));
    }
    return refuse(500);
  });
  port = await listen(server);
  at = `http://127.0.0.1:${port}`;
});
after(() => server.close());

const subjects = async (git, cwd) => (await git.run(["log", "--format=%s"], { cwd })).stdout;

test("an address that has moved", async () => {
  const git = gitIn(tempDir());
  const { workTree: cwd } = await git.clone(`${at}/old/packed.git`, "a");
  assert.equal(await subjects(git, cwd), "second\nfirst\n");
  assert.equal(fs.readFileSync(`${cwd}/d4/f39`, "utf8"), "39\n".repeat(200));
  await git.run(["commit", "-q", "--allow-empty", "-m", "third"], { cwd });
  await git.run(["push", "-q", "origin", "HEAD:refs/heads/moved"], { cwd });
  await assert.rejects(git.run(["-c", "http.followRedirects=false", "ls-remote", `${at}/old/packed.git`]), /unable to access '.*old\/packed\.git\/': .*301/);
  await assert.rejects(git.run(["-c", "http.maxRedirects=3", "ls-remote", `${at}/round/packed.git`]), /Maximum \(\d+\) redirects followed/);
});

test("a repository made of plain files", async () => {
  for (const name of ["one/.git", "packed.git"]) {
    const git = gitIn(tempDir());
    const { workTree: cwd } = await git.clone(`${at}/files/${name}`, "a");
    assert.equal(await subjects(git, cwd), "second\nfirst\n");
    assert.equal((await git.run(["fsck"], { cwd })).stdout, "");
    assert.match((await git.run(["ls-remote", "origin"], { cwd })).stdout, /\trefs\/tags\/v1\^\{\}\n/);
    await assert.rejects(git.run(["push", "origin", "HEAD:x"], { cwd }), /Cannot access URL/);
  }
  await assert.rejects(gitIn(tempDir()).clone(`${at}/files/nothing`, "a"), /repository '.*' not found/);
});

test("passwords from the address, a file and a helper", async () => {
  const dir = tempDir();
  const git = gitIn(dir);
  const see = async (args, o) => (await git.run([...args, "refs/heads/main"], o)).stdout.length;
  assert.equal(await see(["ls-remote", `http://ada:engine@127.0.0.1:${port}/basic/packed.git`]), 57);
  await assert.rejects(git.run(["ls-remote", `${at}/basic/packed.git`], { env: { GIT_TERMINAL_PROMPT: "0" } }), /could not read Username for '.*': terminal prompts disabled/);
  assert.equal(await see(["-c", "credential.username=ada", "-c", "credential.helper=!f() { cat >> asked; echo password=engine; }; f", "ls-remote", `${at}/basic/packed.git`]), 57);
  assert.match(fs.readFileSync(`${dir}/asked`, "utf8"), /^protocol=http\nhost=127\.0\.0\.1:\d+\nusername=ada\nwwwauth\[\]=Basic realm="here"\n/m);
  fs.writeFileSync(`${dir}/.netrc`, "machine other login x password y\nmachine 127.0.0.1\n  login ada\n  password engine\n");
  assert.equal(await see(["ls-remote", `${at}/basic/packed.git`]), 57);
});

test("cookies and headers", async () => {
  const dir = tempDir();
  const git = gitIn(dir);
  const jar = `${dir}/jar`;
  await assert.rejects(git.run(["ls-remote", `${at}/cookie/packed.git`]), /403/);
  fs.writeFileSync(jar, "# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tpass\t1\nother.example\tFALSE\t/\tFALSE\t0\tpass\t2\n");
  await git.run(["-c", `http.cookieFile=${jar}`, "-c", "http.saveCookies=true", "clone", "-q", `${at}/cookie/packed.git`, "a"]);
  const kept = fs.readFileSync(jar, "utf8");
  assert.match(kept, /^127\.0\.0\.1\tFALSE\t\/\tFALSE\t\d{10}\tseen\tyes$/m);
  assert.match(kept, /\tpass\t1$/m);
  assert.doesNotMatch(kept, /gone/);
  await assert.rejects(git.run(["ls-remote", `${at}/header/packed.git`]), /403/);
  await git.run(["-c", `http.${at}.extraHeader=X-Pass: engine`, "ls-remote", `${at}/header/packed.git`]);
});

test("through a proxy", async () => {
  const seen = [];
  const proxy = http.createServer((q, a) => {
    seen.push(`${q.method} ${new URL(q.url).pathname}`);
    if (q.headers["proxy-authorization"] !== secret) return a.writeHead(407, { "Proxy-Authenticate": 'Basic realm="proxy"' }).end();
    const { "proxy-authorization": _, ...headers } = q.headers;
    q.pipe(http.request(q.url, { method: q.method, headers }, (r) => (a.writeHead(r.statusCode, r.headers), r.pipe(a))));
  });
  const via = await listen(proxy);
  try {
    const git = gitIn(tempDir());
    const { workTree: cwd } = await git.clone("http://nowhere.invalid/x", "x").catch(() => git.init("x"));
    await git.run(["-c", `http.proxy=http://ada:engine@127.0.0.1:${via}`, "fetch", "-q", `${at}/git/packed.git`, "main"], { cwd });
    assert.equal(seen.filter((l) => l === "POST /git/packed.git/git-upload-pack").length > 0, true);
    seen.length = 0;
    await git.run(["ls-remote", `${at}/git/packed.git`], { env: { http_proxy: `http://ada:engine@127.0.0.1:${via}` } });
    assert.equal(seen[0], "GET /git/packed.git/info/refs");
    seen.length = 0;
    await git.run(["ls-remote", `${at}/git/packed.git`], { env: { http_proxy: `http://127.0.0.1:${via}`, no_proxy: "127.0.0.1" } });
    assert.deepEqual(seen, []);
  } finally {
    proxy.close();
  }
});

test("through a SOCKS proxy", async () => {
  const seen = [];
  const socks = net.createServer((c) => {
    c.on("error", () => {});
    c.once("data", (hello) => {
      seen.push(hello[0]);
      const on = (request) => {
        const to = request.readUInt16BE(request.length - 2);
        const there = net.connect(to, "127.0.0.1", () => (c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])), c.pipe(there).pipe(c)));
        there.on("error", () => c.destroy());
      };
      c.write(Buffer.from([5, 0])), c.once("data", on);
    });
  });
  const via = await listen(socks);
  try {
    const git = gitIn(tempDir());
    for (const kind of ["socks5", "socks5h"]) await git.run(["-c", `http.proxy=${kind}://127.0.0.1:${via}`, "ls-remote", `${at}/git/packed.git`]);
    assert.deepEqual([...new Set(seen)], [5]);
  } finally {
    socks.close();
  }
});

test("bundles to start from", async () => {
  writeFile(root, "list", `[bundle]\n\tversion = 1\n\tmode = all\n\theuristic = creationToken\n[bundle "one"]\n\turi = first.bundle\n\tcreationToken = 1\n[bundle "two"]\n\turi = ${at}/files/second.bundle\n\tcreationToken = 2\n`);
  const git = gitIn(tempDir());
  log.length = 0;
  const { stderr } = await git.run(["clone", "-q", `--bundle-uri=${at}/files/list`, `${at}/git/packed.git`, "a"]);
  assert.doesNotMatch(stderr, /bundle/);
  assert.deepEqual(log.filter((l) => l.includes("/files/")).sort(), ["GET /files/first.bundle", "GET /files/list", "GET /files/second.bundle"]);
  const cwd = path.join(git.options.cwd, "a");
  assert.equal((await git.run(["for-each-ref", "--format=%(refname)", "refs/bundles"], { cwd })).stdout, "refs/bundles/heads/main\n");
  assert.equal((await git.run(["config", "get", "fetch.bundleCreationToken"], { cwd })).stdout, "2\n");
  await git.run(["clone", "-q", `--bundle-uri=${at}/files/first.bundle`, `${at}/git/packed.git`, "b"]);
  const { stderr: lost } = await git.run(["clone", `--bundle-uri=${at}/files/none`, `${at}/git/packed.git`, "c"]);
  assert.match(lost, /warning: failed to download bundle from URI '.*none'/);
});
