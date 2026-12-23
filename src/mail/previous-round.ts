import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { DiffOptions } from "../diff/options.js";
import { showDiff } from "../diff/output.js";
import { DEFAULT_MEMORY, isRange, showRangeDiff } from "../diff/range-diff.js";
import type { DiffFormat } from "../diff/types.js";
import type { Oid } from "../objects/hash.js";
import type { WalkedCommit } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { MemoryOutput, type Output } from "../util/io.js";
import type { PatchSeries } from "./patch-series.js";

/** What changed since an earlier version of the series: --interdiff and --range-diff. */
export class PreviousRound {
  private rangeDiff: BStr | null = null;
  private readonly version: BStr;

  constructor(
    private readonly series: PatchSeries,
    private readonly head: WalkedCommit,
  ) {
    const { reroll } = series.o;
    const now = /^[ \t\n\v\f\r]*[+-]?\d+$/.test(reroll ?? "") ? Number(reroll) : 0;
    this.version = now >= 1 ? ` against v${now - 1}:` : ":";
  }

  /** Compute the range-diff. `origin` is the commit the series starts from, if there is only one. */
  async load(origin: Oid | null): Promise<void> {
    const { repo, o, diff } = this.series;
    const { creationFactor, rangeDiff: previous } = o;
    if (previous === null) return;
    const head = this.head.oid;
    let ranges: [BStr, BStr];
    if (isRange(repo, previous)) {
      if (origin === null) throw fatal("failed to infer range-diff origin of current series");
      ranges = [previous, `${origin}..${head}`];
    } else {
      if (origin === null) repo.ctx.warning(`using '${previous}' as range-diff origin of current series`);
      ranges = [`${head}..${previous}`, `${origin ?? previous}..${head}`];
    }
    const own = new DiffOptions(repo);
    own.loadUiConfig(repo.config);
    Object.assign(own, { color: diff.color, extDiff: false, abbrev: -1, linePrefix: "    " });
    own.formats.add("patch");
    const out = new MemoryOutput();
    await showRangeDiff(repo, ranges, {
      creationFactor: creationFactor ?? 999, dualColor: true, leftOnly: false, rightOnly: false, maxMemory: DEFAULT_MEMORY, merges: false, log: this.notes(), diff: own,
    }, { ...this.series.context, out });
    this.rangeDiff = out.text();
  }

  /** Which notes to compare, as options for the log. */
  private notes(): BStr[] {
    const { o, query } = this.series;
    const { notes } = query.log;
    const named = (refs: readonly BStr[]): BStr[] => refs.map((r) => `--notes=${r}`);
    if (o.rangeDiffNotes) return o.rangeDiffNotes.length ? named(o.rangeDiffNotes) : ["--no-notes"];
    if (!notes.show) return ["--no-notes"];
    return [...(notes.standard ? ["--notes"] : []), ...named(notes.refs)];
  }

  /** For the cover letter. */
  letter(out: Output): void {
    this.write(out, "", "");
  }
  /** For the only patch of a series. */
  comment(out: Output): void {
    this.write(out, "\n", "  ");
  }

  private write(out: Output, gap: BStr, indent: BStr): void {
    const { interdiff } = this.series.o;
    if (interdiff !== null) {
      out.write(`${gap}Interdiff${this.version}\n`);
      this.showInterdiff(out, interdiff, indent);
    }
    if (this.rangeDiff !== null) out.write(`${gap}Range-diff${this.version}\n${this.rangeDiff}`);
  }

  private showInterdiff(out: Output, before: Oid, indent: BStr): void {
    const { repo, diff, context } = this.series;
    const { formats, linePrefix } = diff;
    Object.assign(diff, { formats: new Set<DiffFormat>(["patch"]), linePrefix: linePrefix + indent });
    try {
      const cx = { ...context, out };
      const tree = repo.peelTo(before, "tree");
      if (tree === null) throw fatal(`unable to read tree (${before})`);
      showDiff(diffcore(diffTrees(repo, tree, this.head.tree, diff), diff, cx), diff, cx);
    } finally {
      Object.assign(diff, { formats, linePrefix });
    }
  }
}
