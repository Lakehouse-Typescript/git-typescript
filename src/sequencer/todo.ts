import type { Oid } from "../objects/hash.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { advise } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";

/** Lists of things to do, as kept in .git and edited by the user. */

const LETTERS = {
  pick: "p", revert: "", edit: "e", reword: "r", fixup: "f", squash: "s", exec: "x", break: "b",
  label: "l", reset: "t", merge: "m", "update-ref": "u", noop: "", drop: "d",
} as const;
export type TodoKind = keyof typeof LETTERS;
const KINDS = Object.keys(LETTERS) as TodoKind[];
export const letterOf = (k: TodoKind): BStr => LETTERS[k] || k;

/** Kinds that apply the change of a commit. */
export const appliesCommit = (k: TodoItem["kind"]): boolean => k === "pick" || k === "revert" || k === "edit" || k === "reword" || k === "fixup" || k === "squash";

export interface TodoItem {
  /** "comment" stands for blank lines and comments, "invalid" for lines that make no sense. */
  kind: TodoKind | "comment" | "invalid";
  oid: Oid | null;
  /** For merge and fixup: -C or -c, whose message is used, and whether it is edited. */
  flag: "" | "-C" | "-c";
  /** What follows the command and commit: subject of the commit, command, label. */
  arg: BStr;
  /** The line it came from; "" for items made here. */
  line: BStr;
}

export const item = (kind: TodoItem["kind"], oid: Oid | null, arg: BStr, flag: TodoItem["flag"] = ""): TodoItem => ({ kind, oid, flag, arg, line: "" });

export interface TodoFormat {
  /** Shorten the ids. */
  short?: boolean;
  /** Use one-letter commands. */
  letters?: boolean;
  /** Keep lines the way they were read. */
  asRead?: boolean;
}

export function formatItem(repo: Repository, t: TodoItem, f: TodoFormat = {}): BStr {
  if (t.kind === "comment" || t.kind === "invalid" || (f.asRead && t.line !== "")) return t.line;
  const parts: BStr[] = [f.letters ? letterOf(t.kind) : t.kind];
  if (t.oid !== null) {
    if (t.flag) parts.push(t.flag);
    parts.push(f.short ? revisions(repo).abbrev(t.oid) : t.oid);
  }
  if (t.arg !== "") parts.push(t.arg);
  return parts.join(" ");
}
export const formatTodo = (repo: Repository, list: readonly TodoItem[], f?: TodoFormat): BStr => list.map((t) => formatItem(repo, t, f) + "\n").join("");

const BLANK = /^[ \t]*/;
const word = (s: BStr): [BStr, BStr] => {
  const n = s.search(/[ \t\r]/);
  return n < 0 ? [s, ""] : [s.slice(0, n), s.slice(n).replace(BLANK, "")];
};

class LineError extends Error {}

class TodoParser {
  constructor(
    private readonly repo: Repository,
    private readonly comment: BStr,
    /** Merges cannot be picked, because the list is about a rebase. */
    private readonly rebase: boolean,
  ) {}

  line(line: BStr): TodoItem {
    const text = line.replace(BLANK, "");
    if (text === "" || text.startsWith(this.comment)) return { ...item("comment", null, ""), line };
    const [name, rest] = word(text);
    const kind = KINDS.find((k) => k === name || (LETTERS[k] !== "" && LETTERS[k] === name));
    if (!kind) throw new LineError(`invalid command '${name}'`);
    return { ...this.item(kind, rest), line };
  }

