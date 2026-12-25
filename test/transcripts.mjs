import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { Git, MemoryFileSystem, nodePlatform, portablePlatform } from "../dist/index.js";
import { gitIn, tempDir } from "./helpers.mjs";
import { parts, Shell, text, utf8 } from "./shell.mjs";

/**
 * A transcript is a Markdown file whose indented parts hold commands and what they print: first the output, then the
 * messages, then the status in brackets unless it is 0. Every git command happens a minute after the one before.
 *
 *     node test/transcripts.mjs --record [name...]     write down what the git of GIT_BINARY prints
 */
export const folder = new URL("./transcripts/", import.meta.url).pathname;
const programs = new URL("./programs", import.meta.url).pathname;
export const names = () => fs.readdirSync(folder).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));

/** Where a transcript runs: with refs in files on a disk, with a reftable, and in memory with nothing from Node.js. */
export const PLACES = ["disk", "reftable", "memory"];

export function parse(source) {
  const steps = [];
  const only = /<!-- only: ([\w ]+) -->/.exec(source)?.[1].split(" ") ?? PLACES;
  let step = null;
  source.split("\n").forEach((line, i) => {
    if (line.startsWith("    $ ")) steps.push((step = { at: i + 1, command: line.slice(6), more: [], want: [], from: i, to: i + 1 }));
    else if (step && /^    >( |$)/.test(line) && step.want.length === 0) step.more.push(line.slice(6)), (step.to = i + 1);
    else if (step && line.startsWith("    ")) step.want.push(line.slice(4)), (step.to = i + 1);
    else if (step && line === "") step.want.push("");
    else step = null;
  });
  for (const s of steps) while (s.want.at(-1) === "") s.want.pop();
  return { only, steps };
}

const FIXED = { GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Grace", GIT_COMMITTER_EMAIL: "grace@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_DISCOVERY_ACROSS_FILESYSTEM: "1", TZ: "UTC", LC_ALL: "C.UTF-8", TERM: "dumb", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_TEMPLATE_DIR: "", GIT_TEST_MAINT_AUTO_DETACH: "0" };

// The library never starts an editor on its own. Here the commands find the one they would find in a terminal.
const EDITORS = { GIT_EDITOR: undefined, GIT_SEQUENCE_EDITOR: undefined };

function place(where) {
  if (where === "memory") {
    const files = new MemoryFileSystem();
    files.mkdir("/w");
    return { root: "/w", files, env: {}, git: new Git(portablePlatform({ fs: files }), { cwd: "/w", env: EDITORS }) };
  }
  const root = tempDir();
  const env = where === "reftable" ? { GIT_DEFAULT_REF_FORMAT: "reftable" } : {};
  return { root, files: nodePlatform.fs, env, git: gitIn(root, { author: undefined, config: {}, env: EDITORS }) };
}

/** Runs the steps; `check(step, got)` gets the lines that each one printed. */
export async function play({ steps }, where, check) {
  const { root, files, env, git: ours } = place(where);
  let clock = 1700000000;
  const real = process.env.GIT_BINARY;
  const git = async (args, { cwd, stdin, env }) => {
    const now = String((clock += 60));
    env = { ...env, GIT_TEST_DATE_NOW: now, GIT_AUTHOR_DATE: env.GIT_AUTHOR_DATE ?? `@${now} +0100`, GIT_COMMITTER_DATE: env.GIT_COMMITTER_DATE ?? `@${now} +0100` };
    args = args.map((a) => Buffer.from(a, "latin1").toString("utf8"));
    if (real) {
      const r = spawnSync(real, args, { cwd, input: stdin, env: { ...process.env, ...env }, maxBuffer: 1 << 28 });
      return { status: r.status ?? 128 + r.signal, out: text(r.stdout), err: text(r.stderr) };
    }
    const r = await ours.run(args, { cwd, stdin, env, accept: "any" });
    return { status: r.exitCode, out: text(r.stdoutBytes), err: utf8(r.stderr) };
  };
  const shell = new Shell(files, root, git, { ...FIXED, HOME: root, XDG_CONFIG_HOME: `${root}/.config`, PATH: `${programs}:${process.env.PATH}`, TEST_GIT: real ?? path.join(programs, "../../bin/git-ts.cjs"), ...env });
  const version = (await shell.line("git version")).out.trim().slice(12);
  const programsOfGit = (await shell.line("git --exec-path")).out.trim();
  clock = 1700000000;
  for (const s of steps) {
    const r = await shell.line(utf8(s.command), s.more.map(utf8));
    const shown = (t) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.from(t, "latin1")).replaceAll(root, "/w").replaceAll(`gui/${process.getuid?.() ?? 0} /w/Library/LaunchAgents/`, "gui/UID /w/Library/LaunchAgents/").replaceAll(version, "VERSION").replaceAll(programsOfGit, "/libexec").replace(/\.\d{10}\.git\./g, ".NOW.git.").replace(/(crash_)\d+/g, "$1PID").replace(/(git-difftool\.)\w+/g, "$1XXXXXX").replace(/(schedule_\w+_)\w+/g, "$1XXXXXX").replace(/\0/g, "\\0").replace(/\r/g, "\\r").replace(/\x1b/g, "\\e");
    const lines = shown(r.out + (r.out && !r.out.endsWith("\n") ? "\\\n" : "") + r.err).replace(/\n$/, "").split("\n");
    while (lines.at(-1) === "") lines.pop();
    if (r.status !== 0) lines.push(`[${r.status}]`);
    check(s, lines, r.skipped);
  }
}

/** One test for every transcript that runs in this place. TRANSCRIPT=name picks one, GIT_BINARY asks that git instead. */
export function check(where) {
  const wanted = process.env.TRANSCRIPT;
  describe(where, { concurrency: 4, skip: where === "memory" && process.env.GIT_BINARY !== undefined }, () => {
    for (const name of names().filter((n) => !wanted || n === wanted)) {
      const t = parse(fs.readFileSync(`${folder}${name}.md`, "utf8"));
      if (t.only.includes(where)) test(name, () => play(t, where, (s, got) => assert.deepEqual(got, s.want, `${name}.md:${s.at} $ ${s.command}`)));
    }
  });
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const [flag, ...which] = process.argv.slice(2);
  if (flag !== "--record" || !process.env.GIT_BINARY) throw new Error("GIT_BINARY=/usr/bin/git node test/transcripts.mjs --record [name...]");
  for (const name of which.length ? which : names()) {
    const file = path.join(folder, `${name}.md`);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const t = parse(lines.join("\n"));
    const found = [];
    await play(t, t.only[0], (s, got, skipped) => {
      found.push([s, got]);
      if (skipped.length) console.log(`${name}.md:${s.at} skips ${skipped.join(" && ")}`);
    });
    for (const [s, got] of found.reverse()) lines.splice(s.from + 1 + s.more.length, s.to - s.from - 1 - s.more.length, ...got.map((l) => (l === "" ? "" : `    ${l}`)));
    fs.writeFileSync(file, lines.join("\n"));
    console.log(`${name}: ${t.steps.length} commands`);
  }
}
