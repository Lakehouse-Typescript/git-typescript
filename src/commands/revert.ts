import type { Invocation } from "../cli/command.js";
import { isUsageRequest, Options } from "../cli/options.js";
import { warnAutoComment } from "../commit/comment.js";
import { cleanupMode } from "../commit/message.js";
import { checkDiffConfig } from "../diff/config.js";
import { PickOptions } from "../sequencer/options.js";
import { configuredCleanup } from "../sequencer/message.js";
import type { PickKind } from "../sequencer/pick.js";
import { Sequence, type ResumeMode } from "../sequencer/sequence.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const HOW = "(--continue | --skip | --abort | --quit)";
const USAGE: Record<PickKind, string[]> = {
  pick: ["git cherry-pick [--edit] [-n] [-m <parent-number>] [-s] [-x] [--ff]\n                [-S[<keyid>]] <commit>...", `git cherry-pick ${HOW}`],
  revert: ["git revert [--[no-]edit] [-n] [-m <parent-number>] [-s] [-S[<keyid>]] <commit>...", `git revert ${HOW}`],
};

type Empty = "stop" | "drop" | "keep";

function declare(c: Invocation, kind: PickKind, o: PickOptions, x: { mode: ResumeMode | null; empty: Empty | null }): Options {
  const p = new Options(c.ctx, USAGE[kind]);
  const mode = (m: ResumeMode, help: string): void => void p.mode(m, help, () => (x.mode = m));
  mode("quit", "end revert or cherry-pick sequence");
  mode("continue", "resume revert or cherry-pick sequence");
  mode("abort", "cancel revert or cherry-pick sequence");
  mode("skip", "skip current commit and continue");
  p.str("cleanup", "mode", "how to strip spaces and #comments from message", (v) => {
    if (v !== null) [o.cleanup, o.explicitCleanup] = [v, true];
  }, { hint: "<mode>" });
  p.flag("n,no-commit", "don't automatically commit", () => (o.noCommit = true));
  p.flag("commit", "opposite of --no-commit", () => (o.noCommit = false));
  p.bool("e,edit", "edit the commit message", (v) => (o.edit = v));
  p.noop("r", { hidden: true });
  p.bool("s,signoff", "add a Signed-off-by trailer", (v) => (o.signOff = v));
  p.call("m,mainline", "parent-number", "select mainline parent", (v, off) => {
    const n = off ? 0 : /^\d+$/.test(v) ? Number(v) : 0;
    if (!off && n <= 0) throw p.fail("option `mainline' expects a number greater than zero");
    o.mainline = n;
  });
  p.bool("rerere-autoupdate", "update the index with reused conflict resolution if possible", (v) => (o.rerereAutoupdate = v));
  p.str("strategy", "strategy", "merge strategy", (v) => (o.strategy = v));
  p.str("X,strategy-option", "option", "option for merge strategy", (v) => (v === null ? (o.strategyOptions = []) : o.strategyOptions.push(v)));
  p.opt("S,gpg-sign", "key-id", "GPG sign commit", (v, off) => (o.sign = off ? false : (v ?? "")));
  if (kind === "revert") {
    p.bool("reference", "use the 'reference' format to refer to commits", (v) => (o.reference = v));
    return p;
  }
  p.flag("x", "append commit name", () => (o.recordOrigin = true));
  p.bool("ff", "allow fast-forward", (v) => (o.fastForward = v));
  p.bool("allow-empty", "preserve initially empty commits", (v) => (o.allowEmpty = v));
  p.bool("allow-empty-message", "allow commits with empty messages", (v) => (o.allowEmptyMessage = v));
  p.bool("keep-redundant-commits", "deprecated: use --empty=keep instead", (v) => (o.keepRedundant = v));
  p.call("empty", "(stop|drop|keep)", "how to handle commits that become empty", (v) => {
    if (v !== "stop" && v !== "drop" && v !== "keep") throw p.fail(`invalid value for '--empty': '${v}'`);
    x.empty = v;
  }, { hint: "(stop|drop|keep)", noNeg: true });
  return p;
}

/** Options that make no sense together with `with`. */
function refuse(verb: BStr, other: BStr, list: readonly (readonly [boolean, BStr])[]): void {
  for (const [given, name] of list) if (given) throw fatal(`${verb}: ${name} cannot be used with ${other}`);
}

async function run(c: Invocation, kind: PickKind): Promise<number> {
  const { ctx, repo } = c;
  const { config } = repo;
  const o = new PickOptions();
  const x: { mode: ResumeMode | null; empty: Empty | null } = { mode: null, empty: null };
  const p = declare(c, kind, o, x);
  config.bool("commit.gpgsign");
  if (!isUsageRequest(c.args)) {
    warnAutoComment(repo);
    if (kind === "revert") o.reference = config.bool("revert.reference", false);
    o.cleanup = configuredCleanup(repo);
    o.explicitCleanup = o.cleanup !== null && o.cleanup !== "default";
  }
  const args = p.parse(c.args, { keepUnknown: true });
  const verb = kind === "pick" ? "cherry-pick" : "revert";
  if (x.empty) [o.dropRedundant, o.keepRedundant] = [x.empty === "drop", x.empty === "keep"];
  if (o.keepRedundant) o.allowEmpty = true;
  if (o.cleanup !== null) cleanupMode(o.cleanup, true);
  if (x.mode !== null) {
    refuse(verb, `--${x.mode}`, [
      [o.noCommit, "--no-commit"], [o.signOff, "--signoff"], [o.mainline > 0, "--mainline"],
      [o.strategyOptions.length > 0, "--strategy-option"], [o.recordOrigin, "-x"], [o.fastForward, "--ff"],
      [o.rerereAutoupdate === true, "--rerere-autoupdate"], [o.rerereAutoupdate === false, "--no-rerere-autoupdate"],
      [o.keepRedundant, "--keep-redundant-commits"], [x.empty !== null, "--empty"],
    ]);
    if (args.length) throw p.usageError();
    return new Sequence(repo, kind, o).resume(x.mode);
  }
  if (args.length === 0) throw p.usageError();
  checkDiffConfig(config, false);
  if (o.fastForward) refuse(verb, "--ff", [[o.signOff, "--signoff"], [o.noCommit, "--no-commit"], [o.recordOrigin, "-x"], [o.edit === true, "--edit"]]);
  if (kind === "revert" && o.edit === null && !o.noCommit && ctx.stdin.isTTY) o.edit = true;
  return new Sequence(repo, kind, o).start(args, () => p.usageError());
}

export const cherryPick = (c: Invocation): Promise<number> => run(c, "pick");
export const revert = (c: Invocation): Promise<number> => run(c, "revert");
