import assert from "node:assert/strict";
import { test } from "node:test";
import { Git, MemoryFileSystem, portablePlatform } from "../dist/index.js";
import { author } from "./helpers.mjs";

/** Things that hold for any content, tried on made-up content. SEED=n makes up something else, ROUNDS=n makes more of it. */
const seed = Number(process.env.SEED ?? 1);
const rounds = Number(process.env.ROUNDS ?? 12);

/** A small generator (mulberry32): the same numbers for the same seed. */
function dice(n) {
  let a = (seed * 7919 + n) >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const upTo = (m) => Math.floor(next() * m);
  return { upTo, one: (list) => list[upTo(list.length)], maybe: (p) => next() < p };
}

const words = ["a", "b", "c", "{", "}", "", "  a", "a ", "\tb", "return;", "é", "+", "-", "--", "@@ -1 +1 @@", "\\ No newline"];
const text = (d, n) => Array.from({ length: d.upTo(n) }, () => d.one(words));
const join = (lines, d) => lines.join("\n") + (lines.length && d.maybe(0.8) ? "\n" : "");
function edit(lines, d) {
  const out = [...lines];
  for (let i = 1 + d.upTo(6); i; i--) {
    const at = d.upTo(out.length + 1);
    if (d.maybe(0.2)) out.push(...out.splice(at, 1 + d.upTo(5)));
    else out.splice(at, d.upTo(4), ...text(d, 4));
  }
  return out;
}

async function repo(d) {
  const fs = new MemoryFileSystem();
  const git = new Git(portablePlatform({ fs }), { author, cwd: "/r", config: { "init.defaultBranch": "main" }, env: { GIT_COMMITTER_DATE: "@1700000000 +0000", GIT_AUTHOR_DATE: "@1700000000 +0000" } });
  await git.init("/r");
  const encode = new TextEncoder();
  const write = (name, s) => {
    let dir = "/r";
    for (const part of name.split("/").slice(0, -1)) if (!fs.stat((dir += `/${part}`))) fs.mkdir(dir);
    fs.writeFile(`/r/${name}`, typeof s === "string" ? encode.encode(s) : s);
  };
  const read = (name) => new TextDecoder().decode(fs.readFile(`/r/${name}`));
  const run = async (args, o) => (await git.run(args.split(" ").filter(Boolean), { cwd: "/r", ...o })).stdout;
  return { git, fs, write, read, run, d };
}

/** Commits, branches, merges and tags over a handful of files. */
async function history(r, steps) {
  const { d, run, write, fs } = r;
  const files = new Map();
  const branches = ["main"];
  await run("commit -q --allow-empty -m root");
  for (let i = 0; i < steps; i++) {
    const roll = d.upTo(10);
    if (roll === 0) {
      const name = `b${i}`;
      await run(`switch -q -c ${name}`);
      branches.push(name);
    } else if (roll === 1) await run(`switch -q ${d.one(branches)}`);
    else if (roll === 2) await run(`merge -q -X ours -m merge${i} ${d.one(branches)}`, { accept: "any" });
    else if (roll === 3) await run(`tag -am tag${i} t${i}`);
    else {
      const name = d.one(["a", "b", "d/a", "d/e/f", "g.txt"]);
      const next = edit(files.get(name) ?? text(d, 30), d);
      files.set(name, next);
      if (d.maybe(0.15)) await run(`rm -q --ignore-unmatch ${name}`);
      else write(name, join(next, d));
      await run("add -A");
      await run(`commit -q --allow-empty -m c${i}`);
    }
    if (fs.stat("/r/.git/MERGE_HEAD")) await run("add -A"), await run("commit -q --no-edit");
  }
}

test("a patch turns one text into the other, and back", async () => {
  for (let n = 0; n < rounds; n++) {
    const d = dice(n);
    const r = await repo(d);
    const from = text(d, 60);
    const [a, b] = [join(from, d), join(edit(from, d), d)];
    r.write("f", a);
    await r.run("add f");
    for (const how of ["", "--patience", "--histogram", "--minimal", "-U7 --inter-hunk-context=3", "--indent-heuristic -U2", "--binary"]) {
      r.write("f", b);
      const patch = await r.run(`diff ${how}`);
      if (patch === "") {
        assert.equal(a, b);
        continue;
      }
      await r.run("apply -R", { stdin: patch });
      assert.equal(r.read("f"), a, `round ${n}, ${how} back`);
      await r.run("apply", { stdin: patch });
      assert.equal(r.read("f"), b, `round ${n}, ${how}`);
    }
  }
});

