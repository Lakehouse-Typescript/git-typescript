import { checkColumnSetting } from "../util/column.js";
import { fatal } from "../util/errors.js";
import { color, flag, number, oneOf, size, text, value, when, type Check } from "./checks.js";
import { badVariable, entryInt, parseBool } from "./config.js";

/** Settings that some commands look at, also when they turn out not to need them. */

const column: Check = (e, ctx) => checkColumnSetting(ctx, e);

const atLeastZero = (complaint: (n: number) => string): Check => (e) => {
  const n = entryInt(e);
  if (n < 0) throw fatal(complaint(n), "CONFIG_INVALID");
};

const all = (check: Check, names: string): Record<string, Check> => Object.fromEntries(names.split(" ").map((n) => [n, check]));
const colors = (section: string, slots: string): Record<string, Check> => all(color, slots.split(" ").map((s) => `${section}.${s}`).join(" "));

/** Commands that look at hardly any settings. */
export const LENIENT: ReadonlySet<string> = new Set(
  ("bundle cherry column config daemon for-each-repo help hook http-fetch ls-remote merge-index mktree prune prune-packed receive-pack remote repo " +
    "show-index submodule--helper unpack-file upload-archive upload-pack").split(" "),
);

const LOG: Record<string, Check> = {
  ...colors("color.decorate", "head branch remotebranch tag stash grafted symbol"),
  ...colors("color.grep", "context filename function linenumber column matchcontext matchselected selected separator"),
  "color.grep.match": (e, ctx) => {
    if (e.value === null) throw badVariable(e, "missing value for 'color.grep.matchcontext'");
    color(e, ctx);
  },
  "color.grep": when,
  "format.filenamemaxlength": number,
  "grep.patterntype": (e) => {
    if (!["default", "basic", "extended", "fixed", "perl"].includes(value(e))) throw fatal(`bad grep.patterntype argument: ${e.value}`, "CONFIG_INVALID");
  },
  "log.date": text,
  "log.follow": (e) => {
    if (e.value !== "merges" && parseBool(e.value) === null) throw badVariable(e, `invalid value for 'log.follow': '${e.value}'`);
  },
  ...all(flag(), "grep.column grep.extendedregexp grep.fullname grep.linenumber log.abbrevcommit log.mailmap log.showroot log.showsignature"),
};
const DRIVER: Record<string, Check> = {
  "diff.*.binary": flag("auto"),
  ...all(flag(), "diff.*.cachetextconv diff.*.trustexitcode"),
  ...all(text, "diff.*.command diff.*.funcname diff.*.textconv diff.*.wordregex diff.*.xfuncname"),
};

export const OF_COMMANDS: readonly [commands: string, checks: Record<string, Check>][] = [
  ["format-patch log reflog show whatchanged", LOG],
  ["cat-file grep stash", DRIVER],
  ["branch clean commit status tag", { "column.ui": column }],
  ["commit status", {
    "column.status": column,
    "color.status": when,
    ...colors("color.status", "header added updated changed untracked branch localbranch remotebranch nobranch unmerged"),
    ...all(flag(), "status.branch status.short"),
  }],
  ["commit", all(text, "commit.template")],
  ["branch", { ...colors("color.branch", "current local plain remote upstream reset"), "submodule.recurse": flag() }],
  ["clean", { "clean.requireforce": flag(), "column.clean": column, "color.interactive": when, ...colors("color.interactive", "error header help prompt reset") }],
  ["add clean", { "color.ui": when }],
  ["add am checkout commit diff diff-files diff-index restore rm status update-index", { "core.preloadindex": flag() }],
  ["checkout restore switch", all(text, "diff.ignoresubmodules")],
  ["apply checkout rerere restore switch", {
    "merge.conflictstyle": oneOf((e) => `unknown style '${e.value}' given for 'merge.conflictstyle'`, "merge", "diff3", "zdiff3"),
  }],
  ["annotate archive blame commit diff hash-object status update-index", all(text, "filter.*.clean filter.*.smudge")],
  ["annotate archive blame cherry commit diff diff-files diff-index diff-tree fast-export format-patch last-modified merge-tree repack show status", {
    "remote.*.promisor": flag(),
    "remote.*.partialclonefilter": text,
  }],
  ["am cherry-pick commit merge rebase revert", { "commit.gpgsign": flag() }],
  ["archive", {
    "uploadarchive.allowunreachable": flag(),
    "tar.umask": (e, ctx) => {
      if (e.value !== "user") number(e, ctx);
    },
  }],
  ["checkout-index", all(number, "checkout.workers checkout.thresholdforparallelism")],
  ["clone", { "clone.defaultremotename": text, ...all(flag(), "clone.filtersubmodules clone.rejectshallow") }],
  ["fmt-merge-msg merge", { "merge.branchdesc": flag(), "merge.suppressdest": text }],
  ["cherry-pick merge revert", { "pull.twohead": text }],
  ["merge", { "merge.defaulttoupstream": flag(), "pull.octopus": text }],
  ["interpret-trailers", all(text, "trailer.*.cmd trailer.*.command trailer.*.key")],
  ["merge merge-tree", all(text, "merge.*.driver merge.*.name merge.*.recursive")],
  ["fetch push reset switch", { "submodule.recurse": flag() }],
  ["pull", { "rebase.autostash": flag() }],
  ["fetch", { "fetch.all": flag(), "fetch.parallel": atLeastZero(() => "fetch.parallel cannot be negative"), "submodule.fetchjobs": number }],
  ["push", { "push.autosetupremote": flag(), "color.push": when, "color.transport": when, ...colors("color.push", "error reset") }],
  ["pack-objects repack", {
    "pack.allowpackreuse": (e) => {
      if (!/^(true|yes|on|false|no|off|single|multi|)$/i.test(e.value ?? "true")) throw fatal(`invalid pack.allowPackReuse value: '${e.value}'`, "CONFIG_INVALID");
    },
    "pack.deltacachelimit": number,
    "pack.deltacachesize": size,
    "pack.windowmemory": size,
    ...all(flag(), "pack.usebitmaps pack.writebitmaphashcache pack.writebitmaplookuptable"),
  }],
  ["index-pack pack-objects repack verify-pack", {
    "pack.threads": atLeastZero((n) => `invalid number of threads specified (${n})`),
    "pack.writereverseindex": flag(),
  }],
  ["rebase", all(flag(), "rebase.autosquash rebase.autostash rebase.forkpoint rebase.reschedulefailedexec rebase.stat rebase.updaterefs")],
  ["worktree", all(flag(), "worktree.guessremote worktree.userelativepaths")],
  ["stash", all(flag(), "stash.index stash.showincludeuntracked stash.showpatch stash.showstat")],
];
