import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { appendText, exists, isDirectory, mkdirs, readText, removeFile, removeTree, writeText } from "../util/fsutil.js";
import { shQuote, splitCommand } from "../util/quote.js";
import { PickOptions } from "./options.js";

/** What a rebase keeps in .git/rebase-merge, or .git/rebase-apply when it works with patches, while it goes on. */

export class RebaseOptions extends PickOptions {
  quiet = false;
  verbose = false;
  /** Committer dates follow the author dates. */
  committerDateIsAuthorDate = false;
  /** Author dates become the current time. */
  ignoreDate = false;
  /** Failing commands are tried again by --continue. */
  reschedule = false;
  trailers: BStr[] = [];
  /** Commit without content that stands for "no commit" when everything is rebased. */
  root: Oid | null = null;
}

export class RebaseState {
  readonly dir: BStr;

  constructor(
    readonly repo: Repository,
    readonly name: "rebase-merge" | "rebase-apply" = "rebase-merge",
  ) {
    this.dir = repo.gitPath(name);
  }

  path(name: string): BStr {
    return `${this.dir}/${name}`;
  }
  get exists(): boolean {
    return isDirectory(this.repo.ctx.fs, this.dir);
  }
  create(): void {
    mkdirs(this.repo.ctx.fs, this.dir);
  }
  clear(): void {
    removeTree(this.repo.ctx.fs, this.dir);
  }
  has(name: string): boolean {
    return exists(this.repo.ctx.fs, this.path(name));
  }
  read(name: string): BStr | null {
    return this.has(name) ? readText(this.repo.ctx.fs, this.path(name)) : null;
  }
  /** Content without the newline at the end. */
  line(name: string): BStr | null {
    return this.read(name)?.replace(/\n$/, "") ?? null;
  }
  write(name: string, text: BStr): void {
    writeText(this.repo.ctx.fs, this.path(name), text);
  }
  append(name: string, text: BStr): void {
    appendText(this.repo.ctx.fs, this.path(name), text);
  }
  remove(name: string): void {
    removeFile(this.repo.ctx.fs, this.path(name));
  }

  /** What both backends write down. */
  saveCommon(o: RebaseOptions): void {
    if (o.quiet) this.write("quiet", "");
    if (o.verbose) this.write("verbose", "");
    if (o.signOff) this.write("signoff", "--signoff\n");
    if (o.sign !== null && o.sign !== false) this.write("gpg_sign_opt", `-S${o.sign}\n`);
    if (o.rerereAutoupdate !== null) this.write("allow_rerere_autoupdate", `--${o.rerereAutoupdate ? "" : "no-"}rerere-autoupdate\n`);
  }

  saveOptions(o: RebaseOptions): void {
    const mark = (on: boolean, name: string): void => {
      if (on) this.write(name, "");
    };
    this.saveCommon(o);
    mark(true, "interactive");
    mark(o.committerDateIsAuthorDate, "cdate_is_adate");
    mark(o.ignoreDate, "ignore_date");
    mark(o.dropRedundant, "drop_redundant_commits");
    mark(o.keepRedundant, "keep_redundant_commits");
    this.write(o.reschedule ? "reschedule-failed-exec" : "no-reschedule-failed-exec", "");
    if (o.strategy !== null) this.write("strategy", `${o.strategy}\n`);
    if (o.strategyOptions.length) this.write("strategy_opts", `${o.strategyOptions.map((s) => `"${s.replace(/["\\]/g, "\\$&")}"`).join(" ")}\n`);
    if (o.trailers.length) this.write("trailer", o.trailers.map((t) => `${t}\n`).join(""));
    if (o.root !== null) this.write("squash-onto", `${o.root}\n`);
  }

  loadOptions(): RebaseOptions {
    const o = new RebaseOptions();
    o.allowEmpty = o.allowEmptyMessage = o.fastForward = true;
    o.quiet = this.has("quiet");
    o.verbose = this.has("verbose");
    o.committerDateIsAuthorDate = this.has("cdate_is_adate");
    o.ignoreDate = this.has("ignore_date");
    o.dropRedundant = this.has("drop_redundant_commits");
    o.keepRedundant = this.has("keep_redundant_commits");
    o.reschedule = this.has("reschedule-failed-exec");
    o.signOff = this.has("signoff");
    const sign = this.line("gpg_sign_opt");
    o.sign = sign?.startsWith("-S") ? sign.slice(2) : false;
    o.strategy = this.line("strategy");
    o.strategyOptions = splitCommand(this.line("strategy_opts") ?? "") ?? [];
    const rerere = this.line("allow_rerere_autoupdate");
    o.rerereAutoupdate = rerere === "--rerere-autoupdate" ? true : rerere === "--no-rerere-autoupdate" ? false : null;
    o.trailers = (this.line("trailer") ?? "").split("\n").filter((l) => l !== "");
    o.root = this.line("squash-onto");
    // Keeping things as they are only makes sense when nothing has to be added.
    if (o.signOff || o.trailers.length || o.committerDateIsAuthorDate || o.ignoreDate) o.fastForward = false;
    return o;
  }

  /** Author of the commit being worked on, for whoever commits it. */
  writeAuthor(author: BStr): void {
    const m = /^(.*?) ?<([^>]*)> ?(-?\d+)? ?([-+]\d+)?$/.exec(author);
    if (!m) return;
    this.write("author-script", `GIT_AUTHOR_NAME=${shQuote(m[1]!)}\nGIT_AUTHOR_EMAIL=${shQuote(m[2]!)}\nGIT_AUTHOR_DATE=${shQuote(`@${m[3] ?? "0"} ${m[4] ?? "+0000"}`)}\n`);
  }

  /** What `writeAuthor` left, which users may have changed. Says what is wrong with it and returns null. */
  readAuthor(): Record<string, BStr> | null {
    const { ctx } = this.repo;
    const text = this.read("author-script");
    if (!text) {
      ctx.error(`could not open '${this.repo.shownGitPath(`${this.name}/author-script`)}' for reading: No such file or directory`);
      return null;
    }
    const env: Record<string, BStr> = {};
    let ok = true;
    const bad = (message: BStr): void => {
      ctx.error(message);
      ok = false;
    };
    for (let at = 0; at < text.length; ) {
      const eq = text.indexOf("=", at);
      if (eq < 0) {
        ctx.error(`no key present in '${text.slice(at).replace(/\n$/, "")}'`);
        return null;
      }
      const key = text.slice(at, eq);
      let end = text.indexOf("\n", eq);
      if (end < 0) end = text.length;
      const value = unquoted(text.slice(eq + 1, end));
      if (value === null) {
        ctx.error(`unable to dequote value of '${key}'`);
        return null;
      }
      if (!AUTHOR.includes(key)) bad(`unknown variable '${key}'`);
      else if (key in env) bad(`'${key}' already given`);
      else env[key] = value;
      at = end + 1;
    }
    for (const key of AUTHOR) if (!(key in env)) bad(`missing '${key}'`);
    return ok ? env : null;
  }
}

const AUTHOR = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE"];

/** The text in single quotes, where only quotes and exclamation marks stand outside of them. */
function unquoted(text: BStr): BStr | null {
  return /^'[^']*'(?:\\['!]'[^']*')*$/.test(text) ? text.slice(1, -1).replace(/'\\(['!])'/g, "$1") : null;
}