test("a merge of changes far apart holds both, in either order", async () => {
  for (let n = 0; n < rounds; n++) {
    const d = dice(100 + n);
    const r = await repo(d);
    const middle = Array.from({ length: 12 }, (_, i) => `line ${i}`);
    const [top, end] = [text(d, 20), text(d, 20)];
    const [top2, end2] = [edit(top, d), edit(end, d)];
    const all = (x, y) => [...x, ...middle, ...y, ""].join("\n");
    r.write("base", all(top, end));
    r.write("ours", all(top2, end));
    r.write("theirs", all(top, end2));
    assert.equal(await r.run("merge-file -p ours base theirs"), all(top2, end2), `round ${n}`);
    assert.equal(await r.run("merge-file -p theirs base ours"), all(top2, end2), `round ${n}, the other way`);
  }
});

test("packing keeps every byte", async () => {
  for (let n = 0; n < rounds / 3; n++) {
    const d = dice(200 + n);
    const r = await repo(d);
    let bytes = Uint8Array.from({ length: 20000 + d.upTo(50000) }, () => d.upTo(d.maybe(0.5) ? 4 : 256));
    const kept = [];
    for (let i = 0; i < 6; i++) {
      kept.push(bytes);
      r.write(`f${i}`, bytes);
      const at = d.upTo(bytes.length);
      bytes = Uint8Array.from([...bytes.subarray(d.upTo(at)), ...bytes.subarray(0, at), ...Uint8Array.from({ length: d.upTo(300) }, () => d.upTo(256))]);
    }
    await r.run("add .");
    await r.run("commit -qm bytes");
    await r.run(`repack -adfq --window=${2 + d.upTo(20)} --depth=${1 + d.upTo(30)}`);
    assert.match(await r.run("count-objects -v"), /^count: 0\n/);
    for (const [i, want] of kept.entries()) assert.ok(Buffer.from(want).equals((await r.git.run(["cat-file", "blob", `:f${i}`], { cwd: "/r" })).stdoutBytes), `round ${n}, f${i}`);
    assert.equal(await r.run("fsck --strict"), "");
  }
});

test("a history is the same after a stream, a bundle, a clone, a repack and with a commit graph", async () => {
  for (let n = 0; n < rounds / 2; n++) {
    const d = dice(300 + n);
    const r = await repo(d);
    await history(r, 40);
    const refs = await r.run("for-each-ref --format=%(objectname)%20%(refname) refs/heads refs/tags");
    const questions = ["log --all --format=%H%P --topo-order", "log --graph --all --format=%s", "log --format=%s -- d", "rev-list --count --all", "rev-list --count --left-right main...HEAD", "rev-list --objects --all --no-object-names", "log --stat --format=%h -M -5", "blame -s HEAD -- a", "describe --always --all"];
    const ask = async () => Promise.all(questions.map(async (q) => (await r.git.run(q.split(" "), { cwd: "/r", accept: "any" })).stdout));
    const before = await ask();
    const same = async (what, dir) => assert.equal(await r.run("for-each-ref --format=%(objectname)%20%(refname) refs/heads refs/tags", { cwd: dir }), refs, `round ${n}: ${what}`);

    const stream = await r.run("fast-export --all --signed-tags=strip");
    await r.git.init("/stream");
    await r.run("fast-import --quiet", { cwd: "/stream", stdin: stream });
    await same("stream", "/stream");
    await r.run("bundle create -q /all.bundle --all");
    await r.git.init("/bundle");
    await r.run("fetch -q --update-head-ok /all.bundle refs/*:refs/*", { cwd: "/bundle" });
    await same("bundle", "/bundle");
    await r.run("clone -q --mirror /r /clone.git", { cwd: "/" });
    await same("clone", "/clone.git");
    assert.equal(await r.run("fsck --strict --no-dangling", { cwd: "/clone.git" }), "");
    await r.run("repack -adq --write-bitmap-index");
    await r.run("commit-graph write --reachable --changed-paths");
    await r.run("pack-refs --all");
    assert.deepEqual(await ask(), before, `round ${n}: repacked`);
    await r.run("status");
    assert.equal(await r.run("status --porcelain"), "", `round ${n}: clean`);
  }
});
