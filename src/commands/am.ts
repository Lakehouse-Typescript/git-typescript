import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { Options, type Spelled } from "../cli/options.js";
import type { Config } from "../config/config.js";
import { Am, type AmInput, type AmOptions } from "../mail/am.js";
import { isPatchFormat } from "../mail/formats.js";
import { AmSession } from "../mail/session.js";
import { isQuotedCr } from "../mail/settings.js";
import { clearRerere } from "../merge/rerere.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

type Action = "resolved" | "skip" | "abort" | "quit" | "retry" | "show" | "empty";

function defaults(config: Config): AmOptions {
  return {
    threeWay: config.bool("am.threeway", false), quiet: false, signoff: false, utf8: true, keep: "none", messageId: config.bool("am.messageid", false),
    scissors: null, quotedCr: null, apply: [], interactive: false, hooks: true, allowEmpty: false, empty: "stop", rerere: null,
    committerDateIsAuthorDate: false, ignoreDate: false, resolveMessage: null,
  };
}

export async function am(c: Invocation): Promise<number> {
  const { ctx, repo } = c;
  const given: Partial<AmOptions> = {};
  const applyArgs: BStr[] = [];
  const base = defaults(repo.config);
  const input: AmInput = { paths: [], format: null, keepCr: repo.config.bool("am.keepcr", false), rebasing: false };
  let action: Action | null = null;
  let part: "raw" | "diff" = "raw";
  let shown = "";
  let binary = false;

  const p = new Options(ctx, ["git am [<options>] [(<mbox> | <Maildir>)...]", "git am [<options>] (--continue | --skip | --abort)"]);
  const act = (a: Action) => (): void => void (action = a);
  const wrong = (option: string, v: BStr): ExitError => p.fail(`invalid value for '${option}': '${v}'`);
  // Options for `git apply` are kept as they were given.
  const passArg = (v: BStr, off: boolean, how: Spelled): void => {
    applyArgs.push(off ? how.dashed : how.dashed.startsWith("--") ? `${how.dashed}=${v}` : how.dashed + v);
  };
  const passFlag = (option: string) => (v: boolean): void => void applyArgs.push(`--${v ? "" : "no-"}${option}`);
  const PASS = "pass it through git-apply";

  p.bool("i,interactive", "run interactively", (v) => (given.interactive = v))
    .bool("n,no-verify", "bypass pre-applypatch and applypatch-msg hooks", (v) => (given.hooks = !v))
    .bool("b,binary", "historical option -- no-op", (v) => (binary = v), { hidden: true })
    .bool("3,3way", "allow fall back on 3way merging if needed", (v) => (given.threeWay = v))
    .bool("q,quiet", "be quiet", (v) => (given.quiet = v))
    .bool("s,signoff", "add a Signed-off-by trailer to the commit message", (v) => (given.signoff = v))
    .bool("u,utf8", "recode into utf8 (default)", (v) => (given.utf8 = v))
    .bool("k,keep", "pass -k flag to git-mailinfo", (v) => (given.keep = v ? "all" : "none"))
    .bool("keep-non-patch", "pass -b flag to git-mailinfo", (v) => (given.keep = v ? "other" : "none"))
    .bool("m,message-id", "pass -m flag to git-mailinfo", (v) => (given.messageId = v))
    .bool("keep-cr", "pass --keep-cr flag to git-mailsplit for mbox format", (v) => (input.keepCr = v))
    .bool("c,scissors", "strip everything before a scissors line", (v) => (given.scissors = v))
    .call("quoted-cr", "action", "pass it through git-mailinfo", (v) => {
      if (!isQuotedCr(v)) {
        ctx.error(`bad action '${v}' for '--quoted-cr'`);
        throw new ExitError(129);
      }
      given.quotedCr = v;
    }, { noNeg: true })
    .call("whitespace", "action", PASS, passArg)
    .bool("ignore-space-change", PASS, passFlag("ignore-space-change"))
    .bool("ignore-whitespace", PASS, passFlag("ignore-whitespace"))
    .call("directory", "root", PASS, passArg)
    .call("exclude", "path", PASS, passArg)
    .call("include", "path", PASS, passArg)
    .call("C", "n", PASS, passArg)
    .call("p", "num", PASS, passArg)
    .str("patch-format", "format", "format the patch(es) are in", (v) => {
      if (v !== null && !isPatchFormat(v)) throw wrong("--patch-format", v);
      input.format = v;
    })
    .bool("reject", PASS, passFlag("reject"))
    .str("resolvemsg", "...", "override error message when patch failure occurs", (v) => (given.resolveMessage = v), { hint: "..." })
    .mode("continue", "continue applying patches after resolving a conflict", act("resolved"))
    .mode("r,resolved", "synonyms for --continue", act("resolved"))
    .mode("skip", "skip the current patch", act("skip"))
    .mode("abort", "restore the original branch and abort the patching operation", act("abort"))
    .mode("quit", "abort the patching operation but keep HEAD where it is", act("quit"))
    .opt("show-current-patch", "(diff|raw)", "show the patch being applied", (v) => {
      if (v !== null && v !== "raw" && v !== "diff") throw wrong("--show-current-patch", v);
      const how = `--show-current-patch${v === null ? "" : `=${v}`}`;
      if (shown !== "" && part !== (v ?? "raw")) throw p.fail(`options '${how}' and '${shown}' cannot be used together`);
      shown = how;
      part = v ?? "raw";
      action = "show";
    }, { noNeg: true, mode: "mode", hint: "(diff|raw)" })
    .mode("retry", "try to apply current patch again", act("retry"))
    .mode("allow-empty", "record the empty patch as an empty commit", act("empty"))
    .bool("committer-date-is-author-date", "lie about committer date", (v) => (given.committerDateIsAuthorDate = v))
    .bool("ignore-date", "use current timestamp for author date", (v) => (given.ignoreDate = v))
    .bool("rerere-autoupdate", "update the index with reused conflict resolution if possible", (v) => (given.rerere = v))
    .opt("S,gpg-sign", "key-id", "GPG-sign commits", (v, off) => (given.sign = off ? false : (v ?? "")))
    .call("empty", "(stop|drop|keep)", "how to handle empty patches", (v) => {
      if (v !== "stop" && v !== "drop" && v !== "keep") throw wrong("--empty", v);
      given.empty = v;
    }, { noNeg: true, hint: "(stop|drop|keep)" })
    .bool("rebasing", "(internal use for git-rebase)", (v) => (input.rebasing = v), { hidden: true });
  const paths = p.parse(c.args);

  if (binary) ctx.err("The -b/--binary option has been a no-op for long time, and\nit will be removed. Please do not use it anymore.\n");
  const session = new AmSession(repo);
  const running = session.inProgress;
  const settings = running ? { ...base, ...session.load() } : base;
  const o: AmOptions = { ...settings, ...given, apply: [...settings.apply, ...applyArgs], allowEmpty: action === "empty" };
  const work = new Am(repo, session, o);

  if (!running) {
    if (session.exists && !session.rebasing && !input.rebasing) {
      if (action === "abort" || action === "quit") {
        session.destroy();
        return 0;
      }
      throw fatal(`Stray ${session.shown()} directory found.\nUse "git am --abort" to remove it.`);
    }
    if (action !== null) throw fatal("Resolve operation not in progress, we are not resuming.", "NOT_IN_PROGRESS");
    if (input.rebasing) o.threeWay = true;
    const { prefix } = repo;
    input.paths = paths.map((f) => (prefix === "" || f.startsWith("/") || f === "-" ? f : `${prefix}/${f}`));
    if (o.interactive && !paths.length) throw fatal("interactive mode requires patches on the command line");
    return work.start(input);
  }
  if (paths.length || (action === null && !ctx.stdin.isTTY)) throw fatal(`previous rebase directory ${session.shown()} still exists but mbox given.`);
  if (given.signoff && (action === null || action === "resolved" || action === "retry" || action === "empty")) work.signOff();
  switch (action as Action | null) {
    case "resolved":
    case "empty":
      return work.resolved();
    case "skip":
      return work.skip();
    case "abort":
      return work.abort();
    case "quit":
      clearRerere(repo);
      session.destroy();
      return 0;
    case "show": {
      const { original } = session;
      if (original !== null) return (await runGit(ctx, ["show", original, "--"], { cwd: repo.workTree ?? ctx.cwd, stdout: "inherit" })).status;
      c.page();
      ctx.out(work.current(part));
      return 0;
    }
    default:
      return work.run(true);
  }
}
