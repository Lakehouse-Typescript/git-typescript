import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { badVariable } from "../commit/message.js";
import { defaultNotesRef, expandNotesRef, isNotesRef } from "../notes.js";
import { COMBINE } from "../notes/combine.js";
import { commitNotes } from "../notes/commit.js";
import { editNote, joinParts, resolveObject, type NotePart, type NoteText } from "../notes/compose.js";
import { abortNotesMerge, finishNotesMerge, isStrategy, mergeNotes, type MergeStrategy, WORKTREE } from "../notes/merge.js";
import { copyNote, NotesRewriter } from "../notes/rewrite.js";
import { NotesTree } from "../notes/tree.js";
import type { Oid } from "../objects/hash.js";
import { revisions } from "../revision/parse.js";
import { bin, trimBytes, trimEndBytes, trimStartBytes, unbin, type BStr } from "../util/bytes.js";
import { missingValue } from "../config/config.js";
import { fatal } from "../util/errors.js";

const REF = "[--ref <notes-ref>]";
const TEXT = "[--allow-empty] [--[no-]separator|--separator=<paragraph-break>] [--[no-]stripspace] [-m <msg> | -F <file> | (-c | -C) <object>] [<object>] [-e]";
const USAGE = [
  `git notes ${REF} [list [<object>]]`,
  `git notes ${REF} add [-f] ${TEXT}`,
  `git notes ${REF} copy [-f] <from-object> <to-object>`,
  `git notes ${REF} append ${TEXT}`,
  `git notes ${REF} edit [--allow-empty] [<object>]`,
  `git notes ${REF} show [<object>]`,
  `git notes ${REF} merge [-v | -q] [-s <strategy>] <notes-ref>`,
  "git notes merge --commit [-v | -q]",
  "git notes merge --abort [-v | -q]",
  `git notes ${REF} remove [<object>...]`,
  `git notes ${REF} prune [-n] [-v]`,
  `git notes ${REF} get-ref`,
];

export async function notes(c: Invocation): Promise<number> {
  let ref: BStr | null = null;
  let run: Sub | null = null;
  const p = new Options(c.ctx, USAGE);
  p.str("ref", "notes-ref", "use notes from <notes-ref>", (v) => (ref = v));
  const subs = { list, add, copy, append, edit, show, merge, remove, prune, "get-ref": getRef };
  for (const [name, f] of Object.entries(subs)) p.sub(name, () => (run = f));
  const rest = p.parse(c.args, { subOptional: true });
  if (!run && rest.length) throw p.usageError(`unknown subcommand: \`${rest[0]!}'`);
  return (run ?? list)(c, rest, ref === null ? null : expandNotesRef(ref));
}

type Sub = (c: Invocation, args: BStr[], ref: BStr | null) => number | Promise<number>;

const refOf = (c: Invocation, given: BStr | null): BStr => given ?? defaultNotesRef(c.repo);

function openNotes(c: Invocation, given: BStr | null, what: string): NotesTree {
  const ref = refOf(c, given);
  if (!isNotesRef(ref)) throw fatal(`refusing to ${what} notes in ${ref} (outside of refs/notes/)`);
  const t = new NotesTree(c.repo, ref);
  if (t.tip !== null && what !== "list" && what !== "show" && !c.repo.refs.exists(ref)) throw fatal(`Cannot use notes ref ${ref}`);
  return t;
}

/** Refuse more arguments than a subcommand takes. */
function atMost(p: Options, args: readonly BStr[], n: number): void {
  if (args.length > n) throw p.usageError("too many arguments");
}

const noNote = (c: Invocation, oid: Oid): number => {
  c.ctx.error(`no note found for object ${oid}.`);
  return 1;
};

const list: Sub = (c, args, ref) => {
  const p = new Options(c.ctx, ["git notes [list [<object>]]"]);
  const [name, ...more] = p.parse(args);
  atMost(p, more, 0);
  const t = openNotes(c, ref, "list");
  if (name === undefined) {
    for (const e of t.entries()) c.ctx.out(`${e.note} ${e.oid}\n`);
    return 0;
  }
  const oid = resolveObject(c.repo, name);
  const note = t.find(oid);
  if (note === null) return noNote(c, oid);
  c.ctx.out(note + "\n");
  return 0;
};

