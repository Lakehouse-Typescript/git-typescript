import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { readText } from "../util/fsutil.js";
import type { RepoState, StatusResult } from "./status.js";

/** A line of status output: the text, and whether it is a hint. */
export interface StateLine {
  text: BStr;
  hint: boolean;
}

/** Shown instead of "HEAD detached" while a rebase is under way. */
export function rebaseHeading(s: RepoState): BStr | null {
  if (s.rebasing) return `rebase in progress; onto ${s.onto ?? "(null)"}`;
  if (s.interactiveRebase) return `interactive rebase in progress; onto ${s.onto ?? "(null)"}`;
  return null;
}

export interface StateBlock {
  lines: StateLine[];
  /** The blank line below it is no comment, even where the rest is. */
  bare?: boolean;
}

/** What there is to know to describe the state. */
export interface StateView {
  state: RepoState;
  result: Pick<StatusResult, "unmerged" | "unstaged" | "sparse">;
  amend: boolean;
}

/** What is going on, with advice on how to proceed. Blocks are separated by a blank line. */
export function stateBlocks(repo: Repository, look: StateView): StateBlock[] {
  const s = look.state;
  const conflicts = look.result.unmerged.size > 0;
  const blocks: StateBlock[] = [];
  const block = (...items: (BStr | [BStr])[]): void => {
    blocks.push({ lines: items.map((i) => (typeof i === "string" ? { text: i, hint: false } : { text: `  (${i[0]})`, hint: true })) });
  };
  const rebase = (): void => {
    if (s.rebasing || s.interactiveRebase) blocks.push({ lines: [...(s.interactiveRebase ? todoLines(repo) : []), ...rebaseLines(repo, look)] });
  };
  if (s.merging) {
    if (s.interactiveRebase) {
      const todo = todoLines(repo);
      if (todo.length) blocks.push({ lines: todo, bare: true });
    }
    if (conflicts) block("You have unmerged paths.", ['fix conflicts and run "git merge --continue"'], ['use "git merge --abort" to abort the merge']);
    else block("All conflicts fixed but you are still merging.", ['use "git merge --continue" to conclude the merge']);
  } else if (s.applying) {
    const lines: (BStr | [BStr])[] = ["You are in the middle of an am session."];
    if (s.emptyPatch) lines.push("The current patch is empty.");
    else lines.push(['fix conflicts and then run "git am --continue"']);
    lines.push(['use "git am --skip" to skip this patch']);
    if (s.emptyPatch) lines.push(['use "git am --allow-empty" to record this patch as an empty commit']);
    lines.push(['use "git am --abort" to restore the original branch']);
    block(...lines);
  } else if (s.rebasing || s.interactiveRebase) rebase();
  else if (s.cherryPick !== null) block(...pickLines(repo, "cherry-pick", s.cherryPick, conflicts));
  else if (s.revert !== null) block(...pickLines(repo, "revert", s.revert, conflicts));
  if (s.bisecting) {
    block(s.bisectFrom !== null ? `You are currently bisecting, started from branch '${s.bisectFrom}'.` : "You are currently bisecting.", ['use "git bisect reset" to get back to the original branch']);
  }
  const { sparse } = look.result;
  if (sparse !== null) block(sparse === "index" ? "You are in a sparse checkout." : `You are in a sparse checkout with ${sparse}% of tracked files present.`);
  return blocks;
}

function pickLines(repo: Repository, verb: "cherry-pick" | "revert", oid: BStr, conflicts: boolean): (BStr | [BStr])[] {
  const doing = verb === "revert" ? "reverting" : "cherry-picking";
  const lines: (BStr | [BStr])[] = [];
  if (oid === "") lines.push(`${verb === "revert" ? "Revert" : "Cherry-pick"} currently in progress.`);
  else lines.push(`You are currently ${doing} commit ${revisions(repo).abbrev(oid)}.`);
  if (conflicts) lines.push([`fix conflicts and run "git ${verb} --continue"`]);
  else if (oid === "") lines.push([`run "git ${verb} --continue" to continue`]);
  else lines.push([`all conflicts fixed: run "git ${verb} --continue"`]);
  lines.push([`use "git ${verb} --skip" to skip this patch`], [`use "git ${verb} --abort" to cancel the ${verb} operation`]);
  return lines;
}

