import type { Invocation } from "../cli/command.js";
import { Options, type OptTraits, type Spelled } from "../cli/options.js";
import { cleanupMode } from "../commit/message.js";
import { parseRecurse } from "../submodule/modules.js";
import { pull as pullInto, type PullOptions, type RebaseMode, readRebase } from "../transport/pull.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

/** In the order in which the other commands get to see them. */
const MERGE = [
  "stat", "log", "signoff", "squash", "commit", "edit", "cleanup", "ff", "verify", "verify-signatures", "strategy", "strategy-option", "gpg-sign",
];
const FETCH = [
  "all", "append", "upload-pack", "force", "tags", "prune", "recurse-submodules", "jobs", "dry-run", "keep", "depth", "unshallow", "update-shallow", "refmap",
  "ipv4", "ipv6", "show-forced-updates", "set-upstream", "shallow-since", "shallow-exclude", "deepen", "server-option", "negotiation",
];

/** Options that are handed on as they were typed; unless repeatable the last one counts. */
class Handed {
  private readonly args = new Map<string, BStr[]>();
  set(name: string, arg: BStr): void {
    this.args.set(name, [arg]);
  }
  add(name: string, arg: BStr): void {
    this.args.set(name, [...(this.args.get(name) ?? []), arg]);
  }
  last(name: string): BStr | null {
    return this.args.get(name)?.at(-1) ?? null;
  }
  list(names: readonly string[]): BStr[] {
    return names.flatMap((n) => this.args.get(n) ?? []);
  }
}

