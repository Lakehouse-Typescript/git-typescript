import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isFolded, type IndexEntry } from "../index/index.js";
import { modeType } from "../objects/tree.js";
import { S_IFLNK, S_IFMT } from "../platform/types.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { LockFile } from "../util/lock.js";
import { quotePath } from "../util/quote.js";
import { pathArgument, pathList } from "../worktree/arguments.js";
import { WorkTree } from "../worktree/worktree.js";

export function checkoutIndex(c: Invocation): number {
  const { ctx } = c;
  let all = false;
  let skipped = false;
  let force = false;
  let quiet = false;
  let create = true;
  let index = false;
  let nul = false;
  let stdin = false;
  let temp: boolean | null = null;
  let prefix: BStr | null = null;
  let stage = 0;
  const args = new Options(ctx, ["git checkout-index [<options>] [--] [<file>...]"])
    .bool("a,all", "check out all files in the index", (v) => (all = v))
    .bool("ignore-skip-worktree-bits", "do not skip files with skip-worktree set", (v) => (skipped = v))
    .bool("f,force", "force overwrite of existing files", (v) => (force = v))
    .bool("q,quiet", "no warning for existing files and files not in index", (v) => (quiet = v))
    .bool("n,no-create", "don't checkout new files", (v) => (create = !v))
    .bool("u,index", "update stat information in the index file", (v) => (index = v))
    .flag("z", "paths are separated with NUL character", () => (nul = true))
    .bool("stdin", "read list of paths from the standard input", (v) => (stdin = v))
    .bool("temp", "write the content to temporary files", (v) => (temp = v))
    .str("prefix", "string", "when creating files, prepend <string>", (v) => (prefix = v))
    .str("stage", "(1|2|3|all)", "copy out the files from named stage", (v) => {
      if (v === "all") stage = -1;
      else if (/^[123]/.test(v ?? "")) stage = Number(v![0]);
      else throw fatal("stage should be between 1 and 3 or all");
    }, { noNeg: true, hint: "(1|2|3|all)" })
    .parse(c.args);

  const { repo } = c;
  const ix = repo.readIndex();
  const wt = new WorkTree(repo, () => ix);
  if (stage === -1) {
    if (temp === false) throw fatal("options '--stage=all' and '--no-temp' cannot be used together");
    temp = true;
  }
  // Stat data is only worth keeping for the files of the work tree itself.
  if (prefix !== null && prefix !== "") index = false;
  const lock: LockFile | null = index && !temp ? repo.lockIndex() : null;
  let errors = false;
  const quote = repo.config.bool("core.quotepath", true);

  const shown = (path: BStr): BStr => (nul ? repo.relPath(path) : quotePath(repo.relPath(path), quote));
  const toTemp = (e: IndexEntry): BStr => {
    if (modeType(e.mode) === "commit") throw fatal(`cannot create temporary submodule ${e.path}`);
    const link = (e.mode & S_IFMT) === S_IFLNK;
    const blob = repo.odb.tryRead(e.oid);
    if (blob?.type !== "blob") {
      ctx.error(`unable to read sha1 file of ${e.path} (${e.oid})`);
      errors = true;
      return writeTemp(link ? ".merge_link_" : ".merge_file_", new Uint8Array(0));
    }
    const data = link ? blob.data : wt.converter().toWorktree(e.path, blob.data, { blob: e.oid });
    return writeTemp(link ? ".merge_link_" : ".merge_file_", data);
  };
  const writeTemp = (stem: BStr, data: Uint8Array): BStr => {
    const { fs } = ctx;
    const root = repo.requireWorkTree();
    for (;;) {
      const name = stem + randomLetters(ctx.platform.randomBytes(6));
      if (fs.lstat(`${root}/${name}`)) continue;
      fs.writeFile(`${root}/${name}`, data, { mode: 0o600 });
      return name;
    }
  };
  const write = (e: IndexEntry): void => {
    if (temp) {
      ctx.out(`${toTemp(e)}\t${shown(e.path)}${nul ? "\0" : "\n"}`);
      return;
    }
    if (!wt.checkout(e, { force, quiet, onlyExisting: !create, ...(prefix !== null ? { prefix } : {}), index: ix })) errors = true;
    else if (index) ix.changed = true;
  };
  const several = (path: BStr, list: (IndexEntry | null)[]): void => {
    ctx.out(`${list.map((e) => (e ? toTemp(e) : ".")).join(" ")}\t${shown(path)}${nul ? "\0" : "\n"}`);
  };

  const one = (path: BStr): void => {
    const stages = ix.stages(path);
    const merged = ix.get(path);
    const folded = merged !== null && isFolded(merged);
    if (!folded && !skipped && (merged ?? stages.find((x) => x))?.skipWorktree) {
      if (!quiet) ctx.err(`git checkout-index: ${path} has skip-worktree enabled; use '--ignore-skip-worktree-bits' to checkout\n`);
      errors = true;
      return;
    }
    if (stage === -1) {
      if (stages.some((x) => x)) return several(path, stages);
      if (merged && !folded) return;
    }
    const e = stage > 0 ? stages[stage - 1] : merged;
    if (stage >= 0 && e && !folded) return write(e);
    if (!quiet) {
      const why = folded ? "is a sparse directory" : !ix.has(path) ? "is not in the cache" : stage ? `does not exist at stage ${stage}` : "is unmerged";
      ctx.err(`git checkout-index: ${path} ${why}\n`);
    }
    errors = true;
  };

  try {
    if (args.length) {
      if (all) throw fatal("git checkout-index: don't mix '--all' and explicit filenames");
      if (stdin) throw fatal("git checkout-index: don't mix '--stdin' and explicit filenames");
      for (const a of args) one(pathArgument(repo, a));
    }
    if (stdin) {
      if (all) throw fatal("git checkout-index: don't mix '--all' and '--stdin'");
      for (const p of pathList(bin(ctx.stdin.readAll()), nul, "line is badly quoted")) one(pathArgument(repo, p));
    }
    if (all) {
      let last: BStr | null = null;
      for (const e of skipped ? ix.entries : ix.rows) {
        if (e.skipWorktree && !skipped) continue;
        if (stage === -1) {
          if (e.stage === 0 || e.path === last) continue;
          last = e.path;
          if (e.path.startsWith(repo.prefix)) several(e.path, ix.stages(e.path));
        } else if (e.stage === stage) {
          if (repo.prefix !== "" && !e.path.startsWith(repo.prefix)) continue;
          write(e);
        }
      }
    }
    if (lock && ix.changed && !errors) ix.writeTo(lock);
  } finally {
    lock?.rollback();
  }
  return errors ? 1 : 0;
}

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
function randomLetters(b: Uint8Array): BStr {
  return Array.from(b, (x) => LETTERS[x % LETTERS.length]!).join("");
}
