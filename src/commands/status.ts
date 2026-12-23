import type { Invocation } from "../cli/command.js";
import { isUsageRequest, Options } from "../cli/options.js";
import { commentPrefix } from "../commit/message.js";
import { fatal } from "../util/errors.js";
import { LongStatus } from "../worktree/status-long.js";
import { printShort, printV2 } from "../worktree/status-short.js";
import { saveRefreshed, StatusSettings } from "../worktree/status-settings.js";
import { statusPatches } from "../worktree/status-patch.js";
import { collectStatus } from "../worktree/status.js";
import { Pathspec } from "../worktree/pathspec.js";
import { WorkTree } from "../worktree/worktree.js";
import { statusSummary } from "../submodule/summary.js";

export function status(c: Invocation): number {
  const { repo, ctx } = c;
  const s = new StatusSettings(repo);
  const usage = isUsageRequest(c.args);
  if (!usage) s.load();
  const p = new Options(ctx, ["git status [<options>] [--] [<pathspec>...]"]);
  p.count("v,verbose", "be verbose", () => s.verbose, (n) => (s.verbose = n));
  p.bool("s,short", "show status concisely", (v) => s.setFormat("short", v));
  p.bool("b,branch", "show branch information", (v) => (s.branch = v));
  p.bool("show-stash", "show stash information", (v) => (s.showStash = v));
  p.bool("ahead-behind", "compute full ahead/behind values", (v) => (s.aheadBehind = v));
  s.addPorcelain(p, "machine-readable output");
  p.bool("long", "show status in long format (default)", (v) => s.setFormat("long", v));
  p.bool("z,null", "terminate entries with NUL", (v) => (s.nul = v));
  s.addUntracked(p);
  s.addIgnored(p);
  s.addIgnoreSubmodules(p);
  p.opt("column", "style", "list untracked files in columns", (v, off) => (s.columns = off ? "never" : v));
  p.bool("no-renames", "do not detect renames", (v) => (s.renames = !v));
  p.opt("M,find-renames", "n", "detect renames, optionally set similarity index", (v) => s.setScore(v), { noNeg: true });
  const setting = (key: string): boolean => !usage && repo.config.bool(key, false);
  s.showStash = setting("status.showstash");
  const shortByDefault = setting("status.short");
  const branchByDefault = setting("status.branch");
  const rest = p.parse(c.args);
  const format = s.resolveFormat(shortByDefault && !s.nul ? "short" : "long");
  if (s.untracked === "no" && s.ignored === "matching") throw fatal("Unsupported combination of ignored and untracked-files arguments");
  const pathspec = Pathspec.parse(repo, rest, { preferFull: true });
  const wt = new WorkTree(repo);
  const ix = repo.readIndex();
  wt.refresh(ix, pathspec.empty ? {} : { paths: (p) => pathspec.matches(p) });
  const result = collectStatus(repo, ix, wt, s.collectOptions(pathspec.empty ? null : pathspec));
  saveRefreshed(repo, ix, wt);

  const machine = format === "porcelain" || format === "v2";
  const look = s.look(result, ctx.stdout, {
    ...(machine || s.nul ? { aheadBehind: s.aheadBehind ?? true } : {}),
    ...(machine ? {} : { colors: s.colors(ctx.stdout) }),
    showBranch: format === "long" || (s.branch ?? (branchByDefault && !machine && !s.nul)),
    relative: s.relative && format !== "porcelain",
    prefix: s.commentPrefix ? commentPrefix(repo) : null,
    untrackedMs: result.untrackedMs,
  });
  if (format === "short" || format === "porcelain") printShort(repo, look, { nul: s.nul, porcelain: machine });
  else if (format === "v2") printV2(repo, look, ix, wt, { nul: s.nul });
  else {
    look.column = s.column();
    new LongStatus(repo, look, {
      submoduleSummary: (staged) => statusSummary(repo, look, staged),
      patches: () => statusPatches(repo, look, ix, wt),
    }).print();
  }
  return 0;
}