export async function pull(c: Invocation): Promise<number> {
  const { ctx } = c;
  const h = new Handed();
  let verbosity = 0;
  let progress: boolean | null = null;
  let rebase: RebaseMode | null = null;
  let recurse: boolean | null = null;
  let autostash: boolean | null = null;
  let unrelated = false;
  let dryRun = false;
  let force = 0;

  const cli = new Options(ctx, ["git pull [<options>] [<repository> [<refspec>...]]"]);
  const spell = (name: string, v: BStr | null, off = false): BStr => `--${off ? "no-" : ""}${name}${v === null || off ? "" : `=${v}`}`;
  const names = (spec: string): string => spec.replace(/^.,/, "");
  const on = (spec: string, help: string): void => void cli.bool(spec, help, (v) => h.set(names(spec), spell(names(spec), null, !v)));
  const only = (spec: string, help: string): void => void cli.flag(spec, help, () => h.set(names(spec), spell(names(spec), null)));
  const maybe = (spec: string, arg: string, help: string, t: OptTraits = {}): void =>
    void cli.opt(spec, arg, help, (v, off) => h.set(names(spec), spell(names(spec), v, off)), t);
  const value = (spec: string, arg: string, help: string, t: OptTraits = {}): void =>
    void cli.str(spec, arg, help, (v) => h.set(names(spec), spell(names(spec), v, v === null)), t);
  const list = (spec: string, arg: string, help: string, o: OptTraits & { slot?: string } = {}): void => {
    const { slot = names(spec), ...t } = o;
    cli.str(spec, arg, help, (v) => (v === null ? h.set(slot, spell(names(spec), null, true)) : h.add(slot, spell(names(spec), v))), t);
  };

  cli.verbosity(() => verbosity, (n) => (verbosity = n));
  cli.bool("progress", "force progress reporting", (v) => (progress = v));
  cli.opt("recurse-submodules", "on-demand", "control for recursive fetching of submodules", (v, off) => {
    const how = off ? "no" : v === null ? "yes" : parseRecurse(v);
    if (how === null) throw fatal(`bad recurse-submodules argument: ${v}`, "INVALID_ARGUMENT");
    recurse = how !== "no";
    h.set("recurse-submodules", `--recurse-submodules=${how === "yes" ? "on" : how}`);
  });

  cli.group("Options related to merging");
  cli.opt("r,rebase", "false", "incorporate changes by rebasing rather than merging", (v, off, how) => (rebase = off ? "no" : v === null ? "yes" : asked(cli, v, how)), { hint: "(false|true|merges|interactive)" });
  cli.flag("n", "do not show a diffstat at the end of the merge", () => h.set("stat", "-n"));
  on("stat", "show a diffstat at the end of the merge");
  cli.bool("summary", "(synonym to --stat)", (v) => h.set("stat", spell("summary", null, !v)), { hidden: true });
  cli.bool("compact-summary", "show a compact-summary at the end of the merge", (v) => h.set("stat", spell("compact-summary", null, !v)));
  maybe("log", "n", "add (at most <n>) entries from shortlog to merge commit message");
  maybe("signoff", "x", "add a Signed-off-by trailer", { hint: "..." });
  on("squash", "create a single commit instead of doing a merge");
  on("commit", "perform a commit if the merge succeeds (default)");
  on("edit", "edit message before committing");
  value("cleanup", "mode", "how to strip spaces and #comments from message");
  on("ff", "allow fast-forward");
  cli.flag("ff-only", "abort if fast-forward is not possible", () => h.set("ff", "--ff-only"));
  on("verify", "control use of pre-merge-commit and commit-msg hooks");
  on("verify-signatures", "verify that the named commit has a valid GPG signature");
  cli.bool("autostash", "automatically stash/stash pop before and after", (v) => (autostash = v));
  list("s,strategy", "strategy", "merge strategy to use");
  list("X,strategy-option", "option=value", "option for selected merge strategy");
  maybe("S,gpg-sign", "key-id", "GPG sign commit");
  cli.bool("allow-unrelated-histories", "allow merging unrelated histories", (v) => (unrelated = v));

  cli.group("Options related to fetching");
  on("all", "fetch from all remotes");
  cli.bool("a,append", "append to .git/FETCH_HEAD instead of overwriting", (v) => h.set("append", v ? "--append" : "--no-append"));
  value("upload-pack", "path", "path to upload pack on remote end");
  cli.count("f,force", "force overwrite of local branch", () => force, (n) => (force = n));
  on("t,tags", "fetch all tags and associated objects");
  on("p,prune", "prune remote-tracking branches no longer on remote");
  maybe("j,jobs", "n", "number of submodules pulled in parallel");
  cli.bool("dry-run", "dry run", (v) => (dryRun = v));
  on("k,keep", "keep downloaded pack");
  value("depth", "depth", "deepen history of shallow clone");
  list("shallow-since", "time", "deepen history of shallow repository based on time");
  list("shallow-exclude", "ref", "deepen history of shallow clone, excluding ref");
  value("deepen", "n", "deepen history of shallow clone");
  only("unshallow", "convert to a complete repository");
  on("update-shallow", "accept refs that update .git/shallow");
  value("refmap", "refmap", "specify fetch refmap", { noNeg: true });
  list("o,server-option", "server-specific", "option to transmit");
  for (const n of ["4", "6"]) {
    cli.bool(`${n},ipv${n}`, `use IPv${n} addresses only`, (v) => {
      if (!v) throw cli.usageError(`unknown option \`no-ipv${n}'`);
      h.set(`ipv${n}`, `--ipv${n}`);
    });
  }
  list("negotiation-restrict", "revision", "report that we have only objects reachable from this object", { slot: "negotiation" });
  list("negotiation-tip", "revision", "alias of --negotiation-restrict", { slot: "negotiation", aliasOf: "negotiation-restrict" });
  list("negotiation-include", "revision", "ensure this ref is always sent as a negotiation have", { slot: "negotiation" });
  on("show-forced-updates", "check for forced-updates on all updated branches");
  on("set-upstream", "set upstream for git pull/fetch");

  const args = cli.parse(c.args);
  const { repo } = c;
  const cleanup = h.last("cleanup");
  if (cleanup?.startsWith("--cleanup=")) cleanupMode(cleanup.slice(10), false);
  if (dryRun) h.set("dry-run", "--dry-run");
  for (let i = 0; i < force; i++) h.add("force", "-f");
  const o: PullOptions = {
    verbosity, progress, rebase, recurse, autostash, unrelated, dryRun,
    ff: ffMode(h.last("ff")),
    merge: h.list(MERGE.slice(0, MERGE.indexOf("ff"))),
    mergeLate: h.list(MERGE.slice(MERGE.indexOf("ff") + 1)),
    rebaseArgs: h.list(["stat", "strategy", "strategy-option", "gpg-sign", "signoff"]),
    verifySignatures: h.last("verify-signatures") === "--verify-signatures",
    wantsSignature: h.last("verify-signatures") !== null,
    action: ["pull", ...c.args].join(" "),
    fetch: h.list(FETCH),
  };
  return pullInto(repo, args[0] ?? null, args.slice(1), o);
}

const ffMode = (arg: BStr | null): PullOptions["ff"] => (arg === null ? null : arg === "--ff-only" ? "only" : arg === "--ff" ? "allow" : "never");

function asked(cli: Options, v: BStr, how: Spelled): RebaseMode {
  const mode = readRebase(v, (text) => cli.complain(`${v}: ${text}`));
  if (mode === null) {
    cli.complain(`invalid value for '${how.dashed}': '${v}'`);
    throw new ExitError(129);
  }
  return mode;
}