  private item(kind: TodoKind, rest: BStr): TodoItem {
    if (kind === "noop" || kind === "break") {
      if (rest !== "") throw new LineError(`${kind} does not accept arguments: '${rest}\n'`);
      return item(kind, null, "");
    }
    if (rest === "") throw new LineError(`missing arguments for ${kind}`);
    switch (kind) {
      case "exec": case "reset":
        return item(kind, null, rest);
      case "label": case "update-ref":
        this.checkName(kind, rest);
        return item(kind, null, rest);
    }
    let flag: TodoItem["flag"] = "";
    if (kind === "fixup" || kind === "merge") {
      const [, given, after] = /^(-[Cc])[ \t]*([^]*)$/.exec(rest) ?? [];
      if (given === "-C" || given === "-c") [flag, rest] = [given, after!];
      else if (kind === "merge") return item(kind, null, rest);
    }
    const [name, arg] = word(rest);
    const oid = this.commit(name);
    if (this.rebase && kind !== "merge" && kind !== "drop" && kind !== "revert" && this.repo.node(oid).parents.length > 1) this.refuseMerge(kind);
    return item(kind, oid, arg, flag);
  }

  private commit(name: BStr): Oid {
    const { repo } = this;
    const found = name === "" ? null : revisions(repo).find(name);
    if (!found || (found as { kind?: string }).kind === "range") throw new LineError(`could not parse '${name}'`);
    const oid = repo.peelTo(found.oid, "commit");
    if (oid === null) throw new LineError(`object ${found.oid} is a ${repo.odb.info(found.oid).type}, not a commit`);
    return oid;
  }

  private checkName(kind: "label" | "update-ref", name: BStr): void {
    if (kind === "label") {
      if (name === "#" || !isValidRefName(name, { onelevel: true })) throw new LineError(`'${name}' is not a valid label`);
      return;
    }
    if (!isValidRefName(name, { onelevel: true })) throw new LineError(`'${name}' is not a valid refname`);
    if (!isValidRefName(name)) throw new LineError(`update-ref requires a fully qualified refname e.g. refs/heads/${name}`);
  }

  private refuseMerge(kind: TodoKind): never {
    const { ctx, config } = this.repo;
    const how = MERGE_ADVICE[kind];
    if (how === undefined) throw new LineError("cannot squash merge commit into another commit");
    ctx.error(`'${kind}' does not accept merge commits`);
    advise(ctx, config, "rebaseTodoError", `'${kind}' does not take a merge commit. If you wanted to\nreplay the merge${how}`);
    throw new LineError("");
  }
}

const MERGE_ADVICE: Partial<Record<TodoKind, string>> = {
  pick: ", use 'merge -C' on the commit.",
  edit: ", use 'merge -C' on the commit, and then\n'break' to give the control back to you so that you can\ndo 'git commit --amend && git rebase --continue'.",
  reword: " and reword the commit message, use\n'merge -c' on the commit",
};

export interface ParsedTodo {
  items: TodoItem[];
  /** False when some lines were invalid, which has been printed. */
  ok: boolean;
}

export function parseTodo(repo: Repository, text: BStr, o: { comment: BStr; rebase?: boolean; done?: boolean }): ParsedTodo {
  const { ctx } = repo;
  const parser = new TodoParser(repo, o.comment, o.rebase ?? false);
  const items: TodoItem[] = [];
  let ok = true;
  // Whether there is a commit that others can be squashed into.
  let fixable = o.done ?? false;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    let t: TodoItem;
    try {
      t = parser.line(line);
    } catch (e) {
      if (!(e instanceof LineError)) throw e;
      if (e.message !== "") ctx.error(e.message);
      ctx.error(`invalid line ${i + 1}: ${line}`);
      ok = false;
      t = { ...item("invalid", null, ""), line };
    }
    items.push(t);
    if (fixable || t.kind === "comment" || t.kind === "invalid") return;
    if (t.kind === "squash" || t.kind === "fixup") {
      ctx.error(`cannot '${t.kind}' without a previous commit`);
      ok = false;
    } else if (t.kind !== "noop" && t.kind !== "drop") fixable = true;
  });
  return { items, ok };
}

/** Whether the next line that does something melds into the commit before it. */
export function meldsNext(list: readonly TodoItem[]): boolean {
  const next = list.find((t) => t.kind !== "comment" && t.kind !== "noop" && t.kind !== "drop");
  return next !== undefined && (next.kind === "fixup" || next.kind === "squash");
}
