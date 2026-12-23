import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { exists, isDirectory, mkdirs, readText, removeFile, removeTree, writeText } from "../util/fsutil.js";
import { shDequoteList, shQuote } from "../util/quote.js";
import { mailName } from "./formats.js";
import type { QuotedCr } from "./mailinfo.js";

/** What `git am` remembers between two calls, in a directory it shares with `git rebase`. */

/** Choices that hold for the whole series. */
export interface AmSettings {
  threeWay: boolean;
  quiet: boolean;
  signoff: boolean;
  utf8: boolean;
  /** Which brackets of the subject stay: none, all, or those that do not say PATCH. */
  keep: "none" | "all" | "other";
  messageId: boolean;
  /** Null leaves it to the configuration. */
  scissors: boolean | null;
  quotedCr: QuotedCr | null;
  /** Options for `git apply`. */
  apply: BStr[];
  /** Whether to stage what rerere resolves; null leaves it to the configuration. */
  rerere: boolean | null;
}

/** Who wrote a patch, as found in the mail. */
export interface PatchAuthor {
  name: BStr;
  email: BStr;
  date: BStr;
}

const KEEP = { none: "f", all: "t", other: "b" } as const;
const flag = (on: boolean): BStr => (on ? "t" : "f");

export class AmSession {
  readonly dir: BStr;
  constructor(readonly repo: Repository) {
    this.dir = repo.gitPath("rebase-apply");
  }

  path(name: string): BStr {
    return `${this.dir}/${name}`;
  }
  shown(name = ""): BStr {
    return this.repo.shownGitPath(name === "" ? "rebase-apply" : `rebase-apply/${name}`);
  }
  has(name: string): boolean {
    return exists(this.repo.ctx.fs, this.path(name));
  }
  read(name: string): BStr | null {
    return readText(this.repo.ctx.fs, this.path(name));
  }
  /** The content without the end of the line. */
  line(name: string): BStr | null {
    return this.read(name)?.replace(/\n$/, "") ?? null;
  }
  write(name: string, text: BStr): void {
    writeText(this.repo.ctx.fs, this.path(name), text);
  }
  remove(...names: string[]): void {
    for (const n of names) removeFile(this.repo.ctx.fs, this.path(n));
  }

  get exists(): boolean {
    return isDirectory(this.repo.ctx.fs, this.dir);
  }
  /** Patches are being applied, rather than just files lying around. */
  get inProgress(): boolean {
    return this.exists && this.has("last") && this.has("next");
  }
  get rebasing(): boolean {
    return this.has("rebasing");
  }
  create(): void {
    mkdirs(this.repo.ctx.fs, this.dir);
  }
  destroy(): void {
    removeTree(this.repo.ctx.fs, this.dir);
  }

  // ---- progress

  get next(): number {
    return this.number("next");
  }
  set next(nr: number) {
    this.write("next", `${nr}\n`);
  }
  get last(): number {
    return this.number("last");
  }
  private number(name: string): number {
    return parseInt(this.line(name) ?? "", 10) || 0;
  }
  /** Name of the file with the current mail. */
  get mail(): BStr {
    return mailName(this.next);
  }

  // ---- settings

  save(s: AmSettings): void {
    this.write("threeway", `${flag(s.threeWay)}\n`);
    this.write("quiet", `${flag(s.quiet)}\n`);
    this.write("sign", `${flag(s.signoff)}\n`);
    this.write("utf8", `${flag(s.utf8)}\n`);
    this.write("keep", `${KEEP[s.keep]}\n`);
    this.write("messageid", `${flag(s.messageId)}\n`);
    this.write("scissors", s.scissors === null ? "" : `${flag(s.scissors)}\n`);
    this.write("quoted-cr", s.quotedCr === null ? "" : `${s.quotedCr}\n`);
    this.write("apply-opt", s.apply.length ? `${s.apply.map((a) => ` ${shQuote(a)}`).join("")}\n` : "");
    if (s.rerere !== null) this.write("rerere-autoupdate", `${flag(s.rerere)}\n`);
  }

  load(): AmSettings {
    const on = (name: string): boolean => this.line(name) === "t";
    const keep = this.line("keep");
    const scissors = this.line("scissors");
    const rerere = this.line("rerere-autoupdate");
    return {
      threeWay: on("threeway"),
      quiet: on("quiet"),
      signoff: on("sign"),
      utf8: on("utf8"),
      keep: keep === "t" ? "all" : keep === "b" ? "other" : "none",
      messageId: on("messageid"),
      scissors: scissors ? scissors === "t" : null,
      quotedCr: (this.line("quoted-cr") || null) as QuotedCr | null,
      apply: shDequoteList(this.line("apply-opt")?.replace(/^ /, "") ?? "") ?? [],
      rerere: rerere === null ? null : rerere === "t",
    };
  }

  // ---- the current patch

  /** Write down what the commit will say. */
  describe(author: PatchAuthor, message: BStr, original: Oid | null): void {
    this.write("final-commit", message);
    this.write("author-script", `GIT_AUTHOR_NAME=${shQuote(author.name)}\nGIT_AUTHOR_EMAIL=${shQuote(author.email)}\nGIT_AUTHOR_DATE=${shQuote(author.date)}\n`);
    if (original === null) return;
    this.write("original-commit", `${original}\n`);
    this.repo.refs.update("REBASE_HEAD", original, undefined, { noDeref: true, skipLog: true });
  }

  get message(): BStr {
    const text = this.read("final-commit");
    if (text === null) throw this.missing("final-commit");
    return text;
  }

  get author(): PatchAuthor {
    const { ctx } = this.repo;
    const found = new Map<BStr, BStr>();
    let good = true;
    const bad = (why: string): Error => {
      ctx.error(why);
      good = false;
      return fatal("could not parse author script");
    };
    const script = this.read("author-script");
    if (!script) throw this.missing("author-script");
    for (const line of script.replace(/\n$/, "").split("\n")) {
      const eq = line.indexOf("=");
      if (eq < 0) throw bad(`no key present in '${line}'`);
      const key = line.slice(0, eq);
      const words = shDequoteList(line.slice(eq + 1));
      if (words?.length !== 1) throw bad(`unable to dequote value of '${key}'`);
      if (!NAMES.includes(key)) bad(`unknown variable '${key}'`);
      else if (found.has(key)) bad(`'${key}' already given`);
      else found.set(key, words[0]!);
    }
    const [name = "", email = "", date = ""] = NAMES.map((n) => {
      const value = found.get(n);
      if (value === undefined) bad(`missing '${n}'`);
      return value;
    });
    if (!good) throw fatal("could not parse author script");
    return { name, email, date };
  }

  get original(): Oid | null {
    return this.line("original-commit");
  }

  /** Fail when something about the current patch is lost. */
  check(): void {
    void [this.message, this.author];
  }

  private missing(name: string): Error {
    return fatal(`cannot resume: ${this.shown(name)} does not exist.`);
  }
}

const NAMES = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE"];
