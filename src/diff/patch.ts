import { S_IFDIR, S_IFGITLINK, S_IFMT } from "../platform/types.js";
import { modeStr } from "../objects/tree.js";
import type { Context } from "../context.js";
import type { Oid } from "../objects/hash.js";
import { revisions } from "../revision/parse.js";
import { bin, bytesEqual, splitLines, type BStr } from "../util/bytes.js";
import { needsQuote, cEscape } from "../util/quote.js";
import { binaryPatch } from "./binary.js";
import { sameContent, sideBytes, sideId, sideSize } from "./content.js";
import { DriverSet, wordPattern, type DiffDriver } from "./driver.js";
import { externalDiff, externalFor, type ExternalProgram } from "./external.js";
import { cutHunks, hunkRange, type Hunk } from "./hunks.js";
import { quotesHigh, shownPath } from "./names.js";
import type { DiffOptions } from "./options.js";
import type { ShowContext } from "./output.js";
import type { Painter } from "./painter.js";
import { showSubmoduleChange } from "./submodule.js";
import { compareText, hunksOf, type TextDiff } from "./text.js";
import { convertedText } from "./textconv.js";
import type { DiffPair, DiffSide } from "./types.js";
import { blankAtEof, isBlankLine } from "./whitespace.js";
import { byBlanks, type Splitter } from "./tokens.js";
import { WordDiff } from "./words.js";

/** Writing the patch of one changed path. */

const kindOf = (s: DiffSide): number => s.mode & S_IFMT;

/** `prefix` and `path` joined, quoted as one when either needs it. */
export function prefixed(prefix: BStr, path: BStr, high: boolean): BStr {
  if (needsQuote(prefix, high) || needsQuote(path, high)) return `"${cEscape(prefix, high)}${cEscape(path, high)}"`;
  return prefix + path;
}

export function abbreviate(oid: Oid, opts: DiffOptions, len: number | null): BStr {
  const { repo } = opts;
  if (len !== null && len >= oid.length) return oid;
  if (/^0+$/.test(oid)) return oid.slice(0, len === null || len < 0 ? (repo ? revisions(repo).defaultAbbrev : 7) : Math.max(len, 4));
  if (repo) return revisions(repo).abbrev(oid, len === null || len < 0 ? null : len);
  return oid.slice(0, len === null || len < 0 ? 7 : Math.max(len, 4));
}

/** For lines of raw output, where an old setting asks for dots after ids cut short. */
export function rawId(oid: Oid, opts: DiffOptions): BStr {
  const len = opts.abbrev;
  if (len === null) return oid;
  const short = abbreviate(oid, opts, len);
  if (short.length === oid.length || !printsEllipsis(opts.repo?.ctx.env ?? {})) return short;
  const wanted = len < 0 ? 0 : len + 3;
  if (wanted >= oid.length) return oid;
  return short + ".".repeat(short.length < wanted ? wanted - short.length : 3);
}

export function printsEllipsis(env: Readonly<Record<string, string | undefined>>): boolean {
  return env["GIT_PRINT_SHA1_ELLIPSIS"]?.toLowerCase() === "yes";
}

export interface PatchState {
  painter: Painter;
  /** Position of the pair among all, for external programs. */
  counter: number;
  total: number;
}

/** Print one pair. Returns whether anything counts as a difference. */
export function showPatch(p: DiffPair, opts: DiffOptions, cx: ShowContext, st: PatchState): boolean {
  const { one, two } = p;
  if (kindOf(one) === S_IFDIR || kindOf(two) === S_IFDIR) return false;
  if (p.remarks?.length === 0) return false;
  const drivers = DriverSet.of(opts.repo, cx);
  const program = opts.extDiff ? externalFor(drivers.forPath(two.path), opts, cx) : null;
  if (p.status === "U" && !p.remarks) {
    if (program) externalDiff(program, null, p, opts, cx, st);
    else st.painter.raw(`* Unmerged path ${shownPath(one.path, opts)}\n`);
    return true;
  }
  // A file that became something else is shown as deleted and created anew.
  if (!program && one.mode && two.mode && kindOf(one) !== kindOf(two)) {
    const none = opts.repo?.algo.nullOid ?? "0".repeat(40);
    const gone: DiffPair = { one, two: { path: one.path, mode: 0, oid: none, dirty: 0 }, status: "D", score: 0 };
    const made: DiffPair = { one: { path: two.path, mode: 0, oid: none, dirty: 0 }, two, status: "A", score: 0 };
    filePatch(gone, opts, cx, st, drivers, null);
    filePatch(made, opts, cx, st, drivers, null);
    return true;
  }
  return filePatch(p, opts, cx, st, drivers, program);
}

