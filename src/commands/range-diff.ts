import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { addDiffOptions, DiffOptions } from "../diff/options.js";
import { DEFAULT_MEMORY, isRange, showRangeDiff, type RangeDiffOptions } from "../diff/range-diff.js";
import { prepareDiff } from "../diff/run.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { byteCount } from "../util/human.js";
import { ExitError } from "../util/errors.js";

export async function rangeDiff(c: Invocation): Promise<void> {
  const { ctx, repo } = c;
  const diff = new DiffOptions(repo);
  diff.loadUiConfig(repo.config);
  Object.assign(diff, { abbrev: -1, extDiff: false, statGraphWidth: 0, statNameWidth: 0 });
  const log: BStr[] = [];
  const o: RangeDiffOptions = { creationFactor: 60, dualColor: true, leftOnly: false, rightOnly: false, maxMemory: DEFAULT_MEMORY, merges: false, log, diff };
  const passed = (name: string, isMerge: boolean) => (v: BStr | null, off: boolean): void => {
    log.push(off ? `--no-${name}` : v === null ? `--${name}` : `--${name}=${v}`);
    if (isMerge) o.merges = true;
  };
  const options = new Options(ctx, [
    "git range-diff [<options>] <old-base>..<old-tip> <new-base>..<new-tip>",
    "git range-diff [<options>] <old-tip>...<new-tip>",
    "git range-diff [<options>] <base> <old-tip> <new-tip>",
  ])
    .int("creation-factor", "n", "percentage by which creation is weighted", (v) => (o.creationFactor = v))
    .bool("no-dual-color", "use simple diff colors", (v) => {
      o.dualColor = !v;
      if (!v) diff.color = "always";
    })
    .opt("notes", "notes", "passed to 'git log'", passed("notes", false))
    .call("diff-merges", "style", "passed to 'git log'", (v, off) => passed("diff-merges", true)(v, off))
    .str("max-memory", "size", "maximum memory for cost matrix (default 4G)", (v) => {
      const bytes = v === null ? DEFAULT_MEMORY : byteCount(v);
      if (bytes === null) throw options.fail(`invalid max-memory value: ${v}`);
      o.maxMemory = bytes;
    })
    .bool("remerge-diff", "passed to 'git log'", (v) => passed("remerge-diff", true)(null, !v))
    .bool("left-only", "only emit output related to the first range", (v) => (o.leftOnly = v))
    .bool("right-only", "only emit output related to the second range", (v) => (o.rightOnly = v));
  addDiffOptions(options, diff);
  const args = options.parse(c.args, { keepDashDash: true });
  if (diff.formats.size === 0) diff.formats.add("patch");
  const cx = prepareDiff(repo, diff, []);
  // Each comparison has only one file, whatever its place would be.
  Object.assign(diff, { linePrefix: "    ", skipTo: null, rotateTo: null });
  const { ranges, rest } = theRanges(repo, args, options);
  log.push(...rest);
  if (o.leftOnly && o.rightOnly) {
    ctx.error("options '--left-only' and '--right-only' cannot be used together");
    throw new ExitError(255);
  }
  c.page();
  await showRangeDiff(repo, ranges, o, cx);
}

/** Read `<range> <range>`, `<rev>...<rev>` or `<base> <rev> <rev>`; what follows them limits the paths. */
function theRanges(repo: Repository, args: readonly BStr[], options: Options): { ranges: [BStr, BStr]; rest: BStr[] } {
  const dashes = args.indexOf("--");
  const count = dashes < 0 ? args.length : dashes;
  const exact = dashes >= 0;
  const isRevision = (a: BStr): boolean => revisions(repo).find(a, { want: "committish" }) !== null;
  const [a, b, d] = args as [BStr, BStr, BStr];
  if (exact ? count === 3 : count > 2 && args.slice(0, 3).every(isRevision)) {
    const wrong = args.slice(0, 3).find((x) => !isRevision(x));
    if (wrong !== undefined) throw options.usageFatal(`not a revision: '${wrong}'`);
    return { ranges: [`${a}..${b}`, `${a}..${d}`], rest: args.slice(3) };
  }
  if (exact ? count === 2 : count > 1 && isRange(repo, a) && isRange(repo, b)) {
    const wrong = [a, b].find((x) => !isRange(repo, x));
    if (wrong !== undefined) throw options.usageFatal(`not a commit range: '${wrong}'`);
    return { ranges: [a, b], rest: args.slice(2) };
  }
  if (exact ? count === 1 : count > 0 && a.includes("...")) {
    const dots = a.indexOf("...");
    if (dots < 0) throw options.usageFatal(`not a symmetric range: '${a}'`);
    const left = a.slice(0, dots) || "HEAD";
    const right = a.slice(dots + 3) || "HEAD";
    return { ranges: [`${right}..${left}`, `${left}..${right}`], rest: args.slice(1) };
  }
  throw options.usageFatal("need two commit ranges");
}
