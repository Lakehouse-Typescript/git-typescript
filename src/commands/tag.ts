import type { Context } from "../context.js";
import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { EditorError, launchEditor } from "../commit/editor.js";
import { commentLines, commentPrefix, stripSpace } from "../commit/message.js";
import { signBuffer, splitSignature } from "../commit/signature.js";
import { addTrailers } from "../commit/trailers.js";
import { firstLine, reflogAction } from "../commit/create.js";
import type { Oid } from "../objects/hash.js";
import { parseCommit, parseTag } from "../objects/commit.js";
import { formatIdent, splitIdent } from "../ident.js";
import { AtomScope } from "../refs/atoms.js";
import { listRefs, RefSort } from "../refs/filter.js";
import { BadFormat, RefFormat } from "../refs/format.js";
import { RefItem } from "../refs/item.js";
import { isValidRefName } from "../refs/names.js";
import { colorOption, containsOption, mergedOption, newRequest, pointsAtOption, sortOption, wantsColor } from "../refs/options.js";
import { deleteTogether } from "../refs/remove.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { advise } from "../util/advice.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { columnLayout, formatColumns } from "../util/column.js";
import { formatDate } from "../util/date.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { readText, removeFile, writeText } from "../util/fsutil.js";
import { checkTag } from "./verify-tag.js";

const USAGE = [
  `git tag [-a | -s | -u <key-id>] [-f] [-m <msg> | -F <file>] [-e]
        [(--trailer <token>[(=|:)<value>])...]
        <tagname> [<commit> | <object>]`,
  "git tag -d <tagname>...",
  `git tag [-n[<num>]] -l [--contains <commit>] [--no-contains <commit>]
        [--points-at <object>] [--column[=<options>] | --no-column]
        [--create-reflog] [--sort=<key>] [--format=<format>]
        [--merged <commit>] [--no-merged <commit>] [<pattern>...]`,
  "git tag -v [--format=<format>] <tagname>...",
];

type Cleanup = "verbatim" | "whitespace" | "strip";
const CLEANUPS: readonly string[] = ["verbatim", "whitespace", "strip"];

interface Message {
  /** Text given on the command line, null when the user is to write it. */
  text: BStr | null;
  edit: boolean;
  trailers: BStr[];
  cleanup: Cleanup;
}

