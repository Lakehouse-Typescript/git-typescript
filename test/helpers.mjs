import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGit, Git, GitCommandError, nodePlatform } from "../dist/index.js";

// Answers must not depend on who runs the tests.
for (const k of Object.keys(process.env)) if ((k.startsWith("GIT_") && k !== "GIT_BINARY" && k !== "GIT_EXEC_PATH") || /^(EDITOR|VISUAL|PAGER)$/.test(k)) delete process.env[k];

const made = [];
process.on("exit", () => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

export function tempDir() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-ts-")));
  made.push(d);
  return d;
}

export const author = { name: "Ada Lovelace", email: "ada@example.com" };
const settings = (cwd) => ({
  cwd,
  author,
  env: { HOME: cwd, XDG_CONFIG_HOME: undefined, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(cwd, ".gitconfig"), TZ: "UTC", GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
  config: { "init.defaultBranch": "main", "advice.detachedHead": false },
});

/** The same calls answered by an installed git: set GIT_BINARY to check the tests themselves. */
class Installed extends Git {
  async run(args, o = {}) {
    const env = { ...process.env, ...this.context(o).env, LC_ALL: "C" };
    for (const [k, v] of Object.entries({ ...this.options.env, ...o.env })) if (v === undefined) delete env[k];
    const config = Object.entries(this.options.config ?? {}).flatMap(([k, v]) => ["-c", `${k}=${v}`]);
    const child = spawn(process.env.GIT_BINARY, [...config, ...args], { cwd: o.cwd ?? this.options.cwd, env });
    child.stdin.on("error", () => {}).end(o.stdin ?? "");
    const all = async (s) => Buffer.concat(await s.toArray());
    const [out, err, status] = await Promise.all([all(child.stdout), all(child.stderr), new Promise((r) => child.on("close", r))]);
    const result = { exitCode: status, stdoutBytes: new Uint8Array(out), stdout: out.toString(), stderr: err.toString(), code: status === 0 ? null : "FATAL" };
    // The library distinguishes a valid commit with no matching tag from an unknown revision.
    if (status === 128 && args[0] === "describe" && /^fatal: (No names found, cannot describe anything\.|No (annotated )?tags can describe |no tag exactly matches )/m.test(result.stderr)) {
      result.code = "NOT_FOUND";
    } else if (status !== 0 && args[0] !== "diff") {
      const { stdout } = await this.run(["diff", "--name-only", "--diff-filter=U"], { ...o, stdin: "", accept: "any" });
      if (stdout !== "") result.code = "MERGE_CONFLICT";
    }
    if (o.accept !== "any" && !(o.accept ?? [0]).includes(status)) throw new GitCommandError(args, result);
    return result;
  }
  stream(args, o) {
    return new ReadableStream({ start: async (to) => (to.enqueue((await this.run(args, o)).stdoutBytes), to.close()) });
  }
}

export function gitIn(cwd, extra = {}) {
  const s = { ...settings(cwd), ...extra };
  return process.env.GIT_BINARY ? new Installed(nodePlatform, s, () => ({ PATH: process.env.PATH })) : createGit(process.env.THREADS ? { ...s, threads: Number(process.env.THREADS) } : s);
}

export async function newRepo(options = {}) {
  const dir = tempDir();
  const repo = await gitIn(dir).init(dir, options);
  return { dir, repo, write: (name, text) => writeFile(dir, name, text), read: (name) => fs.readFileSync(path.join(dir, name), "utf8") };
}
export function writeFile(dir, name, text) {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}
