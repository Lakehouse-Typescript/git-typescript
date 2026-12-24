import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { nodeListener, RefsRejectedError } from "../dist/index.js";
import { gitIn, tempDir } from "./helpers.mjs";

const basic = (name) => `Basic ${btoa(`${name}:secret`)}`;
const user = (request) => /^Basic (.*)$/.exec(request.headers.get("authorization") ?? "")?.[1]?.replace(/^.*$/, atob).split(":")[0] ?? null;
const as = (name) => ({ onCredential: ({ rejected }) => (rejected ? null : { username: name, password: "secret" }) });
const until = async (done) => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
};

async function host(options = {}, settings = {}) {
  const root = tempDir();
  const git = gitIn(root, settings);
  const handler = git.httpHandler({ root, ...options });
  const server = http.createServer(nodeListener(handler));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const close = async () => {
    server.closeAllConnections();
    server.close();
    await git.close();
  };
  return { root, git, handler, url: `http://127.0.0.1:${server.address().port}`, close };
}
async function started(settings) {
  const git = gitIn(tempDir(), settings);
  const repo = await git.init("mine");
  const first = await repo.commit({ message: "first", allowEmpty: true });
  return { git, repo, first };
}

for (const threads of [0, 1])
  test(`access is decided for each repository${threads ? ", with threads" : ""}`, async () => {
    const asked = [];
    const pushes = [];
    const logged = [];
    const h = await host(
      {
        user,
        authorize: ({ user, repository, action }) => {
          asked.push(`${user} ${action} ${repository}`);
          if (repository === "closed.git") return new Response("Closed for today.\n", { status: 503 });
          return repository === "team/app.git" ? user === "ada" || (action === "fetch" && user !== null) : action === "fetch";
        },
        onPush: async (push) => {
          pushes.push(push);
          throw new Error("no matter");
        },
        log: (text) => logged.push(text),
      },
      { threads },
    );
    for (const name of ["team/app.git", "open.git", "closed.git"]) await h.git.init(name, { bare: true });
    const ada = await started(as("ada"));
    const [sent] = await ada.repo.push({ remote: `${h.url}/team/app.git`, refspecs: ["main", "main:topic"] });
    assert.equal(sent.status, "new");
    await until(() => pushes.length > 0);
    const { oid } = ada.first;
    assert.deepEqual(pushes, [{ user: "ada", repository: "team/app.git", updates: [{ ref: "refs/heads/main", oldOid: null, newOid: oid }, { ref: "refs/heads/topic", oldOid: null, newOid: oid }] }]);
    await until(() => logged.length > 0);
    assert.match(logged.join(""), /onPush: Error: no matter/);
    // However it is written, it is the same repository.
    assert.equal((await ada.git.lsRemote(`${h.url}/team/app`, "main"))[0].oid, oid);
    assert.deepEqual(new Set(asked), new Set(["null push team/app.git", "ada push team/app.git", "null fetch team/app.git", "ada fetch team/app.git"]));

    const bob = await started(as("bob"));
    assert.equal((await bob.git.lsRemote(`${h.url}/team/app.git`, "main")).length, 1);
    await assert.rejects(bob.repo.push({ remote: `${h.url}/team/app.git`, refspecs: ["main"] }), { message: /returned error: 403$/ });
    const guest = gitIn(tempDir());
    assert.deepEqual(await guest.lsRemote(`${h.url}/open.git`), []);
    await assert.rejects(guest.lsRemote(`${h.url}/team/app.git`), { code: process.env.GIT_BINARY ? "FATAL" : "AUTH_REQUIRED" });
    await assert.rejects(guest.lsRemote(`${h.url}/closed.git`), /returned error: 503$/);
    await assert.rejects(guest.lsRemote(`${h.url}/none.git`), /not found$/);
    assert.equal((await fetch(`${h.url}/open.git`)).status, 404);
    assert.equal(pushes.length, 1);

    // What was deleted or turned down is told apart from what has changed.
    await ada.repo.push({ remote: `${h.url}/team/app.git`, refspecs: ["topic"], delete: true });
    await until(() => pushes.length > 1);
    assert.deepEqual(pushes[1].updates, [{ ref: "refs/heads/topic", oldOid: oid, newOid: null }]);
    await assert.rejects(ada.repo.push({ remote: `${h.url}/team/app.git`, refspecs: ["main"], delete: true }), RefsRejectedError);
    await h.close();
    assert.equal(pushes.length, 2);
  });

test("what the server and its hooks say", async () => {
  const h = await host({ exportAll: true, user: () => "ada" });
  await h.git.init("app.git", { bare: true });
  fs.writeFileSync(path.join(h.root, "app.git/hooks/pre-receive"), '#!/bin/sh\necho "checking for $REMOTE_USER"\nread old new ref\ntest "$ref" = refs/heads/main || { echo "only main, please" >&2; exit 1; }\n', { mode: 0o755 });
  const heard = [];
  const { repo } = await started({ onRemoteMessage: (line) => heard.push(line) });
  await repo.addRemote("origin", `${h.url}/app.git`);
  await repo.push({ refspecs: ["main"], setUpstream: true });
  assert.deepEqual(heard, ["checking for ada"]);
  await assert.rejects(repo.push({ refspecs: ["main:other"] }), (e) => {
    assert.ok(e instanceof RefsRejectedError);
    assert.deepEqual(e.updates.map((u) => [u.to, u.reason]), [["refs/heads/other", "pre-receive hook declined"]]);
    assert.equal(e.message, "refs/heads/other was rejected: pre-receive hook declined\nchecking for ada\nonly main, please");
    return true;
  });
  assert.equal(heard.at(-1), "only main, please");
  await h.close();
});

test("answers to requests that are no clone", async () => {
  const h = await host({ exportAll: true, user: (r) => (user(r) === "eve" ? new Response("No.\n", { status: 418 }) : user(r)) });
  const repo = await h.git.init("app");
  await repo.commit({ message: "one", allowEmpty: true });
  const refs = "/app/.git/info/refs?service=git-upload-pack";
  const got = await fetch(h.url + refs);
  const head = await fetch(h.url + refs, { method: "HEAD" });
  assert.deepEqual([got.status, head.status], [200, 200]);
  assert.deepEqual([head.headers.get("content-type"), await head.text()], ["application/x-git-upload-pack-advertisement", ""]);
  assert.equal((await got.text()).startsWith("001e# service=git-upload-pack\n"), true);
  assert.equal((await fetch(h.url + refs, { headers: { authorization: basic("eve") } })).status, 418);
  assert.equal((await fetch(`${h.url}/app/.git/git-upload-pack`)).status, 405);
  assert.equal((await fetch(`${h.url}/app/.git/config`)).status, 404);
  // A client that has all it wants says nothing.
  const nothing = await fetch(`${h.url}/app/.git/git-upload-pack`, { method: "POST", headers: { "content-type": "application/x-git-upload-pack-request" }, body: "0000" });
  assert.deepEqual([nothing.status, await nothing.text()], [200, ""]);
  await h.close();
});

test("the first push to an empty repository, with negotiation", async () => {
  const h = await host({ exportAll: true, user: () => "ada" });
  await h.git.init("app.git", { bare: true });
  const { repo, first } = await started({ config: { "push.negotiate": true, "init.defaultBranch": "main" } });
  const [sent] = await repo.push({ remote: `${h.url}/app.git`, refspecs: ["main"] });
  assert.deepEqual([sent.status, sent.newOid], ["new", first.oid]);
  await h.close();
});
