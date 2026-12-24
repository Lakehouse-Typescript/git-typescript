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
