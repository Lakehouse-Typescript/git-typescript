import type { BStr } from "../util/bytes.js";
import { bin, splitLines } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { posixRegExp } from "../util/regex.js";
import { sideBytes } from "./content.js";
import type { DiffContext } from "./diffcore.js";
import { DriverSet, type DiffDriver } from "./driver.js";
import type { DiffOptions } from "./options.js";
import { convertedText } from "./textconv.js";
import type { DiffPair, DiffSide } from "./types.js";
import { diffLines, type XdiffOptions } from "./xdiff.js";

/** Keep the pairs that change how often a text occurs (-S), that touch matching lines (-G), or that involve an object. */
export function pickaxe(pairs: DiffPair[], opts: DiffOptions, cx: DiffContext): DiffPair[] {
  const pick = opts.pickaxe!;
  let test: (p: DiffPair) => boolean;
  if (pick.kind === "object") {
    const want = new Set(pick.oids ?? [pick.needle]);
    test = (p) => (p.one.mode !== 0 && want.has(p.one.oid)) || (p.two.mode !== 0 && want.has(p.two.oid));
  } else {
    if (pick.needle === "") throw fatal(`-${pick.kind} requires a non-empty argument`);
    const count = counter(pick);
    const drivers = DriverSet.of(opts.repo, cx);
    const textOf = (s: DiffSide, d: DiffDriver | null): BStr => (d ? convertedText(s, d, opts, cx) : bin(sideBytes(s, opts.repo, cx)));
    test = (p) => {
      if (p.status === "U") return false;
      const { one, two } = p;
      if (one.mode === 0 && two.mode === 0) return false;
      const d1 = opts.textconv && one.mode ? drivers.converter(one) : null;
      const d2 = opts.textconv && two.mode ? drivers.converter(two) : null;
      if (d1 === d2 && one.mode && two.mode && one.oid === two.oid && !one.worktree && !two.worktree && !one.read && !two.read) return false;
      if (pick.kind === "G" && !opts.text && ((!d1 && one.mode && drivers.isBinary(one, opts.repo, cx)) || (!d2 && two.mode && drivers.isBinary(two, opts.repo, cx)))) return false;
      const a = one.mode ? textOf(one, d1) : "";
      const b = two.mode ? textOf(two, d2) : "";
      return pick.kind === "S" ? count(a) !== count(b) : touched(a, b, count, opts);
    };
  }
  if (pick.all) return pairs.some(test) ? pairs : [];
  return pairs.filter(test);
}

type Counter = (text: BStr) => number;

function counter(pick: NonNullable<DiffOptions["pickaxe"]>): Counter {
  const { needle } = pick;
  if (pick.kind === "S" && !pick.regex) {
    if (pick.ignoreCase) {
      const re = posixRegExp(needle, { fixed: true, ignoreCase: true, global: true });
      return (t) => matches(t, re);
    }
    return (t) => {
      let n = 0;
      for (let i = t.indexOf(needle); i >= 0; i = t.indexOf(needle, i + needle.length)) n++;
      return n;
    };
  }
  const re = posixRegExp(needle, { extended: true, ignoreCase: pick.ignoreCase, global: true });
  return (t) => matches(t, re);
}

function matches(t: BStr, re: RegExp): number {
  let n = 0;
  re.lastIndex = 0;
  while (re.lastIndex < t.length) {
    const m = re.exec(t);
    if (!m) break;
    n++;
    if (m[0] === "") re.lastIndex++;
  }
  return n;
}

function touched(a: BStr, b: BStr, count: Counter, opts: DiffOptions): boolean {
  if (a === "" || b === "") return count(a + b) > 0;
  const x = splitLines(a);
  const y = splitLines(b);
  for (const c of diffLines(x, y, lineOptions(opts))) {
    for (let i = 0; i < c.aLen; i++) if (count(x[c.a + i]!.replace(/\n$/, "")) > 0) return true;
    for (let i = 0; i < c.bLen; i++) if (count(y[c.b + i]!.replace(/\n$/, "")) > 0) return true;
  }
  return false;
}

/** The line comparison settings of a command, for one file. */
export function lineOptions(o: DiffOptions, driver?: DiffDriver | null): XdiffOptions {
  const own = !o.algorithmSet && driver?.algorithm ? driver.algorithm : o.algorithm;
  return {
    algorithm: own,
    anchors: o.anchors,
    indentHeuristic: o.indentHeuristic,
    all: o.wsAll,
    change: o.wsChange,
    atEol: o.wsAtEol,
    crAtEol: o.wsCrAtEol,
  };
}
