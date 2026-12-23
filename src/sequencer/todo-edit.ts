import { runEditor, EditorError } from "../commit/editor.js";
import { commentLines, commentPrefix, stripSpace } from "../commit/message.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { strerror } from "../util/errors.js";
import type { RebaseState } from "./rebase-state.js";
import { formatTodo, parseTodo, type TodoItem } from "./todo.js";

/** Letting the user change what a rebase is going to do. */

export const TODO = "git-rebase-todo";
const BACKUP = "git-rebase-todo.backup";
/** Exists while commits are missing from the list and that is not accepted. */
const DROPPED = "dropped";

const COMMANDS = `
Commands:
p, pick <commit> = use commit
r, reword <commit> = use commit, but edit the commit message
e, edit <commit> = use commit, but stop for amending
s, squash <commit> = use commit, but meld into previous commit
f, fixup [-C | -c] <commit> = like "squash" but keep only the previous
                   commit's log message, unless -C is used, in which case
                   keep only this commit's message; -c is same as -C but
                   opens the editor
x, exec <command> = run command (the rest of the line) using shell
b, break = stop here (continue rebase later with 'git rebase --continue')
d, drop <commit> = remove commit
l, label <label> = label current HEAD with a name
t, reset <label> = reset HEAD to a label
m, merge [-C <commit> | -c <commit>] <label> [# <oneline>]
        create a merge commit using the original merge commit's
        message (or the oneline, if no original merge commit was
        specified); use -c <commit> to reword the commit message
u, update-ref <ref> = track a placeholder for the <ref> to be updated
                      to this position in the new commits. The <ref> is
                      updated at the end of the rebase

These lines can be re-ordered; they are executed from top to bottom.
`;
const MAY_LOSE = "\nIf you remove a line here THAT COMMIT WILL BE LOST.\n";
const MUST_DROP = "\nDo not remove any line. Use 'drop' explicitly to remove a commit.\n";
const AT_START = "\nHowever, if you remove everything, the rebase will be aborted.\n\n";
const LATER = `
You are editing the todo file of an ongoing interactive rebase.
To continue rebase after editing, run:
    git rebase --continue

`;

const FIX = "You can fix this with 'git rebase --edit-todo' and then run 'git rebase --continue'.\nOr you can abort the rebase with 'git rebase --abort'.\n";
export const explainFix = (repo: Repository): void => repo.ctx.err(FIX);

type Level = "ignore" | "warn" | "error";
function missingLevel(repo: Repository): Level {
  const entry = repo.config.entry("rebase.missingcommitscheck");
  if (entry === null) return "ignore";
  const v = entry.value;
  if (v === null) {
    repo.ctx.warning("missing value for option rebase.missingCommitsCheck. Ignoring.");
    return "ignore";
  }
  const level = v.toLowerCase();
  if (level === "ignore" || level === "warn" || level === "error") return level;
  repo.ctx.warning(`unrecognized setting ${v} for option rebase.missingCommitsCheck. Ignoring.`);
  return "ignore";
}

export class TodoEditor {
  constructor(
    private readonly repo: Repository,
    private readonly state: RebaseState,
  ) {}

  /** Print what is wrong with a text and return its lines, or null when it cannot be used. */
  parse(text: BStr): TodoItem[] | null {
    const { items, ok } = parseTodo(this.repo, text, { comment: commentPrefix(this.repo), rebase: true, done: this.state.has("done") });
    return ok ? items : null;
  }

  private get letters(): boolean {
    return this.repo.config.bool("rebase.abbreviatecommands", false);
  }
  private startHelp(title: BStr): BStr {
    const { repo } = this;
    return `\n${commentLines(`${title}\n${COMMANDS}${missingLevel(repo) === "error" ? MUST_DROP : MAY_LOSE}${AT_START}`, commentPrefix(repo))}`;
  }

  /** Keep a copy of the list for later comparison. */
  backUp(list: readonly TodoItem[], title: BStr): void {
    this.state.write(BACKUP, formatTodo(this.repo, list, { letters: this.letters }) + this.startHelp(title));
  }

  private async open(list: readonly TodoItem[], help: BStr): Promise<BStr> {
    const { repo, state } = this;
    const prefix = commentPrefix(repo);
    state.write(TODO, formatTodo(repo, list, { short: true, letters: this.letters }) + help);
    await runEditor(repo, state.path(TODO), { which: "sequence" });
    return stripSpace(state.read(TODO) ?? "", prefix);
  }

