import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { CommitNamer, type NamerOptions } from "../revision/name-rev.js";
import { replaceIds } from "../revision/ids-in-text.js";
import { revisions } from "../revision/parse.js";
import { asksForNotes, parsePretty, PrettyPrinter } from "../revision/pretty.js";
import { NotesSelection } from "../notes.js";
import type { BStr } from "../util/bytes.js";
import { DATE_NORMAL } from "../util/date.js";
import { fatal } from "../util/errors.js";

const USAGE = ["git name-rev [<options>] <commit>...", "git name-rev [<options>] --all", "git name-rev [<options>] --annotate-stdin"];

export interface NameRevOptions extends NamerOptions {
  nameOnly: boolean;
  /** What to do about commits without a name. */
  unnamed: "undefined" | "abbreviate" | "fail";
  /** Name the commits of tags, not the tags. */
  peel: boolean;
}

export function nameRev(c: Invocation): number {
  const { ctx, repo } = c;
  const refs: BStr[] = [];
  const exclude: BStr[] = [];
  let tags = false;
  let nameOnly = false;
  let peel = false;
  let all = false;
  let annotate = false;
  let old = false;
  let undefinedToo = true;
  let always = false;
  const list = (to: BStr[]) => (v: BStr | null): void => {
    if (v === null) to.length = 0;
    else to.push(v);
  };
  const p = new Options(ctx, USAGE)
    .bool("name-only", "print only ref-based names (no object names)", (v) => (nameOnly = v))
    .bool("tags", "only use tags to name the commits", (v) => (tags = v))
    .str("refs", "pattern", "only use refs matching <pattern>", list(refs))
    .str("exclude", "pattern", "ignore refs matching <pattern>", list(exclude))
    .group("")
    .bool("all", "list all commits reachable from all refs", (v) => (all = v))
    .bool("stdin", "deprecated: use --annotate-stdin instead", (v) => (old = v), { hidden: true })
    .bool("annotate-stdin", "annotate text from stdin", (v) => (annotate = v))
    .bool("undefined", "allow to print `undefined` names (default)", (v) => (undefinedToo = v))
    .bool("always", "show abbreviated commit object as fallback", (v) => (always = v))
    .bool("peel-tag", "dereference tags in the input (internal use)", (v) => (peel = v), { hidden: true });
  const args = p.parse(c.args);
  if (old) {
    ctx.warning("--stdin is deprecated. Please use --annotate-stdin instead, which is functionally equivalent.\nThis option will be removed in a future release.");
    annotate = true;
  }
  if (Number(all) + Number(annotate) + Number(args.length > 0) > 1) {
    ctx.error("Specify either a list, or --all, not both!");
    throw p.usageError();
  }
  const o: NameRevOptions = { tags, refs, exclude, bare: nameOnly, nameOnly, peel, unnamed: undefinedToo ? "undefined" : always ? "abbreviate" : "fail" };
  if (annotate) {
    const namer = new CommitNamer(repo, o);
    for (const text of ctx.stdin.records()) {
      const line = replaceIds(text, repo.algo.hexsz, (oid) => {
        const name = namer.name(oid);
        return name === null || nameOnly ? name : `${oid} (${name})`;
      });
      ctx.out(line + "\n");
    }
    return 0;
  }
  if (all) {
    const namer = new CommitNamer(repo, o);
    for (const oid of namer.all()) ctx.out(line(repo, namer, oid, oid, o));
    return 0;
  }
  nameEach(repo, args, o);
  return 0;
}

/** Print the names of the commits given. */
export function nameEach(repo: Repository, args: readonly BStr[], o: NameRevOptions): void {
  const { ctx, odb } = repo;
  const asked: { arg: BStr; oid: Oid }[] = [];
  for (const arg of args) {
    let oid = revisions(repo).find(arg)?.oid;
    if (oid === undefined) {
      ctx.err(`Could not get sha1 for ${arg}. Skipping.\n`);
      continue;
    }
    if (!odb.has(oid)) {
      ctx.err(`Could not get object for ${arg}. Skipping.\n`);
      continue;
    }
    if (o.peel) oid = repo.peelTag(oid) ?? oid;
    asked.push({ arg, oid });
  }
  const only = asked.flatMap((a) => repo.peelTo(a.oid, "commit") ?? []);
  const namer = new CommitNamer(repo, { ...o, only });
  for (const { arg, oid } of asked) ctx.out(line(repo, namer, oid, arg, o));
}

