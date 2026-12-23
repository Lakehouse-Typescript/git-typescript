import type { Options } from "../cli/options.js";
import { fatal } from "../util/errors.js";

/** Choosing hunks interactively, for `add -p`, `checkout -p`, `reset -p`, `stash -p` and `commit -p`. */

/** The options that go with --patch. */
export class PatchOptions {
  context: number | null = null;
  interHunk: number | null = null;
  autoAdvance = true;

  declareAdvance(o: Options): Options {
    return o.bool("auto-advance", "auto advance to the next file when selecting hunks interactively", (v) => (this.autoAdvance = v));
  }
  declareContext(o: Options): Options {
    return o
      .int("U,unified", "n", "generate diffs with <n> lines context", (v) => (this.context = v), { noNeg: true })
      .int("inter-hunk-context", "n", "show context between diff hunks up to the specified number of lines", (v) => (this.interHunk = v), { noNeg: true });
  }
  /** Refuse them when nothing is selected by hunks. */
  check(patch: boolean, name = "--patch"): void {
    if (patch) return;
    if (this.context !== null) throw fatal(`the option '--unified' requires '${name}'`);
    if (this.interHunk !== null) throw fatal(`the option '--inter-hunk-context' requires '${name}'`);
    if (!this.autoAdvance) throw fatal(`the option '--no-auto-advance' requires '${name}'`);
  }
}
