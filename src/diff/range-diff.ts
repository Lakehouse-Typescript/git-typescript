import { runGit } from "../cli/nested.js";
import type { Repository } from "../repository.js";
import { expandFormat } from "../revision/pretty.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { Oid } from "../objects/hash.js";
import { Assignment } from "../util/assignment.js";
import { splitLines, unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { humanBytes } from "../util/human.js";
import { unquoteC } from "../util/quote.js";
import { diffColors } from "./colors.js";
import { funcMatcher } from "./driver.js";
import { makeHunks } from "./hunks.js";
import type { DiffOptions } from "./options.js";
import type { ShowContext } from "./output.js";
import { abbreviate } from "./patch.js";
import { runDiff } from "./run.js";
import type { DiffPair, DiffSide } from "./types.js";
import { diffLines } from "./xdiff.js";

/** Comparing two versions of a series of patches. */

export interface RangeDiffOptions {
  /** Percentage of its size that a patch without partner costs. */
  creationFactor: number;
  dualColor: boolean;
  leftOnly: boolean;
  rightOnly: boolean;
  /** Bytes the table of costs may take. */
  maxMemory: number;
  /** Look at merges too. */
  merges: boolean;
  /** Goes to the log that lists the patches. */
  log: readonly BStr[];
  /** How the difference between two patches is shown. */
  diff: DiffOptions;
}

export const DEFAULT_MEMORY = 4 * 1024 ** 3;

interface Patch {
  oid: Oid;
  /** Everything that is compared: author, message and changes. */
  text: BStr;
  /** Only the changes, as lines; everything if there are none. */
  lines: BStr[];
  key: BStr;
  size: number;
  /** Its partner in the other series, or -1. */
  match: number;
}

const FORBIDDEN = 1 << 30;

/** Whether a revision argument both adds and takes away commits. */
export function isRange(repo: Repository, arg: BStr): boolean {
  const { include, exclude } = RevisionQuery.parse(repo, [arg, "--"]);
  const without = new Set(exclude.map((it) => it.oid));
  return exclude.length > 0 && include.some((it) => !without.has(it.oid));
}

export async function showRangeDiff(repo: Repository, ranges: readonly [BStr, BStr], o: RangeDiffOptions, cx: ShowContext): Promise<void> {
  const before = await patchesOf(repo, ranges[0], o);
  const after = await patchesOf(repo, ranges[1], o);
  matchEqual(before, after);
  matchSimilar(before, after, o);
  new Report(repo, before, after, o, cx).write();
}

/** The patches of a range in the form in which they are compared. */
async function patchesOf(repo: Repository, range: BStr, o: RangeDiffOptions): Promise<Patch[]> {
  const { ctx } = repo;
  const { status, stdout } = await runGit(ctx, [
    "log", "--no-color", "-p", "--reverse", "--date-order", "--decorate=no", "--no-prefix", "--submodule=short",
    "--output-indicator-new=>", "--output-indicator-old=<", "--output-indicator-context=#",
    "--no-abbrev-commit", "--pretty=medium", "--show-notes-by-default", ...(o.merges ? [] : ["--no-merges"]), range, ...o.log,
  ]);
  if (status !== 0) {
    ctx.error(`could not parse log for '${range}'`);
    throw new ExitError(255);
  }
  return readLog(stdout);
}

const HEADERS = /^(?:index|---|\+\+\+|old mode|new mode|new file mode|deleted file mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to) /;
const SIGNS: Record<string, string> = { ">": "+", "<": "-", "#": " " };

function readLog(log: BStr): Patch[] {
  const list: Patch[] = [];
  let text = "";
  let start = -1;
  let size = 0;
  let oid = "";
  const close = (): void => {
    if (oid === "") return;
    const changes = start < 0 ? text : text.slice(start);
    list.push({ oid, text, lines: splitLines(changes), key: changes, size, match: -1 });
  };
  const lines = splitLines(log);
  let inMessage = true;
  let path = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\n$/, "");
    const commit = /^commit ([0-9a-f]+)/.exec(line);
    if (commit) {
      close();
      oid = commit[1]!;
      text = "";
      start = -1;
      size = 0;
      inMessage = true;
    } else if (line.startsWith("diff --git ")) {
      inMessage = false;
      text += "\n";
      if (start < 0) start = text.length;
      let end = i + 1;
      while (HEADERS.test(lines[end] ?? "")) end++;
      const head = fileHeader(lines.slice(i, end));
      path = head.path;
      text += ` ## ${head.title} ##\n`;
      size++;
      i = end - 1;
    } else if (inMessage) {
      if (line.startsWith("Author: ")) text += ` ## Metadata ##\n${line}\n\n ## Commit message ##\n`;
      else if (/^Notes(?: \(.*\))?:$/.test(line)) text += `\n\n ## ${line.slice(0, -1)} ##\n`;
      else if (line.startsWith("    ")) text += line.replace(/[ \t\n\r]+$/, "") + "\n";
    } else if (line !== "") {
      const hunk = /^@@ .*? @@ ?(.*)$/.exec(line);
      const sign = SIGNS[line[0]!];
      if (hunk) text += hunk[1] === "" ? "@@\n" : `@@ ${path}: ${hunk[1]}\n`;
      else text += (sign === undefined ? " " + line : sign + line.slice(1)) + "\n";
      size++;
    }
  }
  close();
  return list;
}