function line(repo: Repository, namer: CommitNamer, oid: Oid, label: BStr, o: NameRevOptions): BStr {
  const lead = o.nameOnly ? "" : label + " ";
  const name = namer.name(oid);
  if (name !== null) return `${lead}${name}\n`;
  if (o.unnamed === "fail") {
    repo.ctx.out(lead);
    throw fatal(`cannot describe '${oid}'`, "NOT_FOUND");
  }
  return `${lead}${o.unnamed === "undefined" ? "undefined" : revisions(repo).abbrev(oid)}\n`;
}

const FORMAT_REV_USAGE = [
  "(EXPERIMENTAL!) git format-rev --stdin-mode=<mode> --format=<pretty> [--[no-]notes=<ref>] [-z] [--[no-]null-output] [--[no-]null-input]",
];

/** Show the commits named on standard input, or put them in place of the ids in a text. */
export function formatRev(c: Invocation): number {
  const { ctx, repo } = c;
  const { odb } = repo;
  const notes = new NotesSelection();
  let format = null as BStr | null;
  let mode = null as BStr | null;
  let nulIn = false;
  let nulOut = false;
  const p = new Options(ctx, FORMAT_REV_USAGE)
    .str("format", "format", "pretty format to use", (v) => (format = v))
    .str("stdin-mode", "stdin-mode", "how revs are processed", (v) => (mode = v))
    .str("notes", "notes", "display notes for pretty format", (v) => (v === null ? notes.clear() : notes.add(v)))
    .flag("z,null", "Use NUL for input and output termination", () => (nulIn = nulOut = true))
    .bool("null-input", "Use NUL for input termination", (v) => (nulIn = v))
    .bool("null-output", "Use NUL for output termination", (v) => (nulOut = v));
  if (p.parse(c.args).length) throw p.usageError("too many arguments");
  if (format === null) throw fatal("'--format' is required", "USAGE");
  if (mode === null) throw fatal("'--stdin-mode' is required", "USAGE");
  if (mode !== "text" && mode !== "revs" && mode !== "rev") throw fatal("'--stdin-mode' needs to be either text, revs, or rev", "USAGE");
  const parsed = parsePretty(repo, format);
  const shown = asksForNotes(parsed) ? notes.open(repo) : null;
  const pretty = new PrettyPrinter(repo, parsed, {
    notes: true, email: { subjectPrefix: "" }, ...(parsed.kind === "reference" ? {} : { date: DATE_NORMAL }),
  });
  const show = (oid: Oid): BStr => pretty.print(oid, { notes: () => (shown ? pretty.notes(shown, oid, true) : "") });
  const end = nulOut ? "\0" : "\n";
  const skip = (what: string, arg: BStr): void => {
    ctx.stdout.flush();
    ctx.err(`Could not get ${what} for ${arg}. Skipping.\n`);
  };
  const flush = (): void => {
    if (!ctx.stdin.hasRecord(nulIn ? 0 : 10)) ctx.stdout.flush();
  };
  for (const record of ctx.stdin.records(nulIn)) {
    if (mode === "text") {
      ctx.out(replaceIds(record, repo.algo.hexsz, (oid) => (odb.tryInfo(oid)?.type === "commit" ? show(oid) : null)) + end);
      flush();
      continue;
    }
    const oid = revisions(repo).find(record)?.oid;
    if (oid === undefined) skip("object name", record);
    else if (!odb.has(oid)) skip("object", record);
    else {
      const commit = repo.peelTo(oid, "commit");
      if (commit === null) skip("commit", record);
      else ctx.out(show(commit) + end);
    }
    flush();
  }
  return 0;
}