const show: Sub = (c, args, ref) => {
  const p = new Options(c.ctx, ["git notes show [<object>]"]);
  const [name = "HEAD", ...more] = p.parse(args);
  atMost(p, more, 0);
  const oid = resolveObject(c.repo, name);
  const note = openNotes(c, ref, "show").find(oid);
  if (note === null) return noNote(c, oid);
  c.ctx.stdout.write(c.repo.odb.read(note).data);
  return 0;
};

const getRef: Sub = (c, args, ref) => {
  const p = new Options(c.ctx, ["git notes get-ref"]);
  atMost(p, p.parse(args), 0);
  c.ctx.out(refOf(c, ref) + "\n");
  return 0;
};

interface TextOptions extends NoteText {
  allowEmpty: boolean;
  force: boolean;
}

/** Options that say what goes into a note; "force" only where it is of use. */
function textOptions(p: Options, withForce: boolean): TextOptions {
  const o: TextOptions = { parts: [], separator: "\n", strip: null, edit: false, allowEmpty: false, force: false };
  const part = (from: NotePart["from"], more: Partial<NotePart> = {}) => (v: BStr | null) => void o.parts.push({ from, value: v ?? "", ...more });
  const reedit = (v: BStr | null): void => {
    part("blob")(v);
    o.edit = true;
  };
  p.str("m,message", "message", "note contents as a string", part("text"), { noNeg: true });
  p.str("F,file", "file", "note contents in a file", part("file"), { noNeg: true });
  p.str("c,reedit-message", "object", "reuse and edit specified note object", reedit, { noNeg: true });
  if (withForce) p.bool("e,edit", "edit note message in editor", (v) => (o.edit = v));
  p.str("C,reuse-message", "object", "reuse specified note object", part("blob", { verbatim: true }), { noNeg: true });
  if (!withForce) p.bool("e,edit", "edit note message in editor", (v) => (o.edit = v));
  p.bool("allow-empty", "allow storing empty note", (v) => (o.allowEmpty = v));
  if (withForce) p.bool("f,force", "replace existing notes", (v) => (o.force = v));
  p.opt("separator", "paragraph-break", "insert <paragraph-break> between paragraphs", (v, off) => {
    o.separator = off ? null : (v ?? "").endsWith("\n") ? v : `${v ?? ""}\n`;
  });
  p.bool("stripspace", "remove unnecessary whitespace", (v) => (o.strip = v));
  return o;
}

/** Give an object the note, or take it away when the text is empty. */
function store(c: Invocation, t: NotesTree, oid: Oid, text: BStr, o: TextOptions, by: string): void {
  if (text !== "" || o.allowEmpty) {
    t.set(oid, c.repo.odb.write("blob", unbin(text)));
    commitNotes(t, `Notes added by 'git notes ${by}'`);
    return;
  }
  c.ctx.err(`Removing note for object ${oid}\n`);
  t.remove(oid);
  commitNotes(t, `Notes removed by 'git notes ${by}'`);
}

const noteText = (c: Invocation, note: Oid | null): BStr => {
  if (note === null) return "";
  const o = c.repo.odb.tryRead(note);
  if (o?.type !== "blob") throw fatal(`unable to read note ${note}`);
  return bin(o.data);
};

const add: Sub = async (c, args, ref) => {
  const p = new Options(c.ctx, ["git notes add [<options>] [<object>]"]);
  const o = textOptions(p, true);
  const [name = "HEAD", ...more] = p.parse(args);
  atMost(p, more, 0);
  const given = joinParts(c.repo, o);
  const oid = resolveObject(c.repo, name);
  const t = openNotes(c, ref, "add");
  const old = t.find(oid);
  if (old !== null) {
    if (!o.force) {
      // Without a text of its own this is as good as "edit".
      if (!o.parts.length) return change(c, t, oid, given, o, "edit");
      c.ctx.error(`Cannot add notes. Found existing notes for object ${oid}. Use '-f' to overwrite existing notes`);
      return 1;
    }
    c.ctx.err(`Overwriting existing notes for object ${oid}\n`);
  }
  return change(c, t, oid, given, o, "add");
};

/** Work out the text, asking the user where needed, and store it. */
async function change(c: Invocation, t: NotesTree, oid: Oid, given: BStr, o: TextOptions, by: string): Promise<number> {
  let text = given;
  if (o.edit || !o.parts.length) text = await editNote(c.repo, oid, o.parts.length ? given : noteText(c, t.find(oid)), o);
  store(c, t, oid, text, o, by);
  return 0;
}