const unquoted = (name: BStr): BStr => unquoteC(name)?.value ?? name;

/** What the title of a file says, taken from the lines above its first hunk. */
function fileHeader(lines: readonly BStr[]): { title: BStr; path: BStr } {
  const value = (name: string): BStr | null => {
    const l = lines.find((x) => x.startsWith(name + " "));
    return l === undefined ? null : unquoted(l.slice(name.length + 1).replace(/\n$/, ""));
  };
  const names = lines[0]!.slice("diff --git ".length).replace(/\n$/, "");
  // Without a rename both halves are the same.
  const path = value("rename to") ?? value("copy to") ?? unquoted(names.slice(0, (names.length - 1) / 2));
  const from = value("rename from");
  let title = from === null ? path : `${from} => ${path}`;
  if (value("new file mode") !== null) title += " (new)";
  else if (value("deleted file mode") !== null) title += " (deleted)";
  else if (value("old mode") !== null) title += ` (mode change ${value("old mode")} => ${value("new mode")})`;
  return { title, path };
}

/** Patches with the same changes belong together. Of several in the old series the last one goes first. */
function matchEqual(before: Patch[], after: Patch[]): void {
  const known = new Map<BStr, number[]>();
  before.forEach((p, i) => {
    const l = known.get(p.key);
    if (l) l.push(i);
    else known.set(p.key, [i]);
  });
  after.forEach((p, j) => {
    const i = known.get(p.key)?.pop();
    if (i === undefined) return;
    p.match = i;
    before[i]!.match = j;
  });
}

function matchSimilar(before: Patch[], after: Patch[], o: RangeDiffOptions): void {
  const n = before.length + after.length;
  const bytes = 4 * n * n;
  if (bytes >= o.maxMemory) {
    const size = (b: number): string => `${humanBytes(b)} (${b} bytes)`;
    throw fatal(`range-diff: unable to compute the range-diff, since it exceeds the maximum memory for the cost matrix: ${size(bytes)} needed, limited to ${size(o.maxMemory)}`);
  }
  const cost = new Int32Array(n * n);
  const alone = (p: Patch | undefined): number => (!p ? 0 : p.match < 0 ? Math.trunc((p.size * o.creationFactor) / 100) : FORBIDDEN);
  // The rows and columns above the number of patches stand for "no partner".
  for (let i = 0; i < n; i++) {
    const a = before[i];
    for (let j = 0; j < n; j++) {
      const b = after[j];
      let c = 0;
      if (a && b) c = a.match === j ? 0 : a.match < 0 && b.match < 0 ? differenceSize(a.lines, b.lines) : FORBIDDEN;
      else if (a || b) c = alone(a ?? b);
      cost[j * n + i] = c;
    }
  }
  const { rowOf } = new Assignment(n, cost);
  before.forEach((a, i) => {
    const j = rowOf[i]!;
    if (a.match >= 0 || j >= after.length) return;
    a.match = j;
    after[j]!.match = i;
  });
}

