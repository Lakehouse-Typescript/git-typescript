import type { Invocation } from "../cli/command.js";
import type { Options } from "../cli/options.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { autoColor, colorWhen, type ColorWhen } from "../util/color.js";
import { fatal } from "../util/errors.js";
import type { RefFilter } from "./filter.js";
import { commitBehind } from "./item.js";
import type { Track } from "./tracking.js";

/** What for-each-ref, branch and tag collect from the command line. */
export interface ListRequest {
  filter: RefFilter;
  sort: BStr[];
  format: BStr | null;
  omitEmpty: boolean;
  /** undefined when neither the command line nor the configuration says. */
  color: ColorWhen | undefined;
}

export const newRequest = (): ListRequest => ({ filter: {}, sort: [], format: null, omitEmpty: false, color: undefined });

const push = <T>(list: T[] | undefined, x: T): T[] => (list ? (list.push(x), list) : [x]);

export function containsOption(p: Options, c: Invocation, f: RefFilter, what: string, no: string, aliases = false): void {
  const add = (key: "contains" | "noContains") => (v: BStr | null): void => {
    const oid = revisions(c.repo).find(v!)?.oid;
    if (oid === undefined) throw p.fail(`malformed object name ${v}`);
    const commit = commitBehind(c.repo, oid);
    if (commit === null) throw p.fail(`no such commit ${v}`);
    f[key] = push(f[key], commit);
  };
  p.str("contains", "commit", what, add("contains"), { noNeg: true, whenLast: "HEAD" });
  p.str("no-contains", "commit", no, add("noContains"), { noNeg: true, whenLast: "HEAD" });
  if (!aliases) return;
  p.str("with", "commit", what, add("contains"), { noNeg: true, whenLast: "HEAD", hidden: true });
  p.str("without", "commit", no, add("noContains"), { noNeg: true, whenLast: "HEAD", hidden: true });
}

export function mergedOption(p: Options, c: Invocation, f: RefFilter, what: string, no: string): void {
  const add = (key: "merged" | "noMerged") => (v: BStr | null): void => {
    const oid = revisions(c.repo).find(v!)?.oid;
    if (oid === undefined) throw fatal(`malformed object name ${v}`, "REVISION_NOT_FOUND");
    const commit = commitBehind(c.repo, oid);
    if (commit === null) throw p.fail(`option \`${key === "merged" ? "merged" : "no-merged"}' must point to a commit`);
    f[key] = push(f[key], commit);
  };
  p.str("merged", "commit", what, add("merged"), { noNeg: true, whenLast: "HEAD" });
  p.str("no-merged", "commit", no, add("noMerged"), { noNeg: true, whenLast: "HEAD" });
}

export function pointsAtOption(p: Options, c: Invocation, f: RefFilter, what: string, whenLast?: BStr): void {
  p.str("points-at", "object", what, (v) => {
    if (v === null) {
      f.pointsAt = [];
      return;
    }
    const oid = revisions(c.repo).find(v)?.oid;
    if (oid === undefined) throw p.fail(`malformed object name '${v}'`);
    f.pointsAt = push(f.pointsAt, oid);
  }, whenLast === undefined ? {} : { whenLast });
}

export function sortOption(p: Options, r: ListRequest): void {
  p.str("sort", "key", "field name to sort on", (v) => {
    if (v === null) r.sort = [];
    else r.sort.push(v);
  });
}

export function colorOption(p: Options, r: ListRequest, help = "respect format colors"): void {
  p.opt("color", "when", help, (v, off) => {
    const when = off ? "never" : (v ?? "always");
    if (when !== "always" && when !== "auto" && when !== "never") throw p.fail('option `color\' expects "always", "auto", or "never"');
    r.color = when;
  }, { hint: "<when>" });
}

/** Settle on color; `keys` are configuration variables in order of preference. */
export function wantsColor(repo: Repository, r: ListRequest, keys: readonly BStr[] = []): boolean {
  let when = r.color;
  if (when === undefined) {
    const e = keys.map((k) => repo.config.entry(k)).find((x) => x !== null);
    when = e ? colorWhen(e.value, e.key) : "auto";
  }
  return when === "always" || (when === "auto" && autoColor(repo.ctx, repo.config, repo.ctx.stdout));
}

export function trackOption(p: Options, set: (track: Track) => void): void {
  p.opt("t,track", "(direct|inherit)", "set branch tracking configuration", (v, off) => {
    if (off) set("never");
    else if (v === null || v === "direct") set("direct");
    else if (v === "inherit") set("inherit");
    else throw p.fail('option `--track\' expects "direct" or "inherit"');
  }, { hint: "(direct|inherit)" });
}
