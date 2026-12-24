import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import { mailmap } from "../mailmap.js";
import { BatchPrinter } from "../objects/batch.js";
import { nextRequest, runBatchCommands } from "../objects/batch-commands.js";
import { isObjectType, type Oid } from "../objects/hash.js";
import { prettyObject, readForShow } from "../objects/show.js";
import { MODE_FILE } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { parseFilter, type FilterSpec } from "../revision/filter.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { BlobView } from "../worktree/blob-view.js";

const USAGE = [
  "git cat-file <type> <object>",
  "git cat-file (-e | -p | -t | -s) <object>",
  "git cat-file (--textconv | --filters)\n             [<rev>:<path|tree-ish> | --path=<path|tree-ish> <rev>]",
  "git cat-file (--batch | --batch-check | --batch-command) [--batch-all-objects]\n             [--buffer] [--follow-symlinks] [--unordered]\n             [--textconv | --filters] [-Z]",
];

type Mode = "exists" | "pretty" | "type" | "size" | "textconv" | "filters";
type Batch = { kind: "contents" | "check" | "command"; format: BStr | null };

export function catFile(c: Invocation): number | Promise<number> {
  const { ctx } = c;
  let mode = null as Mode | null;
  let batch = null as Batch | null;
  let all = false;
  let nulIn = false;
  let nulOut = false;
  let buffer = null as boolean | null;
  let followLinks = false;
  let unordered = false;
  let useMailmap = false;
  let path = null as BStr | null;
  const filters: (FilterSpec | "combine")[] = [];

  const p = new Options(ctx, USAGE);
  const act = (spec: string, help: string, to: Mode): Options => p.mode(spec, help, () => (mode = to));
  const batches = (name: string, help: string, kind: Batch["kind"]): Options =>
    p.opt(
      name,
      "format",
      help,
      (format) => {
        if (batch) throw p.fail("only one batch option may be specified");
        batch = { kind, format };
      },
      { noNeg: true },
    );
  p.group("Check object existence or emit object contents");
  act("e", "check if <object> exists", "exists");
  act("p", "pretty-print <object> content", "pretty");
  p.group("Emit [broken] object attributes");
  act("t", "show object type (one of 'blob', 'tree', 'commit', 'tag', ...)", "type");
  act("s", "show object size", "size");
  p.bool("use-mailmap", "use mail map file", (v) => (useMailmap = v));
  p.bool("mailmap", "alias of --use-mailmap", (v) => (useMailmap = v), { aliasOf: "use-mailmap" });
  p.group("Batch objects requested on stdin (or --batch-all-objects)");
  batches("batch", "show full <object> or <rev> contents", "contents");
  batches("batch-check", "like --batch, but don't emit <contents>", "check");
  p.bool("allow-unknown-type", "historical option -- no-op", () => {}, { hidden: true });
  p.flag("z", "stdin is NUL-terminated", () => (nulIn = true), { hidden: true });
  p.flag("Z", "stdin and stdout is NUL-terminated", () => (nulOut = true));
  batches("batch-command", "read commands from stdin", "command");
  p.mode("batch-all-objects", "with --batch[-check]: ignores stdin, batches all known objects", () => (all = true));
  p.group("Change or optimize batch output");
  p.bool("buffer", "buffer --batch output", (v) => (buffer = v));
  p.bool("follow-symlinks", "follow in-tree symlinks", (v) => (followLinks = v));
  p.bool("unordered", "do not order objects before emitting them", (v) => (unordered = v));
  p.group("Emit object (blob or tree) with conversion or filter (stand-alone, or with batch)");
  act("textconv", "run textconv on object's content", "textconv");
  act("filters", "run filters on object's content", "filters");
  p.str("path", "", "use a <path> for (--textconv | --filters); Not with 'batch'", (v) => (path = v), { hint: "blob|tree" });
  p.str("filter", "args", "object filtering", (v) => (v === null ? (filters.length = 0) : filters.push(filterFrom(v))));
  const args = p.parse(c.args);

  const filter = filters.length > 1 ? "combine" : filters[0];
  if (filter !== undefined && (typeof filter === "string" || !["blob:none", "blob:limit", "type"].includes(filter.kind))) {
    const kind = typeof filter === "string" ? filter : filter.kind;
    throw usage(ctx, `objects filter not supported: '${kind === "sparse" ? "sparse:oid" : kind}'`);
  }
  const convert = mode === "textconv" || mode === "filters" ? mode : null;
  if (path !== null && !convert) throw p.usageFatal("'--path=<path|tree-ish>' needs '--filters' or '--textconv'");
  if (!batch) {
    const only: [boolean, string][] = [[followLinks, "--follow-symlinks"], [buffer !== null, "--buffer"], [all, "--batch-all-objects"], [nulIn, "-z"], [nulOut, "-Z"]];
    for (const [on, name] of only) if (on) throw p.usageFatal(`'${name}' requires a batch mode`);
    if (filters.length) throw usage(ctx, "objects filter only supported in batch mode");
    if (mode === null) {
      if (!args.length) throw p.usageError();
      if (args.length !== 2) throw p.usageFatal(`only two arguments allowed in <type> <object> mode, not ${args.length}`);
      return typed(c.repo, args[0]!, args[1]!, useMailmap);
    }
    if (!args.length) throw p.usageFatal(convert ? `<rev> required with '--${mode}'` : `<object> required with '-${mode[0]}'`);
    if (args.length > 1) throw p.usageFatal("too many arguments");
    return convert ? converted(c.repo, args[0]!, convert, path) : single(c.repo, args[0]!, mode as Mode, useMailmap);
  }
  if (mode !== null && !convert) throw p.usageFatal(`'-${mode[0]}' is incompatible with batch mode`);
  if (args.length) throw p.usageFatal("batch modes take no arguments");

  const { repo } = c;
  const { kind, format } = batch as Batch;
  const printer = new BatchPrinter(repo, { format, end: nulOut ? "\0" : "\n", convert, followLinks, filter: (filter as FilterSpec | undefined) ?? null, useMailmap });
  if (all) {
    if (repo.partial) c.ctx.warning("This repository uses promisor remotes. Some objects may not be loaded.");
    const oids = unordered ? repo.odb.allByLocation() : [...repo.odb.allObjects()].sort();
    for (const oid of oids) printer.listed(oid, kind === "contents");
    return 0;
  }
  const term = nulIn || nulOut ? 0 : 10;
  if (kind === "command") return runBatchCommands(repo, printer, { term, queue: buffer ?? false });
  for (;;) {
    // Someone may wait for the answer before asking the next question.
    if (!buffer && !ctx.stdin.hasRecord(term)) ctx.stdout.flush();
    const line = nextRequest(ctx.stdin, term);
    if (line === null) return 0;
    const m = printer.splits ? /^([^ \t]*)[ \t]*([^]*)$/.exec(line)! : null;
    printer.named(m ? m[1]! : line, m ? m[2]! : "", kind === "contents");
  }
}

