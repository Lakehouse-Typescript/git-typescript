import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { editTrailers, parseIfExists, parseIfMissing, parseWhere, type NewTrailer, type TrailerEdit, type TrailerIfExists, type TrailerIfMissing, type TrailerWhere } from "../commit/trailers.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";
import { dirname, isAbs } from "../util/paths.js";

export function interpretTrailers(c: Invocation): number {
  const { ctx } = c;
  const o: TrailerEdit = {};
  let inPlace = false;
  let add: NewTrailer[] = [];
  let where: TrailerWhere | null = null;
  let ifExists: TrailerIfExists | null = null;
  let ifMissing: TrailerIfMissing | null = null;
  const p = new Options(ctx, [
    "git interpret-trailers [--in-place] [--trim-empty]\n                       [(--trailer (<key>|<key-alias>)[(=|:)<value>])...]\n                       [--parse] [<file>...]",
  ]);
  const need = <T>(v: T | null): T => {
    if (v === null) throw new ExitError(129);
    return v;
  };
  p.bool("in-place", "edit files in place", (v) => (inPlace = v));
  p.bool("trim-empty", "trim empty trailers", (v) => (o.trimEmpty = v));
  p.str("where", "placement", "where to place the new trailer", (v) => (where = v === null ? null : need(parseWhere(v))));
  p.str("if-exists", "action", "action if trailer already exists", (v) => (ifExists = v === null ? null : need(parseIfExists(v))));
  p.str("if-missing", "action", "action if trailer is missing", (v) => (ifMissing = v === null ? null : need(parseIfMissing(v))));
  p.bool("only-trailers", "output only the trailers", (v) => (o.onlyTrailers = v));
  p.bool("only-input", "do not apply trailer.<key-alias> configuration variables", (v) => (o.onlyInput = v));
  p.bool("unfold", "reformat multiline trailer values as single-line values", (v) => (o.unfold = v));
  p.flag("parse", "alias for --only-trailers --only-input --unfold", () => (o.onlyTrailers = o.onlyInput = o.unfold = true));
  p.bool("no-divider", 'do not treat "---" as the end of input', (v) => (o.divider = !v));
  p.str("trailer", "trailer", "trailer(s) to add", (text) => {
    if (text === null) add = [];
    else add.push({ text, where, ifExists, ifMissing });
  });
  const files = p.parse(c.args);
  if (o.onlyInput && add.length) throw p.usageError("--trailer with --only-input does not make sense");
  o.add = add;
  if (!files.length) {
    if (inPlace) throw fatal("no input file given for in-place editing");
    ctx.out(editTrailers(c.maybeRepo, ctx, bin(ctx.stdin.readAll()), o));
    return 0;
  }
  for (const f of files) {
    // Unlike elsewhere, files are named from the top.
    const path = isAbs(f) ? f : `${c.maybeRepo?.workDir ?? ctx.cwd}/${f}`;
    let text: BStr;
    try {
      text = bin(ctx.fs.readFile(path));
    } catch (e) {
      throw fatal(`could not read input file '${f}': ${strerror(e)}`);
    }
    const out = editTrailers(c.maybeRepo, ctx, text, o);
    if (!inPlace) {
      ctx.out(out);
      continue;
    }
    const st = ctx.fs.stat(path);
    if (!st || (st.mode & 0o170000) !== 0o100000) throw fatal(`file ${f} is not a regular file`);
    if (!(st.mode & 0o200)) throw fatal(`file ${f} is not writable by user`);
    const tmp = `${dirname(path)}/git-interpret-trailers-${ctx.platform.now().toString(36)}`;
    try {
      ctx.fs.writeFile(tmp, unbin(out), { mode: st.mode & 0o777 });
    } catch (e) {
      throw fatal(`could not create temporary file '${tmp}': ${strerror(e)}`);
    }
    ctx.fs.rename(tmp, path);
  }
  return 0;
}
