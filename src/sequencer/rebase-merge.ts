import { authorOf } from "../commit/draft.js";
import { formatIdent } from "../ident.js";
import { applyTreeMerge, printMergeMessages } from "../merge/apply.js";
import { MergeFailure } from "../merge/driver.js";
import { runRerere } from "../merge/rerere.js";
import { mergeOptions, mergeVerbosity } from "../merge/options.js";
import { baseName, mergeCommits, type TreeMergeResult } from "../merge/ort.js";
import { writeMergeMessage } from "../merge/state.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { mergeBases } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { removeFile, writeText } from "../util/fsutil.js";
import { namedCommit } from "./message.js";
import { REWRITTEN, type Rebase, type StepResult } from "./rebase.js";
import { usesTrees } from "./site.js";
import type { TodoItem } from "./todo.js";

/** Heads and title of a merge line: "<label>... # <title>". */
function parseMerge(arg: BStr): { heads: BStr[]; title: BStr | null } {
  const heads: BStr[] = [];
  let rest = arg.replace(/^[ \t]+/, "");
  while (rest !== "") {
    const m = /^([^ \t]+)[ \t]*/.exec(rest)!;
    if (m[1] === "#") return { heads, title: rest.slice(m[0].length) };
    heads.push(m[1]!);
    rest = rest.slice(m[0].length);
  }
  return { heads, title: null };
}

/** Make a merge commit, like the one named if there is one. */
export async function mergeStep(r: Rebase, t: TodoItem): Promise<StepResult> {
  const { repo, state, site, o } = r;
  const { ctx } = repo;
  const { heads, title } = parseMerge(t.arg);
  const others: Oid[] = [];
  for (const h of heads) {
    const oid = r.lookup(h);
    if (oid === null) {
      ctx.error(`could not resolve '${h}'`);
      ctx.error(`unable to parse '${h}'`);
      return { stop: 1, again: true };
    }
    others.push(oid);
  }
  if (!others.length) {
    ctx.error(`nothing to merge: '${t.arg}'`);
    return { stop: 1, again: true };
  }
  const head = repo.head();
  if (head === null) {
    ctx.error("cannot merge without a current revision");
    return { stop: 1, again: true };
  }
  const like = t.oid;
  if (head === o.root) {
    // Nothing to merge with yet: the other side is the result.
    if (others.length > 1) {
      ctx.error("octopus merge cannot be executed on top of a [new root]");
      return { stop: 1, again: true };
    }
    if (!site.move(repo.node(head).tree, repo.node(others[0]!).tree, "merge")) return { stop: 1, again: true };
    repo.refs.update("HEAD", others[0]!, head, { message: `${r.action}: fast-forward` });
    if (like !== null) r.record(like);
    return null;
  }
  if (like !== null && o.fastForward) {
    const { parents, tree } = repo.node(like);
    if (parents[0] === head && parents.length === others.length + 1 && others.every((x, i) => x === parents[i + 1])) {
      if (!site.move(repo.node(head).tree, tree, "merge")) return { stop: 1, again: true };
      repo.refs.update("HEAD", like, head, { message: `${r.action}: fast-forward` });
      return reword(r, t);
    }
  }
  const author = like === null ? formatIdent(repo.ident("author")) : authorOf(repo, like);
  const message = like !== null ? namedCommit(repo, like).message : title || `Merge branch${heads.length > 1 ? "es" : ""} '${t.arg.replace(/[ \t]+#[ \t]*$/, "")}'`;
  state.writeAuthor(author);
  writeMergeMessage(repo, message);
  if (others.length > 1 || o.strategyOptions.length || !usesTrees(o.strategy)) return withCommand(r, t, others, message);

  state.write("message", message);
  const other = others[0]!;
  const bases = mergeBases(repo, head, other);
  if (bases.includes(other)) {
    if (t.oid !== null) r.record(t.oid);
    return null;
  }
  writeText(ctx.fs, repo.gitPath("MERGE_HEAD"), other);
  writeText(ctx.fs, repo.gitPath("MERGE_MODE"), "no-ff");
  const own = REWRITTEN + heads[0]!;
  const labels = { base: "", ours: "HEAD", theirs: repo.refs.oid(own) === null ? heads[0]! : own };
  const result = attempt(repo, () => mergeCommits(repo, bases, head, other, mergeOptions(repo, labels)));
  const applied = result !== null && site.edit((ix, wt) => (wt.refresh(ix), applyTreeMerge(repo, ix, wt, repo.node(head).tree, result, "merge")));
  if (!applied) {
    ctx.error(`could not even attempt to merge '${heads[0]}'`);
    removeFile(ctx.fs, repo.gitPath("MERGE_MSG"));
    state.remove("message");
    return { stop: 1, again: true };
  }
  repo.refs.setNote("AUTO_MERGE", result.tree);
  if (mergeVerbosity(repo) > 0) printMergeMessages(repo, result);
  ctx.stdout.flush();
  if (!result.clean) {
    writeText(ctx.fs, repo.gitPath("MERGE_LABELS"), `${baseName(repo, bases)}\n${labels.ours}\n${labels.theirs}\n`);
    runRerere(repo, o.rerereAutoupdate);
    site.forget();
    return unmerged(r, t);
  }
  const made = await r.commit({
    tree: site.ix.writeTree(), parents: [head, other], message, author: r.author(author), old: head,
    cleanup: r.cleanup, action: r.reflog("merge"), hooks: false,
  });
  if (made === null) return unmerged(r, t);
  for (const f of ["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG"]) removeFile(ctx.fs, repo.gitPath(f));
  repo.refs.setNote("AUTO_MERGE", null);
  return reword(r, t);
}

function attempt(repo: Repository, merge: () => TreeMergeResult): TreeMergeResult | null {
  try {
    return merge();
  } catch (e) {
    if (!(e instanceof MergeFailure)) throw e;
    e.explain(repo);
    return null;
  }
}

/** Let `git merge` do what is beyond two heads and the usual strategy. */
async function withCommand(r: Rebase, t: TodoItem, others: readonly Oid[], message: BStr): Promise<StepResult> {
  const { o, state } = r;
  const args: BStr[] = ["merge", "-s", o.strategy ?? "octopus", ...o.strategyOptions.map((s) => `-X${s}`), t.flag === "-C" ? "--no-edit" : "--edit", "--no-ff", "--no-log", "--no-stat"];
  args.push("-F", r.repo.shownGitPath("MERGE_MSG"));
  if (o.sign !== null) args.push(o.sign === false ? "--no-gpg-sign" : `-S${o.sign}`);
  if ((await r.git([...args, ...others], r.dated(state.readAuthor() ?? {}))) !== 0) {
    state.write("message", message);
    return unmerged(r, t);
  }
  if (t.oid !== null) r.record(t.oid);
  return null;
}

/** Leave a merge to the user. Its original counts as rewritten all the same. */
function unmerged(r: Rebase, t: TodoItem): StepResult {
  if (t.oid !== null) {
    r.record(t.oid);
    return r.stopWith(t, namedCommit(r.repo, t.oid), 1, false);
  }
  r.repo.ctx.err(`Could not merge ${t.arg}\n`);
  return { stop: 1 };
}

async function reword(r: Rebase, t: TodoItem): Promise<StepResult> {
  if (t.flag !== "-C") {
    const status = await r.nested("merge", { edit: true, amend: true, verify: true }, r.authorDate(r.head()));
    if (status !== 0) return unmerged(r, t);
  }
  if (t.oid !== null) r.record(t.oid);
  return null;
}