function rebaseLines(repo: Repository, look: StateView): StateLine[] {
  const s = look.state;
  const line = (text: BStr): StateLine => ({ text, hint: false });
  const hint = (text: BStr): StateLine => ({ text: `  (${text})`, hint: true });
  const where = s.branch !== null ? ` branch '${s.branch}' on '${s.onto ?? "(null)"}'.` : null;
  const has = (p: BStr): boolean => repo.ctx.fs.stat(repo.gitPath(p)) !== null;
  if (look.result.unmerged.size > 0) {
    return [
      line(where ? `You are currently rebasing${where}` : "You are currently rebasing."),
      hint('fix conflicts and then run "git rebase --continue"'),
      hint('use "git rebase --skip" to skip this patch'),
      hint('use "git rebase --abort" to check out the original branch'),
    ];
  }
  if (s.rebasing || has("MERGE_MSG")) {
    return [line(where ? `You are currently rebasing${where}` : "You are currently rebasing."), hint('all conflicts fixed: run "git rebase --continue"')];
  }
  if (isSplitting(repo, look)) {
    return [
      line(where ? `You are currently splitting a commit while rebasing${where}` : "You are currently splitting a commit during a rebase."),
      hint('Once your working directory is clean, run "git rebase --continue"'),
    ];
  }
  const editing = line(where ? `You are currently editing a commit while rebasing${where}` : "You are currently editing a commit during a rebase.");
  if (look.amend) return [editing];
  return [
    editing,
    hint('use "git commit --amend" to amend the current commit'),
    hint('use "git rebase --continue" once you are satisfied with your changes'),
  ];
}

/** Stopped to edit a commit, which was then taken back in part. */
function isSplitting(repo: Repository, look: StateView): boolean {
  if (look.result.unstaged.length === 0) return false;
  const read = (p: BStr): BStr | null => readText(repo.ctx.fs, repo.gitPath(p))?.split("\n")[0] ?? null;
  const head = repo.head();
  const before = repo.refs.oid("ORIG_HEAD");
  const amend = read("rebase-merge/amend");
  const orig = read("rebase-merge/orig-head");
  if (head === null || before === null || amend === null || orig === null) return false;
  return head === amend ? orig !== before && orig !== amend : orig !== before || orig === amend;
}

// ---- the to-do list of a rebase

const PICKING = new Set(["pick", "p", "reword", "r", "edit", "e", "squash", "s", "fixup", "f", "drop", "d", "revert", "reset", "t"]);

function todoLines(repo: Repository): StateLine[] {
  const comment = repo.config.get("core.commentstring") ?? repo.config.get("core.commentchar") ?? "#";
  const load = (p: BStr): BStr[] | null => {
    const t = readText(repo.ctx.fs, repo.gitPath("rebase-merge/" + p));
    if (t === null) return null;
    const lines: BStr[] = [];
    for (const l of t.split("\n")) {
      const cut = l.replace(/^[ \t\r]+|[ \t\r]+$/g, "");
      if (cut !== "" && !cut.startsWith(comment)) lines.push(shorten(repo, cut));
    }
    return lines;
  };
  const line = (text: BStr): StateLine => ({ text, hint: false });
  const done = load("done") ?? [];
  const todo = load("git-rebase-todo");
  const out: StateLine[] = [];
  const show = 2;
  if (done.length === 0) out.push(line("No commands done."));
  else {
    out.push(line(done.length === 1 ? "Last command done (1 command done):" : `Last commands done (${done.length} commands done):`));
    for (const l of done.slice(-show)) out.push(line("   " + l));
    if (done.length > show) out.push({ text: `  (see more in file ${repo.shownGitPath("rebase-merge/done")})`, hint: true });
  }
  if (todo === null || todo.length === 0) out.push(line("No commands remaining."));
  else {
    out.push(line(todo.length === 1 ? "Next command to do (1 remaining command):" : `Next commands to do (${todo.length} remaining commands):`));
    for (const l of todo.slice(0, show)) out.push(line("   " + l));
    out.push({ text: '  (use "git rebase --edit-todo" to view and edit)', hint: true });
  }
  return out;
}

/** Abbreviate the commits named in a to-do line. */
function shorten(repo: Repository, text: BStr): BStr {
  const parts = text.split(/([ \t]+)/);
  const verb = parts[0]!;
  const merge = verb === "merge" || verb === "m";
  if (!merge && !PICKING.has(verb)) return text;
  for (let i = 2; i < parts.length; i += 2) {
    const w = parts[i]!;
    if (w === "#") break;
    if (i === 2 && (w === "-C" || w === "-c")) continue;
    parts[i] = short(repo, w);
    if (!merge) break;
  }
  return parts.join("");
}

function short(repo: Repository, w: BStr): BStr {
  if (!/^[0-9a-f]{4,}$/.test(w)) return w;
  const oid = w.length === repo.algo.hexsz ? w : repo.odb.expand(w);
  const full = typeof oid === "string" ? oid : oid.length === 1 ? oid[0]! : null;
  if (full === null) return w;
  const cut = revisions(repo).abbrev(full);
  return cut.length < w.length ? cut : w;
}