export async function tag(c: Invocation): Promise<number | void> {
  const { ctx } = c;
  const r = newRequest();
  const f = r.filter;
  const texts: BStr[] = [];
  const trailers: BStr[] = [];
  let mode = null as "l" | "d" | "v" | null;
  let lines = null as number | null;
  let file = null as BStr | null;
  let key = null as BStr | null;
  let cleanup = null as BStr | null;
  let sign: boolean | null = null;
  let annotate = false;
  let edit = false;
  let force = false;
  let createReflog = false;
  let column: BStr | null | undefined;

  const p = new Options(ctx, USAGE);
  p.mode("l,list", "list tag names", () => (mode = "l"));
  p.opt("n", "n", "print <n> lines of each tag message", (v) => {
    if (v === null) lines = 1;
    else {
      const m = /^([+-]?\d+)([kmg]?)$/i.exec(v);
      if (!m) throw p.fail("switch `n' expects an integer value with an optional k/m/g suffix");
      lines = Number(m[1]) * 1024 ** " kmg".indexOf(m[2]!.toLowerCase() || " ");
      if (lines === -1) lines = null;
    }
  }, { noNeg: true });
  p.mode("d,delete", "delete tags", () => (mode = "d"));
  p.mode("v,verify", "verify tags", () => (mode = "v"));
  p.group("Tag creation options");
  p.bool("a,annotate", "annotated tag, needs a message", (v) => (annotate = v));
  p.str("m,message", "message", "tag message", (v) => texts.push(v!), { noNeg: true });
  p.str("F,file", "file", "read message from file", (v) => (file = v || null));
  p.str("trailer", "trailer", "add custom trailer(s)", (v) => (v === null ? (trailers.length = 0) : trailers.push(v)));
  p.bool("e,edit", "force edit of tag message", (v) => (edit = v));
  p.bool("s,sign", "annotated and GPG-signed tag", (v) => (sign = v));
  p.str("cleanup", "mode", "how to strip spaces and #comments from message", (v) => (cleanup = v));
  p.str("u,local-user", "key-id", "use another key to sign the tag", (v) => (key = v));
  p.bool("f,force", "replace the tag if exists", (v) => (force = v));
  p.bool("create-reflog", "create a reflog", (v) => (createReflog = v));
  p.group("Tag listing options");
  p.opt("column", "style", "show tag list in columns", (v, off) => (column = off ? "never" : v), { hint: "<style>" });
  containsOption(p, c, f, "print only tags that contain the commit", "print only tags that don't contain the commit", true);
  mergedOption(p, c, f, "print only tags that are merged", "print only tags that are not merged");
  p.bool("omit-empty", "do not output a newline after empty formatted refs", (v) => (r.omitEmpty = v));
  r.sort = c.maybeRepo?.config.list("tag.sort") ?? [];
  sortOption(p, r);
  pointsAtOption(p, c, f, "print only tags of the object", "HEAD");
  p.str("format", "format", "format to use for the output", (v) => (r.format = v));
  colorOption(p, r);
  p.bool("i,ignore-case", "sorting and filtering are case insensitive", (v) => (f.ignoreCase = v));
  const args = p.parse(c.args);

  const { repo } = c;
  const { config } = repo;
  const scope = new AtomScope(repo);
  scope.color = wantsColor(repo, r, ["color.ui"]);
  const layout = columnLayout(ctx, repo, "tag", column);
  const signAll = config.bool("tag.gpgsign", false);
  const signAnnotated = config.bool("tag.forcesignannotated", false);
  const sort = r.sort.length || f.ignoreCase ? new RefSort(scope, r.sort, f.ignoreCase) : null;

  const filtering = f.contains || f.noContains || f.merged || f.noMerged || f.pointsAt?.length || lines !== null;
  if (mode === null && (filtering || args.length === 0) && !(annotate || sign || key !== null || texts.length || file !== null || trailers.length || edit || force)) mode = "l";
  else if (mode === null && filtering) throw p.usageError();
  if (mode !== null && (annotate || sign || key !== null || texts.length || file !== null || trailers.length || edit || force)) throw p.usageError();
  if (mode === "l") {
    if (lines !== null && column !== undefined && layout.enabled) throw fatal("options '--column' and '-n' cannot be used together", "INVALID_ARGUMENT");
    c.page();
    f.patterns = args;
    f.under = ["refs/tags/"];
    f.shortPatterns = true;
    const format = formatOf(ctx, r.format ?? (lines === null || lines <= 0 ? "%(refname:strip=2)" : `%(align:15)%(refname:strip=2)%(end) %(contents:lines=${lines})`), scope);
    let items = listRefs(repo, f);
    scope.prepare(items);
    if (sort) items = sort.sort(items);
    const out: BStr[] = [];
    for (const x of items) {
      const line = format.format(x);
      if (line !== "" || !r.omitEmpty) out.push(line);
    }
    ctx.out(layout.enabled && lines === null ? formatColumns(ctx, out, layout, { padding: 2 }) : out.map((l) => l + "\n").join(""));
    return;
  }
  const listOnly: [unknown, string][] = [
    [lines !== null, "-n"],
    [f.contains, "--contains"],
    [f.noContains, "--no-contains"],
    [f.pointsAt?.length, "--points-at"],
    [f.merged, "--merged"],
    [f.noMerged, "--no-merged"],
  ];
  for (const [on, name] of listOnly) if (on) throw fatal(`the '${name}' option is only allowed in list mode`, "INVALID_ARGUMENT");
  if (mode === "d") return deleteTags(repo, args) ? 0 : 1;
  if (mode === "v") return verifyTags(repo, args, r.format === null ? null : formatOf(ctx, r.format, scope)) ? 0 : 1;

  if (args.length === 0) throw p.usageError();
  if (args.length > 2) throw fatal("too many arguments", "INVALID_ARGUMENT");
  if (texts.length && file !== null) throw fatal("options '-F' and '-m' cannot be used together", "INVALID_ARGUMENT");
  const [name = "", start = "HEAD"] = args;
  const text = texts.length ? texts.join("\n\n") : file !== null ? readMessage(repo, file) : null;
  const target = revisions(repo).find(start)?.oid;
  if (target === undefined) throw fatal(`Failed to resolve '${start}' as a valid ref.`, "REVISION_NOT_FOUND");
  const ref = `refs/tags/${name}`;
  if (name === "HEAD" || name.startsWith("-") || !isValidRefName(ref)) throw fatal(`'${name}' is not a valid tag name.`, "REF_INVALID");
  const old = repo.refs.oid(ref);
  if (old !== null && !force) throw fatal(`tag '${name}' already exists`, "ALREADY_EXISTS");
  if (cleanup !== null && !CLEANUPS.includes(cleanup)) throw fatal(`Invalid cleanup mode ${cleanup}`, "INVALID_ARGUMENT");

  const wanted = annotate || edit || text !== null || trailers.length > 0;
  const signed = key !== null || (sign ?? signAll) || (signAnnotated && !annotate && wanted);
  const message = `${reflogAction(repo, `tag: tagging ${revisions(repo).abbrev(target)}`)} (${describeTarget(repo, target)})`;
  let oid = target;
  let left = "";
  if (wanted || signed) {
    const m: Message = { text, edit: edit || text === null, trailers, cleanup: (cleanup ?? "strip") as Cleanup };
    const made = await createTag(repo, name, target, start, old, m, signed ? { key } : null);
    oid = made.oid;
    left = made.left;
  }
  try {
    repo.refs.update(ref, oid, old, { message, createReflog });
  } catch (e) {
    if (!(e instanceof GitError && e.code === "HOOK_REJECTED")) ctx.err(left);
    throw e;
  }
  if (left) removeFile(ctx.fs, repo.gitPath("TAG_EDITMSG"));
  if (old !== null && old !== oid) ctx.out(`Updated tag '${name}' (was ${revisions(repo).abbrev(old)})\n`);
}