const edit: Sub = async (c, args, ref) => {
  const p = new Options(c.ctx, ["git notes edit [<object>]"]);
  const o = textOptions(p, false);
  const [name = "HEAD", ...more] = p.parse(args);
  atMost(p, more, 0);
  if (o.parts.length) c.ctx.err("The -m/-F/-c/-C options have been deprecated for the 'edit' subcommand.\nPlease use 'git notes add -f -m/-F/-c/-C' instead.\n");
  const given = joinParts(c.repo, o);
  const oid = resolveObject(c.repo, name);
  return change(c, openNotes(c, ref, "edit"), oid, given, o, "edit");
};

const append: Sub = async (c, args, ref) => {
  const p = new Options(c.ctx, ["git notes append [<options>] [<object>]"]);
  const o = textOptions(p, false);
  const [name = "HEAD", ...more] = p.parse(args);
  atMost(p, more, 0);
  let text = joinParts(c.repo, o);
  const oid = resolveObject(c.repo, name);
  const t = openNotes(c, ref, "append");
  if (o.edit || !o.parts.length) text = await editNote(c.repo, oid, text, o);
  const old = noteText(c, t.find(oid));
  store(c, t, oid, old + (old !== "" && text !== "" ? (o.separator ?? "") : "") + text, o, "append");
  return 0;
};

const copy: Sub = (c, args, ref) => {
  const { ctx } = c;
  let force = false;
  let stdin = false;
  let command = null as BStr | null;
  const p = new Options(ctx, ["git notes copy [<options>] <from-object> <to-object>", "git notes copy --stdin [<from-object> <to-object>]..."]);
  p.bool("f,force", "replace existing notes", (v) => (force = v));
  p.bool("stdin", "read objects from stdin", (v) => (stdin = v));
  p.str("for-rewrite", "command", "load rewriting config for <command> (implies --stdin)", (v) => (command = v));
  const [from, to = "HEAD", ...more] = p.parse(args);
  if (stdin || command !== null) {
    if (from !== undefined) throw p.usageError("too many arguments");
    return copyListed(c, ref, force, command);
  }
  if (from === undefined) throw p.usageError("too few arguments");
  atMost(p, more, 0);
  const source = resolveObject(c.repo, from);
  const target = resolveObject(c.repo, to);
  const t = openNotes(c, ref, "copy");
  if (t.find(target) !== null) {
    if (!force) {
      ctx.error(`Cannot copy notes. Found existing notes for object ${target}. Use '-f' to overwrite existing notes`);
      return 1;
    }
    ctx.err(`Overwriting existing notes for object ${target}\n`);
  }
  const note = t.find(source);
  if (note === null) {
    ctx.error(`missing notes on source object ${source}. Cannot copy.`);
    return 1;
  }
  t.set(target, note);
  commitNotes(t, "Notes added by 'git notes copy'");
  return 0;
};

/** Copy between the pairs of objects on standard input. */
function copyListed(c: Invocation, ref: BStr | null, force: boolean, command: BStr | null): number {
  const { ctx, repo } = c;
  let status = 0;
  let t: NotesTree | null = null;
  let rewriter: NotesRewriter | null = null;
  if (command === null) t = openNotes(c, ref, "copy");
  else {
    rewriter = NotesRewriter.open(repo, command);
    if (!rewriter) return 0;
  }
  for (const line of ctx.stdin.records(false)) {
    const words = /^ *([^ ]+) +([^ ]*)/.exec(trimStartBytes(line));
    if (!words) throw fatal(`malformed input line: '${line}'.`);
    const [from, to] = [trimBytes(words[1]!), trimBytes(words[2]!)];
    const source = resolveObject(repo, from);
    const target = resolveObject(repo, to);
    if (rewriter) rewriter.copy(source, target);
    else if (!copyNote(t!, source, target, force)) {
      ctx.error(`failed to copy notes from '${from}' to '${to}'`);
      status = 1;
    }
  }
  const message = "Notes added by 'git notes copy'";
  if (t) commitNotes(t, message);
  rewriter?.finish(message);
  return status;
}

