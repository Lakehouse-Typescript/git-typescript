import { badVariable, missingValue, parseBool, type Config } from "../config/config.js";
import { algorithmName, parseScore } from "../diff/options.js";
import type { Repository } from "../repository.js";
import { fatal } from "../util/errors.js";
import type { BStr } from "../util/bytes.js";
import type { TreeMergeOptions } from "./ort.js";

/** What configuration says about merges, before -X options. `plumbing`: for commands that scripts rely on. */
export function mergeOptions(repo: Repository, labels: TreeMergeOptions["labels"], plumbing = false): TreeMergeOptions {
  const { config } = repo;
  const xdiff: NonNullable<TreeMergeOptions["xdiff"]> = { algorithm: "histogram" };
  const o: TreeMergeOptions = { labels, xdiff };
  const alg = plumbing ? null : config.get("diff.algorithm");
  if (alg !== null) {
    const a = algorithmName(alg);
    if (!a) throw fatal(`unknown value for config 'diff.algorithm': ${alg}`, "CONFIG_INVALID");
    xdiff.algorithm = a;
  }
  mergeVerbosity(repo);
  o.style = conflictStyle(config);
  const limit = config.int("merge.renamelimit") ?? config.int("diff.renamelimit");
  if (limit !== null && limit >= 0) o.renameLimit = limit;
  for (const k of ["merge.renames", "diff.renames"]) {
    const e = config.entry(k);
    if (!e) continue;
    o.detectRenames = /^cop(y|ies)$/i.test(e.value ?? "") || config.bool(k, true);
    break;
  }
  const dirs = config.entry("merge.directoryrenames");
  if (dirs) o.directoryRenames = ({ true: "apply", false: "none", null: "conflict" } as const)[`${dirs.value === null ? true : parseBool(dirs.value)}`];
  o.renormalize = config.bool("merge.renormalize", false);
  return o;
}

export function conflictStyle(config: Config): "merge" | "diff3" | "zdiff3" {
  const e = config.entry("merge.conflictstyle");
  if (!e) return "merge";
  if (e.value === null) throw missingValue(e);
  if (e.value !== "merge" && e.value !== "diff3" && e.value !== "zdiff3") throw badVariable(e, `unknown style '${e.value}' given for 'merge.conflictstyle'`);
  return e.value;
}

/** Apply one -X option; false when it is unknown. */
export function strategyOption(o: TreeMergeOptions, s: BStr): boolean {
  const x = (o.xdiff ??= {});
  const eq = s.indexOf("=");
  const [name, value] = eq < 0 ? [s, null] : [s.slice(0, eq), s.slice(eq + 1)];
  if (value === null) {
    switch (name) {
      case "ours": o.favor = "ours"; return true;
      case "theirs": o.favor = "theirs"; return true;
      case "subtree": o.subtree = ""; return true;
      case "patience": x.algorithm = "patience"; return true;
      case "histogram": x.algorithm = "histogram"; return true;
      case "ignore-space-change": x.change = true; return true;
      case "ignore-all-space": x.all = true; return true;
      case "ignore-space-at-eol": x.atEol = true; return true;
      case "ignore-cr-at-eol": x.crAtEol = true; return true;
      case "renormalize": o.renormalize = true; return true;
      case "no-renormalize": o.renormalize = false; return true;
      case "no-renames": o.detectRenames = false; return true;
      case "find-renames": o.detectRenames = true; o.renameScore = undefined; return true;
      default: return false;
    }
  }
  if (name === "subtree") {
    o.subtree = value;
    return true;
  }
  if (name === "diff-algorithm") {
    const a = algorithmName(value);
    if (!a) return false;
    x.algorithm = a;
    return true;
  }
  if (name === "find-renames" || name === "rename-threshold") {
    const score = parseScore(value);
    if (score === null) return false;
    o.renameScore = score || undefined;
    o.detectRenames = true;
    return true;
  }
  return false;
}

/** Apply -X options in order, failing on unknown ones. */
export function strategyOptions(o: TreeMergeOptions, list: readonly BStr[]): void {
  for (const s of list) if (!strategyOption(o, s)) throw fatal(`unknown strategy option: -X${s}`, "INVALID_ARGUMENT");
}

/** merge.verbosity and GIT_MERGE_VERBOSITY: 0 is quiet, 2 the default. */
export function mergeVerbosity(repo: Repository): number {
  const env = repo.ctx.env["GIT_MERGE_VERBOSITY"];
  return env !== undefined && env !== "" ? parseInt(env, 10) || 0 : (repo.config.int("merge.verbosity") ?? 2);
}
