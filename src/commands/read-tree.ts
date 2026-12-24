import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { modeType } from "../objects/tree.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { RecurseOption } from "../submodule/recurse-option.js";
import { fatal } from "../util/errors.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";

const MAX_TREES = 8;

export function readTree(c: Invocation): number {
  const { ctx } = c;
  let output: BStr | null = null;
  let empty = false;
  let merge = false;
  let reset = false;
  let prefix: BStr | null = null;
  let update = false;
  let indexOnly = false;
  let aggressive = false;
  let trivial = false;
  let dryRun = false;
  let sparse = true;
  let quiet = false;
  let verbose = false;
  let superPrefix: BStr = "";
  const recurse = new RecurseOption();
  const o = new Options(ctx, [
    "git read-tree [(-m [--trivial] [--aggressive] | --reset | --prefix=<prefix>)\n              [-u | -i]] [--index-output=<file>] [--no-sparse-checkout]\n              (--empty | <tree-ish1> [<tree-ish2> [<tree-ish3>]])",
  ])
    .str("index-output", "file", "write resulting index to <file>", (v) => (output = v), { noNeg: true })
    .bool("empty", "only empty the index", (v) => (empty = v))
    .bool("v,verbose", "be verbose", (v) => (verbose = v))
    .group("Merging")
    .flag("m", "perform a merge in addition to a read", () => (merge = true))
    .bool("trivial", "3-way merge if no file level merging required", (v) => (trivial = v))
    .bool("aggressive", "3-way merge in presence of adds and removes", (v) => (aggressive = v))
    .bool("reset", "same as -m, but discard unmerged entries", (v) => (reset = v))
    .str("prefix", "subdirectory>/", "read the tree into the index under <subdirectory>/", (v) => (prefix = v), { noNeg: true, hint: "<subdirectory>/" })
    .flag("u", "update working tree with merge result", () => (update = true))
    .str("exclude-per-directory", "gitignore", "allow explicitly ignored files to be overwritten", (v) => {
      if (!update) throw fatal("--exclude-per-directory is meaningless unless -u");
      if (v !== ".gitignore") throw fatal("--exclude-per-directory argument must be .gitignore");
    }, { noNeg: true })
    .flag("i", "don't check the working tree after merging", () => (indexOnly = true))
    .bool("n,dry-run", "don't update the index or the work tree", (v) => (dryRun = v))
    .bool("no-sparse-checkout", "skip applying sparse checkout filter", (v) => (sparse = !v))
    .bool("debug-unpack", "debug unpack-trees", () => {});
  o.str("super-prefix", "prefix", "prefixed path to initial superproject", (v) => (superPrefix = v ?? ""), { hidden: true });
  recurse.declare(o).bool("q,quiet", "suppress feedback messages", (v) => (quiet = v));
  const args = o.parse(c.args);
  const { repo } = c;
  const inside = recurse.on(repo);

  const lock = repo.lockIndex();
  try {
    if ([merge, reset, prefix !== null].filter(Boolean).length > 1) throw fatal("Which one? -m, --reset, or --prefix?");
    if (reset && prefix === null) merge = true;
    // Without -m the old index does not matter, not even when it is broken.
    const ix = merge || prefix !== null ? repo.readIndex() : new Index(repo, repo.indexPath);
    if ((merge || prefix !== null) && !reset && ix.unmerged()) throw fatal("You need to resolve your current index first");
    const trees: Oid[] = [];
    const revs = revisions(repo);
    for (const a of args) {
      const f = revs.find(a);
      if (!f) throw fatal(`Not a valid object name ${a}`);
      if (trees.length >= MAX_TREES) throw fatal(`I cannot read more than ${MAX_TREES} trees`);
      const t = repo.peelTo(f.oid, "tree");
      if (t === null) throw fatal(`failed to unpack tree object ${a}`);
      trees.push(t);
    }
    if (trees.length === 0 && !empty) {
      if (merge || prefix !== null) {
        if (prefix === null) throw fatal("you must specify at least one tree to merge");
      } else ctx.warning("read-tree: emptying the index with no arguments is deprecated; use --empty");
    }
    if (trees.length && empty) throw fatal("passing trees as arguments contradicts --empty");
    const some = merge || prefix !== null;
    if ((update || indexOnly) && !some) throw fatal(`${update ? "-u" : "-i"} is meaningless without -m, --reset, or --prefix`);
    if (update && indexOnly) throw fatal("-u and -i at the same time makes no sense");
    if (merge && trees.length === 0) throw fatal("you must specify at least one tree to merge");
    if (some && !indexOnly) repo.enterWorkTree();
    let under = prefix as BStr | null;
    if (under !== null) {
      if (under.startsWith("/")) throw fatal("Invalid prefix, prefix cannot start with '/'");
      if (under !== "" && !under.endsWith("/")) under += "/";
    }

    if (trees.length === 0) {
      ix.replaceAll([]);
      ix.resolveUndo = null;
      ix.untracked = null;
      ix.recallTrees();
    } else {
      const wt = repo.workTree === null ? null : new WorkTree(repo, () => ix);
      if (wt) {
        wt.recurse = inside;
        wt.superPrefix = superPrefix;
      }
      const r = unpackTrees(repo, ix, wt, {
        trees,
        merge,
        update,
        indexOnly,
        reset: reset ? "untracked" : false,
        aggressive,
        trivialOnly: trivial && merge,
        prefix: under ?? undefined,
        skipSparse: !sparse,
        dryRun,
        stopEarly: true,
        command: "merge",
        progress: verbose,
      });
      if (!r.ok) {
        if (!quiet) reportFailures(repo, r.failures, null, superPrefix);
        return 128;
      }
      if (merge || under !== null) ix.clearUndo();
      else ix.resolveUndo = null;
      // Trees laid over each other may make new ones, and those need their files.
      if (!some && trees.length > 1 && repo.partial) repo.prefetch(ix.rows.filter((e) => modeType(e.mode) === "blob").map((e) => e.oid));
    }
    if (dryRun) return 0;
    ix.workTreeUpdated = true;
    ix.writeTo(lock, { path: output === null ? undefined : ctx.abs(output) });
    return 0;
  } finally {
    lock.rollback();
  }
}
