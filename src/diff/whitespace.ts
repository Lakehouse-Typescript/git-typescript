import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Attributes, AttrValue } from "../worktree/attributes.js";

/** Whitespace problems, as set by core.whitespace and the whitespace attribute. */
export interface WsRule {
  blankAtEol: boolean;
  spaceBeforeTab: boolean;
  indentWithNonTab: boolean;
  tabInIndent: boolean;
  blankAtEof: boolean;
  crAtEol: boolean;
  incompleteLine: boolean;
  tabWidth: number;
}
type Problem = Exclude<keyof WsRule, "tabWidth">;

export const DEFAULT_WS: WsRule = {
  blankAtEol: true, spaceBeforeTab: true, indentWithNonTab: false, tabInIndent: false,
  blankAtEof: true, crAtEol: false, incompleteLine: false, tabWidth: 8,
};
const NAMES: [string, Problem[]][] = [
  ["trailing-space", ["blankAtEol", "blankAtEof"]],
  ["space-before-tab", ["spaceBeforeTab"]],
  ["indent-with-non-tab", ["indentWithNonTab"]],
  ["cr-at-eol", ["crAtEol"]],
  ["blank-at-eol", ["blankAtEol"]],
  ["blank-at-eof", ["blankAtEof"]],
  ["tab-in-indent", ["tabInIndent"]],
  ["incomplete-line", ["incompleteLine"]],
];

export function parseWsRule(spec: BStr, warn: (m: string) => void): WsRule {
  const r = { ...DEFAULT_WS };
  for (const w0 of spec.split(",")) {
    let w = w0.replace(/^[ \t\n\r\v\f]+/, "").replace(/[ \t\n\r\v\f]+$/, "");
    const off = w[0] === "-";
    if (off) w = w.slice(1);
    if (w === "") continue;
    if (w.startsWith("tabwidth=")) {
      const n = parseInt(w.slice(9), 10) || 0;
      if (n > 0 && n < 64) r.tabWidth = n;
      else warn(`tabwidth ${w.slice(9)} out of range`);
      continue;
    }
    const known = NAMES.find(([n]) => n.startsWith(w));
    if (known) for (const k of known[1]) r[k] = !off;
  }
  if (r.tabInIndent && r.indentWithNonTab) throw fatal("cannot enforce both tab-in-indent and indent-with-non-tab");
  return r;
}

const configured = new WeakMap<object, WsRule>();
export function configuredWsRule(repo: Repository | null): WsRule {
  if (!repo) return DEFAULT_WS;
  const { config } = repo;
  let r = configured.get(config);
  if (!r) {
    const v = config.get("core.whitespace");
    configured.set(config, (r = v === null ? DEFAULT_WS : parseWsRule(v, (m) => repo.ctx.warning(m))));
  }
  return r;
}

/** Rule for one path. */
export function wsRuleFor(repo: Repository | null, attributes: Attributes | null, path: BStr): WsRule {
  const base = configuredWsRule(repo);
  const v: AttrValue | undefined = attributes?.get(path, "whitespace");
  if (v === undefined) return base;
  if (v === true) {
    return { blankAtEol: true, spaceBeforeTab: true, indentWithNonTab: true, tabInIndent: false, blankAtEof: true, crAtEol: false, incompleteLine: true, tabWidth: base.tabWidth };
  }
  if (v === false) return { ...DEFAULT_WS, blankAtEol: false, spaceBeforeTab: false, blankAtEof: false, tabWidth: base.tabWidth };
  return parseWsRule(v, (m) => repo?.ctx.warning(m));
}

const isBlank = (c: string | undefined): boolean => c !== undefined && (c === " " || (c >= "\t" && c <= "\r"));
export const isBlankLine = (l: BStr): boolean => /^[\t-\r ]*$/.test(l);

export type WsError = Set<Problem>;
export interface WsPart {
  text: BStr;
  /** plain: printed without any color. bad: the problem itself. */
  kind: "text" | "plain" | "bad";
}

/** Look for problems in one line (with its newline). `parts`, when given, receives the line cut up for highlighting. */
export function checkWs(line: BStr, rule: WsRule, parts?: WsPart[]): WsError {
  const found: WsError = new Set();
  let end = line.length;
  let newline = "";
  let cr = "";
  if (line.endsWith("\n")) {
    newline = "\n";
    end--;
  }
  if (rule.crAtEol && end > 0 && line[end - 1] === "\r") {
    cr = "\r";
    end--;
  }
  let trail = end;
  if (rule.blankAtEol) {
    while (trail > 0 && isBlank(line[trail - 1])) trail--;
    if (trail < end) found.add("blankAtEol");
  }
  if (rule.incompleteLine && newline === "") found.add("incompleteLine");

  let done = 0;
  let i = 0;
  const put = (from: number, to: number, kind: WsPart["kind"]): void => {
    if (parts && to > from) parts.push({ text: line.slice(from, to), kind });
  };
  for (; i < trail; i++) {
    if (line[i] === " ") continue;
    if (line[i] !== "\t") break;
    if (rule.spaceBeforeTab && done < i) {
      found.add("spaceBeforeTab");
      put(done, i, "bad");
      put(i, i + 1, "plain");
    } else if (rule.tabInIndent) {
      found.add("tabInIndent");
      put(done, i, "plain");
      put(i, i + 1, "bad");
    } else put(done, i + 1, "plain");
    done = i + 1;
  }
  if (rule.indentWithNonTab && i - done >= rule.tabWidth) {
    put(done, i, "bad");
    found.add("indentWithNonTab");
    done = i;
  }
  if (parts) {
    put(done, trail, "text");
    put(Math.max(done, trail), end, "bad");
    if (cr) parts.push({ text: cr, kind: "plain" });
    if (newline) parts.push({ text: newline, kind: "plain" });
  }
  return found;
}

/** The list of problems the way --check and apply word it. */
export function describeWs(e: WsError, incomplete = false): string {
  const out: string[] = [];
  const eol = e.has("blankAtEol");
  if (eol && e.has("blankAtEof")) out.push("trailing whitespace");
  else {
    if (eol) out.push("trailing whitespace");
    if (e.has("blankAtEof")) out.push("new blank line at EOF");
  }
  if (e.has("spaceBeforeTab")) out.push("space before tab in indent");
  if (e.has("indentWithNonTab")) out.push("indent with spaces");
  if (e.has("tabInIndent")) out.push("tab in indent");
  if (e.has("incompleteLine") || incomplete) out.push("no newline at the end of file");
  return out.join(", ");
}

/** Where the blank lines at the end start on both sides (1-based), when there are more of them than before. */
export function blankAtEof(before: readonly BStr[], now: readonly BStr[]): { before: number; now: number } | null {
  const count = (l: readonly BStr[]): number => {
    let last = -1;
    for (const s of l) last += s.length;
    let n = 0;
    // The very first bytes of a file never count.
    while (n < l.length && last >= 2 && isBlankLine(l[l.length - 1 - n]!)) last -= l[l.length - ++n]!.length;
    return n;
  };
  const had = count(before);
  const have = count(now);
  return have > had ? { before: before.length - had + 1, now: now.length - have + 1 } : null;
}