function formatOf(ctx: Context, text: BStr, scope: AtomScope): RefFormat {
  try {
    return new RefFormat(text, scope);
  } catch (e) {
    if (e instanceof BadFormat) throw e.refusal(ctx);
    throw e;
  }
}

function readMessage(repo: Repository, file: BStr): BStr {
  const { ctx } = repo;
  if (file === "-") return bin(ctx.stdin.readAll());
  try {
    return bin(ctx.fs.readFile(ctx.abs(file)));
  } catch (e) {
    const shown = file.startsWith("/") ? file : (repo.prefix ?? "") + file;
    throw fatal(`could not open or read '${shown}': ${strerror(e)}`, "NOT_FOUND");
  }
}

/** What a tag points at, for its log. */
function describeTarget(repo: Repository, oid: Oid): BStr {
  const type = repo.odb.typeOf(oid);
  if (type !== "commit") return type === "tag" ? "other tag object" : type === null ? "object of unknown type" : `${type} object`;
  const c = parseCommit(repo.odb.read(oid, "commit").data, oid);
  const time = splitIdent(c.committer)?.date?.time ?? 0;
  return `${firstLine(c.message.replace(/^\n+/, ""))}, ${formatDate({ time, tz: 0 }, { type: "short", local: false }, repo.ctx.clock)}`;
}

