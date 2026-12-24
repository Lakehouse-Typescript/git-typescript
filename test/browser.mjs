// Runs the browser entry in a real browser: `node test/browser.mjs` (needs Playwright with Chromium).
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { createGit } from "../dist/index.js";
import { programs, world } from "./docs.mjs";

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
  git.files.writeFile("/work/hello.txt", "hello\n");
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
// The examples of the documentation, with a proxy that answers from this machine.
const git = createGit().httpHandler({ root: await world(), exportAll: true });
const setup = {
  name: "setup",
  setup(b) {
    b.onResolve({ filter: /^git-typescript\/browser$/ }, () => ({ path: "/git.js", external: true }));
    b.onResolve({ filter: /docs-setup/ }, () => ({ path: "same", namespace: "docs" }));
    b.onLoad({ filter: /./, namespace: "docs" }, () => ({
      contents: `export function __same(got, want, line) { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(line + " is " + JSON.stringify(got)); }`,
    }));
  },
};
const examples = programs().filter((p) => p.browser);
for (const p of examples) {
  const { outputFiles } = await build({ stdin: { contents: p.checked, loader: "ts" }, plugins: [setup], bundle: true, platform: "browser", format: "esm", target: "es2022", write: false });
  const context = await browser.newContext();
  await context.route("https://cors.example.com/github.com/octocat/**", async (route) => {
    const q = route.request();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (q.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const r = await git(new Request(q.url().replace("https://cors.example.com/github.com", "http://localhost"), { method: q.method(), headers: q.headers(), ...(q.method() === "POST" ? { body: q.postDataBuffer() } : {}) }));
    await route.fulfill({ status: r.status, headers: { ...headers, ...Object.fromEntries(r.headers) }, body: Buffer.from(await r.arrayBuffer()) });
  });
  await context.route("**/example.js", (route) => route.fulfill({ contentType: "text/javascript", body: outputFiles[0].text }));
  const page = await context.newPage();
  await page.goto(origin);
  const problem = await page.evaluate(() => import("/example.js").then(() => null, (e) => `${e.message}\n${e.stack}`));
  assert.equal(problem, null, p.where);
  await context.close();
}
console.log(`ok: ${examples.length} examples of the documentation`);

console.log(`ok: ${(code.length / 1024).toFixed(0)} KiB bundle, session stored and reopened`);
await browser.close();
server.close();
