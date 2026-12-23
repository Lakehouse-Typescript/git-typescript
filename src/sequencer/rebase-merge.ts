import { reflogAction } from "../commit/create.js";
import { commentPrefix } from "../commit/message.js";
import { applyTreeMerge, printMergeMessages } from "../merge/apply.js";
import { runRerere } from "../merge/rerere.js";
import { mergeOptions, mergeVerbosity, strategyOption } from "../merge/options.js";
import { mergeCommits } from "../merge/ort.js";
import { conflictNote, writeMergeMessage } from "../merge/state.js";
import type { Oid } from "../objects/hash.js";
import { mergeBases } from "../revision/graph.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { writeText } from "../util/fsutil.js";
import { labelOf, namedCommit } from "./message.js";
import type { Rebase, StepResult } from "./rebase.js";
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
      return { stop: 1 };
    }
    others.push(oid);
  }
  if (!others.length) {
    ctx.error(`nothing to merge: '${t.arg}'`);
    return { stop: 1 };
  }
  const head = r.head();
  const like = t.oid;
  if (head === o.root) {
    // Nothing to merge with yet: the other side is the result.
    if (others.length > 1) {
      ctx.error("octopus merge cannot be executed on top of a [new root]");
      return { stop: 1 };
    }
    if (!site.move(repo.node(head).tree, repo.node(others[0]!).tree, "merge")) return { stop: 1, again: true };
    repo.refs.update("HEAD", others[0]!, head, { message: `${r.action}: fast-forward` });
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
  const author = like === null ? null : repo.commit(like).author;
  const names = heads.map((h) => `'${h}'`);
  const message = like !== null ? r.complete(namedCommit(repo, like).message)
    : r.complete(title !== null && title !== "" ? `${title}\n` : `Merge branch${names.length > 1 ? "es" : ""} ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]}\n`);
  if (author !== null) state.writeAuthor(author);
  writeMergeMessage(repo, message);
  if (others.length > 1 || !usesTrees(o.strategy)) return withCommand(r, t, others);

  const other = others[0]!;
  const bases = mergeBases(repo, head, other);
  if (bases.includes(other)) return null;
  writeText(ctx.fs, repo.gitPath("MERGE_HEAD"), `${other}\n`);
  writeText(ctx.fs, repo.gitPath("MERGE_MODE"), "no-ff");
  const labels = { ours: "HEAD", theirs: heads[0]!, base: "" };
  const m = mergeOptions(repo, labels);
  for (const s of o.strategyOptions) strategyOption(m, s);
  const result = mergeCommits(repo, bases, head, other, m);
  const applied = site.edit((ix, wt) => (wt.refresh(ix), applyTreeMerge(repo, ix, wt, repo.node(head).tree, result, "merge")));
  if (!applied) return { stop: 1, again: true };
  writeText(ctx.fs, repo.gitPath("AUTO_MERGE"), `${result.tree}\n`);
  if (mergeVerbosity(repo) > 0) printMergeMessages(repo, result);
  if (!result.clean) {
    writeMergeMessage(repo, message + conflictNote(site.ix, repo.config.get("commit.cleanup") === "scissors", commentPrefix(repo)));
    const c = like === null ? null : namedCommit(repo, like);
    ctx.error(`could not apply ${c ? `${c.short}... ${c.subject}` : labelOf(namedCommit(repo, other))}`);
    if (adviceOn(ctx, repo.config, "mergeConflict")) r.conflictHelp();
    runRerere(repo, o.rerereAutoupdate);
    site.forget();
    if (c) return r.stopWith(t, c, 1, false);
    return { stop: 1 };
  }
  const made = r.commit({
    tree: site.ix.writeTree(), parents: [head, other], message, author: author === null ? repo.ident("author") : r.author(author), old: head,
    cleanup: "verbatim", action: r.reflog("merge"),
  });
  if (made === null) return { stop: 1 };
  return reword(r, t);
}

/** Let `git merge` do what is beyond two heads and the usual strategy. */
async function withCommand(r: Rebase, t: TodoItem, others: readonly Oid[]): Promise<StepResult> {
  const { repo, o, state } = r;
  const args: BStr[] = ["merge", "-s", o.strategy ?? "octopus", ...o.strategyOptions.map((s) => `-X${s}`), t.flag === "-C" ? "--no-edit" : "--edit", "--cleanup=verbatim", "--no-ff", "--no-log", "--no-stat"];
  if (o.sign !== null) args.push(o.sign === false ? "--no-gpg-sign" : `-S${o.sign}`);
  args.push("-F", repo.gitPath("MERGE_MSG"), ...others);
  const status = await r.git(args, { GIT_REFLOG_ACTION: reflogAction(repo, ""), ...(state.readAuthor() ?? {}) });
  if (status === 0) {
    if (t.oid !== null) r.record(t.oid);
    return null;
  }
  if (t.oid !== null) return r.stopWith(t, namedCommit(repo, t.oid), 1, false);
  return { stop: 1 };
}

async function reword(r: Rebase, t: TodoItem): Promise<StepResult> {
  if (t.flag !== "-C") {
    const status = await r.nested("merge", { edit: true, amend: true }, r.repo.commit(r.head()).author);
    if (status !== 0) return { stop: 1 };
  }
  if (t.oid !== null) r.record(t.oid);
  return null;
}