async function createTag(repo: Repository, name: BStr, target: Oid, start: BStr, old: Oid | null, m: Message, signing: { key: BStr | null } | null): Promise<{ oid: Oid; left: BStr }> {
  const { ctx } = repo;
  const type = repo.odb.typeOf(target);
  if (type === null) throw fatal("bad object type.");
  if (type === "tag") {
    advise(ctx, repo.config, "nestedTag", `You have created a nested tag. The object referred to by your new tag is\nalready a tag. If you meant to tag the object that it points to, use:\n\n\tgit tag -f ${name} ${start}^{}`);
  }
  const header = `object ${target}\ntype ${type}\ntag ${name}\ntagger ${formatIdent(repo.ident("committer"))}\n\n`;
  let text = m.text === null ? "" : addTrailers(repo, m.text, m.trailers);
  if (m.edit) text = await writeMessage(repo, name, text, old, m);
  if (m.cleanup !== "verbatim") text = stripSpace(text, m.cleanup === "strip" ? commentPrefix(repo) : null);
  if (m.text === null && text === "") throw fatal("no tag message?");
  const left = `The tag message has been left in ${repo.show(repo.gitPath("TAG_EDITMSG"))}\n`;
  let body = header + text;
  if (signing) {
    try {
      body += signBuffer(repo, body, signing.key || null);
    } catch (e) {
      if (!(e instanceof GitError) || e.code !== "FATAL") throw e;
      ctx.error("unable to sign the tag");
      ctx.err(left);
      throw new ExitError(128);
    }
  }
  return { oid: repo.odb.write("tag", unbin(body)), left };
}

async function writeMessage(repo: Repository, name: BStr, given: BStr, old: Oid | null, m: Message): Promise<BStr> {
  const { ctx } = repo;
  const file = repo.gitPath("TAG_EDITMSG");
  let text = given;
  if (m.text === null) {
    const last = old !== null && repo.odb.typeOf(old) === "tag" ? repo.odb.read(old, "tag").data : null;
    if (last) text = addTrailers(repo, splitSignature(parseTag(last).message).payload, m.trailers);
    else {
      const prefix = commentPrefix(repo);
      const rule = m.cleanup === "strip" ? "will be ignored." : "will be kept; you may remove them yourself if you want to.";
      text = (m.trailers.length ? addTrailers(repo, "", m.trailers) : "\n") + commentLines(`\nWrite a message for tag:\n  ${name}\nLines starting with '${prefix}' ${rule}\n`, prefix);
    }
  }
  writeText(ctx.fs, file, text === "" || text.endsWith("\n") ? text : text + "\n");
  try {
    await launchEditor(repo, file);
  } catch (e) {
    if (!(e instanceof EditorError)) throw e;
    ctx.error(e.message);
    return pleaseSupply(repo);
  }
  const edited = readText(ctx.fs, file);
  if (edited !== null) return edited;
  ctx.error(`could not read file '${repo.show(file)}': ${strerror({ code: "ENOENT" })}`);
  return pleaseSupply(repo);
}
function pleaseSupply(repo: Repository): never {
  repo.ctx.err("Please supply the message using either -m or -F option.\n");
  throw new ExitError(1);
}

function deleteTags(repo: Repository, names: readonly BStr[]): boolean {
  const { ctx } = repo;
  const found: { name: BStr; ref: BStr; oid: Oid }[] = [];
  let ok = true;
  for (const name of names) {
    const ref = `refs/tags/${name}`;
    const oid = isValidRefName(ref) ? repo.refs.oid(ref) : null;
    if (oid === null) {
      ctx.error(`tag '${name}' not found.`, "REF_NOT_FOUND");
      ok = false;
    } else found.push({ name, ref, oid });
  }
  if (!deleteTogether(repo, found.map((t) => t.ref))) return false;
  for (const t of found) ctx.out(`Deleted tag '${t.name}' (was ${revisions(repo).abbrev(t.oid)})\n`);
  return ok;
}

function verifyTags(repo: Repository, names: readonly BStr[], format: RefFormat | null): boolean {
  const { ctx } = repo;
  let ok = true;
  for (const name of names) {
    const ref = `refs/tags/${name}`;
    const oid = isValidRefName(ref) ? repo.refs.oid(ref) : null;
    if (oid === null) {
      ctx.error(`tag '${name}' not found.`, "REF_NOT_FOUND");
      ok = false;
    } else if (!checkTag(repo, oid, name, { verbose: format === null, quiet: format !== null })) ok = false;
    else if (format) ctx.out(format.format(new RefItem(repo, name, oid)) + "\n");
  }
  return ok;
}
