import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { AtomScope } from "../refs/atoms.js";
import { listRefs, RefSort } from "../refs/filter.js";
import { BadFormat, RefFormat, type QuoteStyle } from "../refs/format.js";
import { colorOption, containsOption, mergedOption, newRequest, pointsAtOption, sortOption, wantsColor } from "../refs/options.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

export const LIST_SYNOPSIS = `[--count=<count>] [--shell|--perl|--python|--tcl]
                         [(--sort=<key>)...] [--format=<format>]
                         [--include-root-refs] [--points-at=<object>]
                         [--merged[=<object>]] [--no-merged[=<object>]]
                         [--contains[=<object>]] [--no-contains[=<object>]]
                         [(--exclude=<pattern>)...] [--start-after=<marker>]
                         [ --stdin | (<pattern>...)]`;
const DEFAULT_FORMAT = "%(objectname) %(objecttype)\t%(refname)";

export const forEachRef = (c: Invocation): void => list(c, "git for-each-ref", c.args);

/** for-each-ref, also known as `git refs list`. */
export function list(c: Invocation, name: string, args: readonly BStr[]): void {
  const { ctx } = c;
  const r = newRequest();
  const f = r.filter;
  const quotes = new Set<QuoteStyle>();
  let count = 0;
  let startAfter: BStr | null = null;
  let stdin = false;
  const p = new Options(ctx, [`${name} ${LIST_SYNOPSIS}`]);
  const quote = (spec: string, style: QuoteStyle, language: string): void => {
    p.bool(spec, `quote placeholders suitably for ${language}`, (v) => (v ? quotes.add(style) : quotes.delete(style)));
  };
  quote("s,shell", "shell", "shells");
  quote("p,perl", "perl", "perl");
  quote("python", "python", "python");
  quote("tcl", "tcl", "Tcl");
  p.bool("omit-empty", "do not output a newline after empty formatted refs", (v) => (r.omitEmpty = v));
  p.group();
  p.int("count", "n", "show only <n> matched refs", (v) => (count = v));
  p.str("format", "format", "format to use for the output", (v) => (r.format = v));
  p.str("start-after", "marker", "start iteration after the provided marker", (v) => (startAfter = v));
  colorOption(p, r);
  p.str("exclude", "pattern", "exclude refs which match pattern", (v) => {
    if (v === null) f.exclude = [];
    else (f.exclude ??= []).push(v);
  });
  sortOption(p, r);
  pointsAtOption(p, c, f, "print only refs which points at the given object");
  mergedOption(p, c, f, "print only refs that are merged", "print only refs that are not merged");
  containsOption(p, c, f, "print only refs which contain the commit", "print only refs which don't contain the commit");
  p.bool("ignore-case", "sorting and filtering are case insensitive", (v) => (f.ignoreCase = v));
  p.bool("stdin", "read reference patterns from stdin", (v) => (stdin = v));
  p.bool("include-root-refs", "also include root refs", (v) => (f.rootRefs = v));
  f.patterns = p.parse(args);

  const { repo } = c;
  if (count < 0) throw p.usageError(`invalid --count argument: \`${count}'`);
  if (quotes.size > 1) throw p.usageError("more than one quoting style?");
  const scope = new AtomScope(repo);
  scope.color = wantsColor(repo, r);
  let format: RefFormat;
  try {
    format = new RefFormat(r.format ?? DEFAULT_FORMAT, scope, [...quotes][0] ?? "none");
  } catch (e) {
    if (e instanceof BadFormat) throw p.usageError(e.message);
    throw e;
  }
  const sort = r.sort.length ? new RefSort(scope, r.sort, f.ignoreCase) : f.ignoreCase ? new RefSort(scope, [], true) : null;
  if (stdin) {
    if (f.patterns.length) throw fatal("unknown arguments supplied with --stdin");
    for (let l = ctx.stdin.readLine(); l !== null; l = ctx.stdin.readLine()) f.patterns.push(l);
  }
  if (startAfter !== null) {
    if (r.sort.length) throw fatal("cannot use --start-after with custom sort options");
    if (f.patterns.length) throw fatal("cannot use --start-after with patterns");
    f.startAfter = startAfter;
  }
  let items = listRefs(repo, f);
  scope.prepare(items);
  if (sort) items = sort.sort(items);
  if (count) items = items.slice(0, count);
  for (const x of items) {
    const line = format.format(x);
    if (line !== "" || !r.omitEmpty) ctx.out(line + "\n");
  }
}