/** Number of lines that a diff of the two takes. */
function differenceSize(a: readonly BStr[], b: readonly BStr[]): number {
  const changes = diffLines(a, b, { algorithm: "myers", anchors: [], indentHeuristic: false });
  let n = 0;
  for (const h of makeHunks(a, b, changes, { context: 3, interHunk: 0, functionContext: false, func: null })) {
    n += 1 + h.a1 - h.a0;
    for (const c of h.changes) n += c.bLen;
  }
  return n;
}

/** Prints the pairs in the order of the new series; lost patches follow what came before them. */
class Report {
  private readonly width: number;
  private readonly color: boolean;
  private readonly nested = { dual: false, func: funcMatcher("^ ## (.*) ##$\n^.?@@ (.*)$", true) };

  constructor(
    private readonly repo: Repository,
    private readonly before: readonly Patch[],
    private readonly after: readonly Patch[],
    private readonly o: RangeDiffOptions,
    private readonly cx: ShowContext,
  ) {
    this.width = String(1 + Math.max(before.length, after.length)).length;
    this.color = o.diff.useColor(cx.out);
    this.nested.dual = o.dualColor && this.color;
  }

  write(): void {
    const { before, after, o } = this;
    const shown = new Set<number>();
    let i = 0;
    let j = 0;
    while (i < before.length || j < after.length) {
      if (i < before.length && (shown.has(i) || before[i]!.match < 0)) {
        if (before[i]!.match < 0 && !o.rightOnly) this.title(i, -1);
        i++;
        continue;
      }
      if (j >= after.length) break;
      const b = after[j]!;
      if (b.match < 0) {
        if (!o.leftOnly) this.title(-1, j);
      } else {
        this.title(b.match, j);
        this.compare(before[b.match]!, b);
        shown.add(b.match);
      }
      j++;
    }
  }

  private title(i: number, j: number): void {
    const { repo, o, cx } = this;
    const a = this.before[i];
    const b = this.after[j];
    const colors = diffColors(repo.config, this.color);
    const { reset } = colors;
    const id = (p: Patch): BStr => abbreviate(p.oid, o.diff, o.diff.abbrev ?? p.oid.length);
    const side = (p: Patch | undefined, at: number, other: Patch | undefined): BStr =>
      p ? `${String(at + 1).padStart(this.width)}:  ${id(p)}` : `${"-".padStart(this.width)}:  ${"-".repeat(id(other!).length)}`;
    const left = side(a, i, b);
    const right = side(b, j, a);
    const subject = expandFormat(repo, (a ?? b)!.oid, "%s");
    const tail = subject === "" ? "" : ` ${subject}`;
    const { old, new: fresh, commit } = colors;
    if (a && b && a.text !== b.text) {
      cx.out.write(`${old}${left} ${reset}${commit}!${reset}${fresh} ${right}${reset}${commit}${tail}${reset}\n`);
      return;
    }
    const [color, sign] = !b ? [old, "<"] : !a ? [fresh, ">"] : [commit, "="];
    cx.out.write(`${color}${left} ${sign} ${right}${tail}${reset}\n`);
  }

  private compare(a: Patch, b: Patch): void {
    const { o, repo, cx } = this;
    const none = repo.algo.nullOid;
    const side = (path: BStr, text: BStr): DiffSide => ({ path, mode: 0o100644, oid: none, dirty: 0, hashed: none, data: unbin(text), binary: false });
    const pair: DiffPair = { one: side("a", a.text), two: side("b", b.text), status: "M", score: 0 };
    runDiff([pair], o.diff, { ...cx, nested: this.nested });
  }
}
