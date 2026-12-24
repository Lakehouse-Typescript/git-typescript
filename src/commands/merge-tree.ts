import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { notMergeable } from "../merge/heads.js";
import { mergeCommits, mergeTrees, type TreeMergeResult } from "../merge/ort.js";
import { mergeOptions, strategyOptions } from "../merge/options.js";
import { trivialMerge } from "../merge/trivial.js";
import { adviseSubmodules } from "../merge/submodule.js";
import { modeStr } from "../objects/tree.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { mergeBases } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { relative } from "../util/paths.js";
import { quotePath } from "../util/quote.js";

interface Args {
  messages: boolean | null;
  quiet: boolean;
  nul: boolean;
  nameOnly: boolean;
  unrelated: boolean;
  stdin: boolean;
  base: BStr | null;
  strategy: BStr[];
}

export function mergeTree(c: Invocation): number {
  const { ctx, repo } = c;
  const a: Args = { messages: null, quiet: false, nul: false, nameOnly: false, unrelated: false, stdin: false, base: null, strategy: [] };
  let mode: "real" | "trivial" | null = null;
  const p = new Options(ctx, ["git merge-tree [--write-tree] [<options>] <branch1> <branch2>", "git merge-tree [--trivial-merge] <base-tree> <branch1> <branch2>"])
    .mode("write-tree", "do a real merge instead of a trivial merge", () => (mode = "real"))
    .mode("trivial-merge", "do a trivial merge only", () => (mode = "trivial"))
    .bool("messages", "also show informational/conflict messages", (v) => (a.messages = v))
    .flag("quiet", "suppress all output; only exit status wanted", () => (a.quiet = true))
    .flag("z", "separate paths with the NUL character", () => (a.nul = true))
    .flag("name-only", "list filenames without modes/oids/stages", () => (a.nameOnly = true))
    .flag("allow-unrelated-histories", "allow merging unrelated histories", () => (a.unrelated = true))
    .flag("stdin", "perform multiple merges, one per line of input", () => (a.stdin = true))
    .str("merge-base", "tree-ish", "specify a merge-base for the merge", (v) => (a.base = v))
    .str("X,strategy-option", "option=value", "option for selected merge strategy", (v) => (v === null ? (a.strategy = []) : a.strategy.push(v)));
  const rest = p.parse(c.args, { stopAtNonOption: true });
  const given = mode !== null;
  mode ??= rest.length === 2 ? "real" : "trivial";
  if (mode === "trivial" && (given ? c.args.length - rest.length > 1 : c.args.length > rest.length && rest.length === 3)) throw fatal("--trivial-merge is incompatible with all other options");
  p.exclusive([a.quiet, "--quiet"], [a.messages === true, "--messages"]);
  p.exclusive([a.quiet, "--quiet"], [a.nameOnly, "--name-only"]);
  p.exclusive([a.quiet, "--quiet"], [a.stdin, "--stdin"]);
  p.exclusive([a.quiet, "--quiet"], [a.nul, "-z"]);
  strategyOptions(mergeOptions(repo, { ours: "", theirs: "" }, true), a.strategy);
  if (a.stdin) {
    p.exclusive([a.base !== null, "--merge-base"], [true, "--stdin"]);
    a.nul = true;
    for (const line of ctx.stdin.records()) {
      const w = line.split(" ").filter((x) => x !== "");
      if (w[1] === "--" && w.length === 4) realMerge(c, { ...a, base: w[0]! }, w[2]!, w[3]!);
      else if (w.length === 2) realMerge(c, a, w[0]!, w[1]!);
      else throw fatal(`malformed input line: '${w[0] ?? ""}'.`);
      ctx.out("\0");
    }
    return 0;
  }
  if (rest.length !== (mode === "real" ? 2 : 3)) throw p.usageError();
  if (mode === "real") return realMerge(c, a, rest[0]!, rest[1]!) ? 0 : 1;
  trivialMerge(repo, rest.map((r) => trivialTree(repo, r)) as [Oid, Oid, Oid], (s) => ctx.out(s));
  return 0;
}

function trivialTree(repo: Repository, rev: BStr): Oid {
  const found = revisions(repo).find(rev);
  if (!found) throw fatal(`unknown rev ${rev}`);
  const tree = repo.peelTo(found.oid, "tree");
  if (tree === null) throw fatal(`${rev} is not a tree`, "OBJECT_TYPE_MISMATCH");
  return tree;
}

function realMerge(c: Invocation, a: Args, one: BStr, two: BStr): boolean {
  const { repo } = c;
  const rev = revisions(repo);
  const o = mergeOptions(repo, { ours: one, theirs: two }, true);
  strategyOptions(o, a.strategy);
  o.dryRun = a.quiet;
  let r: TreeMergeResult;
  if (a.base !== null) {
    const tree = (s: BStr): Oid => {
      const t = rev.find(s, { want: "treeish" });
      const found = t && repo.peelTo(t.oid, "tree");
      if (!found) throw fatal(`could not parse as tree '${s}'`);
      return found;
    };
    r = mergeTrees(repo, tree(a.base), tree(one), tree(two), o);
  } else {
    const commit = (s: BStr): Oid => {
      const f = rev.find(s);
      const oid = f && rev.commitOf(f.oid);
      if (oid) return oid;
      throw notMergeable(repo, "merge-tree", s);
    };
    const [x, y] = [commit(one), commit(two)];
    const bases = mergeBases(repo, x, y);
    if (!bases.length && !a.unrelated) throw fatal("refusing to merge unrelated histories");
    r = mergeCommits(repo, bases, x, y, o);
  }
  if (!a.quiet) show(c, a, r);
  return r.clean;
}

function show(c: Invocation, a: Args, r: TreeMergeResult): void {
  const { ctx, repo } = c;
  const end = a.nul ? "\0" : "\n";
  const high = repo.config.bool("core.quotepath", true);
  const name = (p: BStr): BStr => {
    const seen = repo.prefix === "" ? p : relative("/" + repo.prefix.replace(/\/$/, ""), "/" + p);
    return a.nul ? seen : quotePath(seen, high);
  };
  let out = a.stdin ? `${r.clean ? 1 : 0}\0` : "";
  out += r.tree + end;
  if (!r.clean) {
    let last: BStr | null = null;
    for (const s of r.conflicts) {
      if (a.nameOnly) {
        if (s.path !== last) out += name(s.path) + end;
        last = s.path;
      } else out += `${modeStr(s.mode)} ${s.oid} ${s.stage}\t${name(s.path)}${end}`;
    }
  }
  if (a.messages ?? !r.clean) {
    adviseSubmodules(repo, r.submodules);
    out += end;
    for (const m of r.messages) out += a.nul ? `${m.paths.length}\0${m.paths.map((x) => x + "\0").join("")}${m.type}\0${m.text}\n\0` : `${m.text}\n`;
  }
  ctx.out(out);
}
