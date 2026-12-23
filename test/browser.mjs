// Runs the browser entry in a real browser: `node test/browser.mjs` (needs Playwright with Chromium).
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { build } from "esbuild";

const { chromium } = createRequire(import.meta.url)("playwright");
const { outputFiles } = await build({ entryPoints: ["dist/browser.js"], bundle: true, platform: "browser", format: "esm", minify: true, write: false });
const code = outputFiles[0].text;
const server = http.createServer((q, r) => {
  const js = q.url === "/git.js";
  r.writeHead(200, { "content-type": js ? "text/javascript" : "text/html" });
  r.end(js ? code : "<!doctype html><title>git</title>");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
page.on("pageerror", (e) => console.error("page:", e.message));
await page.goto(origin);

const first = await page.evaluate(async () => {
  const { createGit } = await import("/git.js");
  const git = await createGit({ store: "demo", author: { name: "Ada", email: "ada@example.com" } });
  const repo = await git.init("/work", { initialBranch: "main" });
  const text = new TextEncoder();
  git.files.writeFile("/work/hello.txt", text.encode("hello\n"));
  await repo.add();
  const c = await repo.commit("from the browser");
  await git.flush();
  return { oid: c.oid, clean: (await repo.status()).clean };
});
assert.equal(first.clean, true);

// A new page starts from what the first one stored.
const again = await context.newPage();
await again.goto(origin);
const second = await again.evaluate(async () => {
  const { createGit } = await import("/git.js");
  const git = await createGit({ store: "demo" });
  const repo = await git.open("/work");
  return { log: (await repo.log()).map((c) => [c.oid, c.subject]), text: await repo.readTextFile("HEAD", "hello.txt"), clean: (await repo.status()).clean, fsck: await repo.fsck() };
});
assert.deepEqual(second, { log: [[first.oid, "from the browser"]], text: "hello\n", clean: true, fsck: [] });
console.log(`ok: ${(code.length / 1024).toFixed(0)} KiB bundle, session stored and reopened`);
await browser.close();
server.close();