function filterFrom(text: BStr): FilterSpec | "combine" {
  const f = parseFilter(text);
  return text.startsWith("combine:") ? "combine" : f;
}

function usage(ctx: Context, message: string): ExitError {
  ctx.report("usage: ", message);
  return new ExitError(129);
}

function resolve(repo: Repository, name: BStr): { oid: Oid; mode?: number; path?: BStr } {
  const found = revisions(repo).find(name);
  if (found) return found;
  throw revisions(repo).diagnose(name, "") ?? fatal(`Not a valid object name ${name}`, "REVISION_NOT_FOUND");
}

function single(repo: Repository, name: BStr, mode: Mode, useMailmap: boolean): number {
  const { oid } = resolve(repo, name);
  if (mode === "exists") return repo.odb.has(oid) || (repo.partial && repo.odb.tryInfo(oid, false) !== null) ? 0 : 1;
  const info = repo.odb.tryInfo(oid);
  if (mode === "pretty") {
    if (!info) throw fatal(`Not a valid object name ${name}`, "OBJECT_NOT_FOUND");
    repo.ctx.stdout.write(prettyObject(repo, oid, info.type, useMailmap ? mailmap(repo) : null));
    return 0;
  }
  if (!info) throw fatal("git cat-file: could not get object info", "OBJECT_NOT_FOUND");
  const people = useMailmap && (info.type === "commit" || info.type === "tag") ? mailmap(repo) : null;
  repo.ctx.out((mode === "type" ? info.type : String(people ? readForShow(repo, oid, info.type, people).length : info.size)) + "\n");
  return 0;
}

function typed(repo: Repository, type: BStr, name: BStr, useMailmap: boolean): number {
  const { oid } = resolve(repo, name);
  if (!isObjectType(type)) throw fatal(`invalid object type "${type}"`, "INVALID_ARGUMENT");
  const at = repo.peelTo(oid, type);
  // A damaged object has more to say for itself.
  if (at === null) repo.odb.tryRead(oid);
  if (at === null) throw fatal(`git cat-file ${name}: bad file`, "OBJECT_TYPE_MISMATCH");
  repo.ctx.stdout.write(readForShow(repo, at, type, useMailmap ? mailmap(repo) : null));
  return 0;
}

function converted(repo: Repository, name: BStr, how: "textconv" | "filters", asPath: BStr | null): number {
  const { oid, mode = MODE_FILE, path: own } = resolve(repo, name);
  const path = asPath ?? own;
  if (path === undefined) throw fatal(`<object>:<path> required, only <object> '${name}' given`, "INVALID_ARGUMENT");
  const view = new BlobView(repo);
  if (how === "textconv") {
    const text = view.text(path, mode, oid, name.startsWith(":") ? (view.checkedOut(path) ?? undefined) : undefined);
    repo.ctx.stdout.write(text ?? prettyObject(repo, oid, repo.odb.typeOf(oid) ?? "blob", null));
    return 0;
  }
  const o = repo.odb.tryRead(oid);
  if (!o) {
    repo.ctx.error(`cannot read object ${oid} '${path}'`);
    throw new ExitError(255);
  }
  repo.ctx.stdout.write(o.type === "blob" ? view.filtered(path, mode, oid, o.data) : o.data);
  return 0;
}