  /** Show the list for the first time. Null when nothing is left or the editor failed. */
  async start(list: readonly TodoItem[], title: BStr): Promise<{ list: TodoItem[]; ok: boolean } | null> {
    const { repo } = this;
    let text: BStr;
    try {
      text = await this.open(list, this.startHelp(title));
    } catch (e) {
      if (!(e instanceof EditorError)) throw e;
      repo.ctx.error(e.message);
      return null;
    }
    if (text === "") return { list: [], ok: true };
    const items = this.parse(text);
    if (items === null) explainFix(repo);
    return { list: items ?? [], ok: items !== null && this.complete(items) };
  }

  /** Change the list of a rebase that has begun. Returns the exit status. */
  async again(): Promise<number> {
    const { repo, state } = this;
    const { ctx } = repo;
    let before: BStr;
    try {
      before = bin(ctx.fs.readFile(state.path(TODO)));
    } catch (e) {
      ctx.error(`could not read '${repo.shownGitPath(`rebase-merge/${TODO}`)}'.: ${strerror(e)}`);
      return 1;
    }
    const { items, ok } = parseTodo(repo, stripSpace(before, commentPrefix(repo)), { comment: commentPrefix(repo), rebase: true, done: state.has("done") });
    const help = commentLines(`${COMMANDS}${missingLevel(repo) === "error" ? MUST_DROP : MAY_LOSE}${LATER}`, commentPrefix(repo));
    if (ok && !state.has(DROPPED)) state.write(BACKUP, formatTodo(repo, items, { letters: this.letters }) + help);
    let text: BStr;
    try {
      text = await this.open(items, help);
    } catch (e) {
      if (!(e instanceof EditorError)) throw e;
      ctx.error(e.message);
      return 1;
    }
    const list = this.parse(text);
    if (list === null) {
      explainFix(repo);
      return 1;
    }
    if (!this.complete(list)) return 1;
    state.write(TODO, formatTodo(repo, list, { letters: this.letters }));
    trackRefs(repo, state, list);
    return 0;
  }

  /** Whether no commit got lost, or losing some is fine. */
  complete(list: readonly TodoItem[]): boolean {
    const { repo, state } = this;
    const { ctx } = repo;
    const level = missingLevel(repo);
    if (level === "ignore") return true;
    const kept = new Set<Oid>();
    for (const t of list) if (t.oid !== null) kept.add(t.oid);
    const { items } = parseTodo(repo, stripSpace(state.read(BACKUP) ?? "", commentPrefix(repo)), { comment: commentPrefix(repo), rebase: true, done: true });
    const lost = items.filter((t) => t.oid !== null && !kept.has(t.oid)).reverse();
    if (!lost.length) {
      state.remove(DROPPED);
      return true;
    }
    ctx.err(`Warning: some commits may have been dropped accidentally.\nDropped commits (newer to older):\n${lost.map((t) => ` - ${revisions(repo).abbrev(t.oid!)} ${t.arg}\n`).join("")}`);
    ctx.err(`To avoid this message, use "drop" to explicitly remove a commit.\n\nUse 'git config rebase.missingCommitsCheck' to change the level of warnings.\nThe possible behaviours are: ignore, warn, error.\n\n`);
    explainFix(repo);
    if (level === "warn") return true;
    state.write(DROPPED, "");
    return false;
  }

  /** Whether an earlier complaint about missing commits still stands. */
  recheck(list: readonly TodoItem[]): boolean {
    return !this.state.has(DROPPED) || this.complete(list);
  }
}

/** Keep the file about other branches in line with the list. */
export function trackRefs(repo: Repository, state: RebaseState, list: readonly TodoItem[]): void {
  const { nullOid } = repo.algo;
  const known = new Map(readRefs(state).map((r) => [r.name, r]));
  const wanted = new Set(list.filter((t) => t.kind === "update-ref").map((t) => t.arg));
  for (const [name, r] of known) if (r.now === nullOid && !wanted.has(name)) known.delete(name);
  for (const name of wanted) if (!known.has(name)) known.set(name, { name, old: repo.refs.oid(name) ?? nullOid, now: nullOid });
  writeRefs(state, [...known.values()].sort((a, b) => (a.name < b.name ? -1 : 1)));
}

/** A branch that is moved when the rebase is done. */
export interface TrackedRef {
  name: BStr;
  old: Oid;
  /** Where it goes; all zeros as long as that is not known. */
  now: Oid;
}

export function readRefs(state: RebaseState): TrackedRef[] {
  const lines = (state.read("update-refs") ?? "").split("\n");
  const out: TrackedRef[] = [];
  for (let i = 0; i + 2 < lines.length; i += 3) out.push({ name: lines[i]!, old: lines[i + 1]!, now: lines[i + 2]! });
  return out;
}
export function writeRefs(state: RebaseState, refs: readonly TrackedRef[]): void {
  if (refs.length === 0) state.remove("update-refs");
  else state.write("update-refs", refs.map((r) => `${r.name}\n${r.old}\n${r.now}\n`).join(""));
}