const remove: Sub = (c, args, ref) => {
  const { ctx } = c;
  let lenient = false;
  let stdin = false;
  const p = new Options(ctx, ["git notes remove [<object>]"]);
  p.bool("ignore-missing", "attempt to remove non-existent note is not an error", (v) => (lenient = v));
  p.bool("stdin", "read object names from the standard input", (v) => (stdin = v));
  const names = p.parse(args);
  const t = openNotes(c, ref, "remove");
  let failed = false;
  const drop = (name: BStr): void => {
    const at = revisions(c.repo).find(name, { quiet: true });
    if (!at) {
      ctx.error(`Failed to resolve '${name}' as a valid ref.`);
      failed = true;
    } else if (t.remove(at.oid)) ctx.err(`Removing note for object ${name}\n`);
    else {
      ctx.err(`Object ${name} has no note\n`);
      if (!lenient) failed = true;
    }
  };
  if (!names.length && !stdin) names.push("HEAD");
  names.forEach(drop);
  if (stdin) for (const line of ctx.stdin.records(false)) drop(trimEndBytes(line));
  if (failed) return 1;
  commitNotes(t, "Notes removed by 'git notes remove'");
  return 0;
};

const prune: Sub = (c, args, ref) => {
  let dry = false;
  let verbose = false;
  const p = new Options(c.ctx, ["git notes prune [<options>]"]);
  p.bool("n,dry-run", "do not remove, show only", (v) => (dry = v));
  p.bool("v,verbose", "report pruned notes", (v) => (verbose = v));
  atMost(p, p.parse(args), 0);
  const t = openNotes(c, ref, "prune");
  const gone = [...t.entries()].filter((e) => !c.repo.odb.has(e.oid));
  for (const { oid } of gone.reverse()) {
    if (dry || verbose) c.ctx.out(oid + "\n");
    if (!dry) t.remove(oid);
  }
  commitNotes(t, "Notes removed by 'git notes prune'");
  return 0;
};

const merge: Sub = (c, args, ref) => {
  const { ctx } = c;
  let level = 0;
  let strategy = null as BStr | null;
  let commit = false;
  let abort = false;
  const p = new Options(ctx, ["git notes merge [<options>] <notes-ref>", "git notes merge --commit [<options>]", "git notes merge --abort [<options>]"]);
  p.group("General options").verbosity(() => level, (n) => (level = n));
  p.group("Merge options").str("s,strategy", "strategy", "resolve notes conflicts using the given strategy (manual/ours/theirs/union/cat_sort_uniq)", (v) => (strategy = v));
  p.group("Committing unmerged notes").bool("commit", "finalize notes merge by committing unmerged notes", (v) => (commit = v), { noNeg: true });
  p.group("Aborting notes merge resolution").bool("abort", "abort notes merge", (v) => (abort = v), { noNeg: true });
  const [remote, ...more] = p.parse(args);
  if (Number(commit) + Number(abort) + Number(strategy !== null) > 1) throw p.usageError("cannot mix --commit, --abort or -s/--strategy");
  const tell = (importance: number, message: string): void => {
    if (importance <= level + 2) ctx.out(message + "\n");
  };
  if (commit || abort) {
    if (remote !== undefined) throw p.usageError("too many arguments");
    if (commit) finishNotesMerge(c.repo, tell);
    else if (!abortNotesMerge(c.repo, tell)) {
      ctx.error("failed to remove 'git notes merge' worktree");
      return 1;
    }
    return 0;
  }
  if (remote === undefined || more.length) throw p.usageError("must specify a notes ref to merge");
  const ours = openNotes(c, ref, "merge").ref;
  const how = strategy ?? configured(c, ours);
  if (!isStrategy(how)) throw p.usageError(`unknown -s/--strategy: ${how}`);
  // A name that means something as it is stays as it is.
  const theirs = revisions(c.repo).find(remote, { quiet: true }) ? remote : expandNotesRef(remote);
  if (mergeNotes(c.repo, { ours, theirs, strategy: how, tell })) return 0;
  ctx.err(`Automatic notes merge failed. Fix conflicts in ${c.repo.shownGitPath(WORKTREE)} and commit the result with 'git notes merge --commit', or abort the merge with 'git notes merge --abort'.\n`);
  return 1;
};

/** notes.<name>.mergeStrategy, or notes.mergeStrategy. */
function configured(c: Invocation, ref: BStr): MergeStrategy {
  const { config } = c.repo;
  for (const [key, shown] of [
    [`notes.${ref.slice("refs/notes/".length)}.mergestrategy`, `notes.${ref.slice("refs/notes/".length)}.mergeStrategy`],
    ["notes.mergestrategy", "notes.mergeStrategy"],
  ] as const) {
    const e = config.entry(key);
    if (!e) continue;
    const named = { ...e, key: shown };
    if (e.value === null) throw missingValue(named);
    if (isStrategy(e.value)) return e.value;
    c.ctx.error(`unknown notes merge strategy ${e.value}`);
    throw badVariable(named);
  }
  return "manual";
}