function filePatch(p: DiffPair, opts: DiffOptions, cx: ShowContext, st: PatchState, drivers: DriverSet, ext: ExternalProgram | null): boolean {
  const { one, two } = p;
  const { painter } = st;
  const { repo } = opts;
  const high = quotesHigh(repo);
  const nameA = shownPath(one.path, opts);
  const nameB = shownPath(two.path, opts);
  const [preA, preB] = opts.reverse ? [opts.dstPrefix, opts.srcPrefix] : [opts.srcPrefix, opts.dstPrefix];

  // Paths outside of a repository may be absolute; "a" and "b" then take the place of the root.
  const label = (prefix: BStr, name: BStr): BStr => prefixed(prefix, name.replace(/^\//, ""), high);

  const said = (p.remarks ?? []).map((r) => `remerge ${r}`);
  if (p.status === "U") {
    const [a, b] = [label(preA, nameA), label(preB, nameB)];
    for (const l of [`diff --git ${a} ${b}`, ...said]) painter.meta(l);
    return false;
  }

  if (opts.submodule !== "short" && (one.mode === 0 || kindOf(one) === S_IFGITLINK) && (two.mode === 0 || kindOf(two) === S_IFGITLINK)) {
    return showSubmoduleChange(p, opts, cx, painter);
  }

  const idA = sideId(one, repo, cx);
  const idB = sideId(two, repo, cx);
  const convA = opts.textconv ? drivers.converter(one) : null;
  const convB = opts.textconv ? drivers.converter(two) : null;
  const binary = !opts.text && ((!convA && drivers.isBinary(one, repo, cx)) || (!convB && drivers.isBinary(two, repo, cx)));

  // ---- header
  const modes: BStr[] = [];
  const renamed = p.status === "R" || p.status === "C";
  const facts: BStr[] = [];
  let must = false;
  if (one.mode === 0) {
    modes.push(`new file mode ${modeStr(two.mode)}`);
    must = true;
  } else if (two.mode === 0) {
    modes.push(`deleted file mode ${modeStr(one.mode)}`);
    must = true;
  } else if (one.mode !== two.mode) {
    modes.push(`old mode ${modeStr(one.mode)}`, `new mode ${modeStr(two.mode)}`);
    must = true;
  }
  const pct = Math.floor((p.score * 100) / 60000);
  if (renamed) {
    const verb = p.status === "R" ? "rename" : "copy";
    facts.push(`similarity index ${pct}%`, `${verb} from ${prefixed("", nameA, high)}`, `${verb} to ${prefixed("", nameB, high)}`);
    must = true;
  } else if (p.rewrite) {
    facts.push(`dissimilarity index ${pct}%`);
    must = true;
  }
  if (said.length) {
    facts.push(...said);
    must = true;
  }
  if (idA !== idB) {
    let len = opts.fullIndex ? idA.length : opts.abbrev;
    if (opts.binary && ((one.mode !== 0 && drivers.isBinary(one, repo, cx)) || (two.mode !== 0 && drivers.isBinary(two, repo, cx)))) len = idA.length;
    facts.push(`index ${abbreviate(idA, opts, len)}..${abbreviate(idB, opts, len)}${one.mode === two.mode ? ` ${modeStr(one.mode)}` : ""}`);
  }
  if (ext) return externalDiff(ext, facts, p, opts, cx, st);

  const labelA = label(preA, one.mode ? nameA : nameB);
  const labelB = label(preB, two.mode ? nameB : nameA);
  let headed = false;
  const header = (): void => {
    if (headed) return;
    headed = true;
    painter.meta(`diff --git ${labelA} ${labelB}`);
    for (const h of [...modes, ...facts]) painter.meta(h);
  };
  const sideA = one.mode ? labelA : "/dev/null";
  const sideB = two.mode ? labelB : "/dev/null";

  if (opts.irreversibleDelete && two.mode === 0) {
    header();
    return true;
  }
  if (binary) {
    const equal = sideSize(one, repo, cx) === sideSize(two, repo, cx) && bytesEqual(sideBytes(one, repo, cx), sideBytes(two, repo, cx));
    if (equal || sameContent(one, two, repo, cx)) {
      if (must) header();
      return must;
    }
    header();
    const ctx = repo?.ctx ?? cx.ctx;
    if (opts.binary && ctx) painter.raw(binaryPatch(ctx, sideBytes(one, repo, cx), sideBytes(two, repo, cx), repo?.config.int("core.compression") ?? 1));
    else painter.raw(`Binary files ${sideA} and ${sideB} differ\n`);
    return true;
  }

  // ---- text
  const before = convA ? convertedText(one, convA, opts, cx) : bin(sideBytes(one, repo, cx));
  const after = convB ? convertedText(two, convB, opts, cx) : bin(sideBytes(two, repo, cx));
  if (must) header();
  if (p.rewrite) {
    // These two lines ignore -R.
    showRewrite(before, after, prefixed(opts.srcPrefix, nameA, high), prefixed(opts.dstPrefix, nameB, high), opts, painter, drivers, p);
    return true;
  }
  if (before === after) return must;
  const own = drivers.forPath(one.path);
  const other = drivers.forPath(two.path);
  const driver = { ...own, func: cx.nested?.func ?? own.func ?? other.func };
  const t = compareText(before, after, opts, one.mode ? own : other);
  const context = contextFromEnv(repo?.ctx ?? cx.ctx) ?? opts.context;
  const hunks = p.lines
    ? cutHunks(hunksOf(t, opts, driver, p.lines.reduce((n, r) => Math.max(n, r.to - r.from), context)), p.lines, opts.reverse)
    : hunksOf(t, opts, driver, context);
  if (hunks.length === 0) return must;
  const words = opts.wordDiff === "none" ? undefined : wordsFor(opts, own, other);
  header();
  painter.meta(`--- ${sideA}`, nameA.includes(" ") && one.mode !== 0);
  painter.meta(`+++ ${sideB}`, nameB.includes(" ") && two.mode !== 0);
  const rule = drivers.wsRule(repo, p);
  if (words !== undefined) showWords(t, hunks, opts, painter, words);
  else showHunks(t, hunks, painter, rule);
  return true;
}

/** GIT_DIFF_OPTS may set the number of context lines. */
function contextFromEnv(ctx: Context | undefined): number | null {
  const m = /^(?:--unified=|-u)[ \t]*(\d*)/.exec(ctx?.env["GIT_DIFF_OPTS"] ?? "");
  return m && Number(m[1]);
}

type Rule = ReturnType<DriverSet["wsRule"]>;

/** Walk over the lines of a hunk. */
export function eachLine(h: Hunk, f: (kind: "context" | "old" | "new", index: number) => void): void {
  let b = h.b0;
  for (const c of h.changes) {
    for (; b < c.b; b++) f("context", b);
    for (let i = 0; i < c.aLen; i++) f("old", c.a + i);
    for (let i = 0; i < c.bLen; i++) f("new", c.b + i);
    b = c.b + c.bLen;
  }
  for (; b < h.b1; b++) f("context", b);
}

function showHunks(t: TextDiff, hunks: readonly Hunk[], painter: Painter, rule: Rule): void {
  const atEof = eofMarker(t.a, t.b, rule);
  for (const h of hunks) {
    painter.put({ kind: "hunk", range: hunkRange(h), func: h.func });
    let seen = h.a1 === h.a0 ? h.a0 - 1 : h.a0;
    eachLine(h, (kind, i) => {
      const text = kind === "old" ? t.a[i]! : t.b[i]!;
      if (kind !== "new") seen++;
      painter.put({ kind, text, rule, atEof: kind === "new" && atEof(seen + 1, i, text) });
    });
  }
}

/** Tells whether an added line belongs to new blank lines at the end of the file. */
function eofMarker(a: readonly BStr[], b: readonly BStr[], rule: Rule): (old: number, index: number, text: BStr) => boolean {
  const start = rule.blankAtEof ? blankAtEof(a, b) : null;
  return (old, index, text) => start !== null && old >= start.before && index + 2 >= start.now && isBlankLine(text);
}

/** What counts as a word: the option, the language of the file, or the setting. */
function wordsFor(opts: DiffOptions, own: DiffDriver, other: DiffDriver): Splitter {
  const set = opts.wordRegex === null ? null : wordPattern(opts.wordRegex, opts.utf8);
  return (opts.wordRegexSet ? set : (own.words ?? other.words ?? set)) ?? byBlanks;
}

function showWords(t: TextDiff, hunks: readonly Hunk[], opts: DiffOptions, painter: Painter, words: Splitter): void {
  for (const h of hunks) {
    painter.put({ kind: "hunk", range: hunkRange(h), func: h.func });
    const w = new WordDiff((s) => painter.out.write(s), opts, painter.colors, words, { algorithm: "myers", anchors: [], indentHeuristic: false });
    eachLine(h, (kind, i) => {
      if (kind === "old") w.removed(t.a[i]!);
      else if (kind === "new") w.added(t.b[i]!);
      else w.context(t.b[i]!);
    });
    w.flush();
  }
}

/** Everything old out, everything new in. */
function showRewrite(before: BStr, after: BStr, sideA: BStr, sideB: BStr, opts: DiffOptions, painter: Painter, drivers: DriverSet, p: DiffPair): void {
  const a = splitLines(before);
  const b = splitLines(after);
  const range = (n: number): string => (n === 0 ? "0,0" : n === 1 ? "1" : `1,${n}`);
  painter.meta(`--- ${sideA}${sideA.includes(" ") ? "\t" : ""}`);
  painter.meta(`+++ ${sideB}${sideB.includes(" ") ? "\t" : ""}`);
  const rule = drivers.wsRule(opts.repo, p);
  const atEof = eofMarker(a, b, rule);
  painter.put({ kind: "hunk", range: `@@ -${opts.irreversibleDelete ? "?,?" : range(a.length)} +${range(b.length)} @@`, func: "" });
  if (!opts.irreversibleDelete) for (const text of a) painter.put({ kind: "old", text, rule });
  b.forEach((text, i) => painter.put({ kind: "new", text, rule, atEof: atEof(a.length + 1, i, text) }));
}
