import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { dropCommit, fixupCommit, rewordCommit, splitCommit, squashCommits } from "../sequencer/history.js";
import { HistoryError, type RewriteOptions } from "../sequencer/rewrite.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const COMMON = "[--dry-run] [--update-refs=(branches|head)]";
const EMPTY = "[--empty=(drop|keep|abort)]";
const SIGN = "[--[no-]gpg-sign[=<key-id>]]";
const USAGE = {
  drop: `git history drop <commit> ${COMMON} ${EMPTY} ${SIGN}`,
  fixup: `git history fixup <commit> ${COMMON} [--reedit-message] ${EMPTY} ${SIGN}`,
  reword: `git history reword <commit> ${COMMON} ${SIGN}`,
  split: `git history split <commit> ${COMMON} ${SIGN} [--] [<pathspec>...]`,
  squash: `git history squash ${COMMON} [--[no-]edit] ${SIGN} <revision-range>`,
};

type Action = keyof typeof USAGE;

interface Request extends RewriteOptions {
  reedit: boolean;
  edit: boolean;
  args: BStr[];
}

function readRequest({ ctx, repo }: Invocation, action: Action, args: readonly BStr[]): Request {
  const r: Request = { refs: "branches", dryRun: false, sign: false, empty: "drop", reedit: false, edit: true, args: [] };
  let sign: BStr | false | null = null;
  const p = new Options(ctx, [USAGE[action]]);
  const about = action === "split" ? "control ref update behavior" : "control which refs should be updated";
  p.call("update-refs", "(branches|head)", about, (v) => {
    if (v !== "branches" && v !== "head") throw p.fail("update-refs expects one of 'branches' or 'head'");
    r.refs = v;
  }, { noNeg: true });
  p.bool("n,dry-run", "perform a dry-run without updating any refs", (v) => (r.dryRun = v));
  if (action === "fixup") p.bool("reedit-message", "open an editor to modify the commit message", (v) => (r.reedit = v));
  if (action === "fixup" || action === "drop") {
    p.call("empty", "(drop|keep|abort)", `how to handle ${action === "fixup" ? "commits" : "descendants"} that become empty`, (v) => {
      if (v !== "drop" && v !== "keep" && v !== "abort") throw fatal(`unrecognized '--empty=' action '${v}'; valid values are "drop", "keep", and "abort".`);
      r.empty = v;
    }, { noNeg: true });
  }
  if (action === "squash") p.bool("e,edit", "edit the commit message", (v) => (r.edit = v));
  p.opt("S,gpg-sign", "key-id", "GPG-sign rewritten commits", (v, off) => (sign = off ? false : (v ?? "")));
  r.args = p.parse(args, action === "squash" ? { keepUnknown: true } : {});
  const always = repo.config.bool("commit.gpgsign", false);
  r.sign = sign ?? (always ? "" : false);
  return r;
}

async function perform(c: Invocation, action: Action, args: readonly BStr[]): Promise<void> {
  const { repo } = c;
  const r = readRequest(c, action, args);
  const [first, ...rest] = r.args;
  if (action === "squash") {
    if (first === undefined) throw new HistoryError("command expects a revision range");
    return squashCommits(repo, r.args, r);
  }
  if (action === "split") {
    if (first === undefined) throw new HistoryError("command expects a committish");
    return splitCommit(repo, first, rest, r);
  }
  if (first === undefined || rest.length) throw new HistoryError("command expects a single revision");
  if (action === "drop") return dropCommit(repo, first, r);
  return action === "fixup" ? fixupCommit(repo, first, r) : rewordCommit(repo, first, r);
}

export async function history(c: Invocation): Promise<number> {
  const { ctx } = c;
  let action: Action | null = null;
  const p = new Options(ctx, Object.values(USAGE));
  for (const name of Object.keys(USAGE) as Action[]) p.sub(name, () => (action = name));
  const args = p.parse(c.args);
  try {
    await perform(c, action!, args);
  } catch (e) {
    if (!(e instanceof HistoryError)) throw e;
    ctx.error(e.message);
    if (e.advice !== null) ctx.hint(e.advice);
    return e.exitCode;
  }
  return 0;
}
