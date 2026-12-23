import type { Oid } from "../objects/hash.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { bisectTerms, type BisectTerms } from "../revision/bisect-terms.js";
import { formatCommit } from "../revision/pretty.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { appendText, exists, readText, removeFile, writeText } from "../util/fsutil.js";

const REFS = "refs/bisect/";
const COMMANDS = ["help", "start", "skip", "next", "reset", "visualize", "view", "replay", "log", "run", "terms"];

/** Where to go when the search is over: back, or to the commit that was found. */
export type AfterFind = "original" | "found";

function whyNotTerm(term: BStr, ...opposite: BStr[]): string | null {
  if (!isValidRefName(REFS + term)) return `'${term}' is not a valid term`;
  if (COMMANDS.includes(term)) return `can't use the builtin command '${term}' as a term`;
  return opposite.includes(term) ? `can't change the meaning of the term '${term}'` : null;
}

/** What is known so far in the bisection of a work tree, kept in files and refs. */
export class BisectState {
  /** The words in use; null as long as nothing says which. */
  terms: BisectTerms | null;

  constructor(readonly repo: Repository) {
    this.terms = this.has("BISECT_TERMS") ? bisectTerms(repo) : null;
  }

  private read(name: string): BStr | null {
    return readText(this.repo.ctx.fs, this.repo.gitPath(name));
  }
  private write(name: string, text: BStr): void {
    writeText(this.repo.ctx.fs, this.repo.gitPath(name), text);
  }
  private has(name: string): boolean {
    return exists(this.repo.ctx.fs, this.repo.gitPath(name));
  }
  private remove(...names: string[]): void {
    for (const n of names) removeFile(this.repo.ctx.fs, this.repo.gitPath(n));
  }

  /** The branch or commit it all began on; null when there is no bisection. */
  get start(): BStr | null {
    return this.read("BISECT_START")?.trimEnd() || null;
  }
  set start(where: BStr) {
    this.write("BISECT_START", `${where}\n`);
  }

  /** Name of the bad side. */
  get badTerm(): BStr {
    return this.terms?.bad ?? "bad";
  }
  get goodTerm(): BStr {
    return this.terms?.good ?? "good";
  }
  /** Keep the terms unless one of them cannot be used. */
  saveTerms(): boolean {
    const { badTerm: bad, goodTerm: good } = this;
    const wrong = good === bad ? "please use two different terms" : (whyNotTerm(bad, "good", "old") ?? whyNotTerm(good, "bad", "new"));
    if (wrong !== null) {
      this.repo.ctx.error(wrong);
      return false;
    }
    this.write("BISECT_TERMS", `${bad}\n${good}\n`);
    return true;
  }

  /** The quoted paths the search is limited to, null when their file is gone. */
  get names(): BStr | null {
    return this.read("BISECT_NAMES");
  }
  set names(quoted: BStr) {
    this.write("BISECT_NAMES", `${quoted}\n`);
  }

  get firstParent(): boolean {
    return this.has("BISECT_FIRST_PARENT");
  }
  set firstParent(on: boolean) {
    if (on) this.write("BISECT_FIRST_PARENT", "\n");
    else this.remove("BISECT_FIRST_PARENT");
  }

  get afterFind(): AfterFind | null {
    const how = this.read("BISECT_RESET_WHEN_FOUND")?.trimEnd();
    return how === "original" || how === "found" ? how : null;
  }
  set afterFind(how: AfterFind | null) {
    if (how) this.write("BISECT_RESET_WHEN_FOUND", `${how}\n`);
    else this.remove("BISECT_RESET_WHEN_FOUND");
  }

  /** All good commits are known to be ancestors of the bad one, or their merge bases were tested. */
  get basesDone(): boolean {
    return this.has("BISECT_ANCESTORS_OK");
  }
  set basesDone(yes: boolean) {
    if (yes) this.write("BISECT_ANCESTORS_OK", "");
    else this.remove("BISECT_ANCESTORS_OK");
  }

  /** The commit to test, when it is not checked out. */
  get head(): Oid | null {
    return this.repo.refs.oid("BISECT_HEAD");
  }
  set head(oid: Oid) {
    this.repo.refs.update("BISECT_HEAD", oid);
  }

  /** The commit that a test without a name is about. */
  get current(): Oid | null {
    return this.head ?? this.repo.refs.oid("HEAD");
  }

  /** The commit whose test was asked for. */
  get expected(): Oid | null {
    return this.repo.refs.oid("BISECT_EXPECTED_REV");
  }
  set expected(oid: Oid) {
    this.repo.refs.update("BISECT_EXPECTED_REV", oid);
  }
  /** Something else was tested, so what follows from the order of the tests is off. */
  forgetExpected(): void {
    this.repo.refs.delete("BISECT_EXPECTED_REV");
    this.basesDone = false;
  }

  get bad(): Oid | null {
    return this.repo.refs.oid(REFS + this.badTerm);
  }
  get good(): Oid[] {
    return this.marked(this.goodTerm);
  }
  get skipped(): Oid[] {
    return this.marked("skip");
  }
  private marked(state: BStr): Oid[] {
    return this.repo.refs.list(`${REFS}${state}-`).flatMap((r) => r.oid ? this.repo.peelTo(r.oid, "commit") ?? [] : []);
  }

  /** Record what a commit is; false when a term makes a bad ref. `name` tells several of a kind apart. */
  mark(is: BStr, oid: Oid, name: BStr = oid): boolean {
    const ref = `${REFS}${is === this.badTerm ? is : `${is}-${name}`}`;
    try {
      this.repo.refs.update(ref, oid);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.repo.ctx.error(`update_ref failed for ref '${ref}': ${e.message}`);
      return false;
    }
    this.noteCommit(is, this.repo.peelTo(oid, "commit") ?? oid);
    return true;
  }

  get log(): BStr | null {
    return this.read("BISECT_LOG") || null;
  }
  note(line: BStr): void {
    appendText(this.repo.ctx.fs, this.repo.gitPath("BISECT_LOG"), `${line}\n`);
  }
  noteCommit(what: BStr, oid: Oid): void {
    this.note(`# ${what}: [${oid}] ${this.subject(oid)}`);
  }
  subject(oid: Oid): BStr {
    return formatCommit(this.repo, oid, { kind: "user", text: "%s" });
  }

  /** What was said after the last test of `git bisect run`. */
  set output(text: BStr) {
    this.write("BISECT_RUN", text);
  }

  clear(): void {
    const { refs } = this.repo;
    const t = refs.transaction();
    for (const r of refs.list(REFS)) t.delete(r.name, undefined, { noDeref: true });
    for (const name of ["BISECT_HEAD", "BISECT_EXPECTED_REV"]) if (refs.exists(name)) t.delete(name);
    t.commit();
    this.terms = null;
    this.basesDone = false;
    this.remove("BISECT_LOG", "BISECT_NAMES", "BISECT_RUN", "BISECT_TERMS", "BISECT_RESET_WHEN_FOUND", "BISECT_FIRST_PARENT");
    // Last, so that a bisection is there for as long as anything of it is.
    this.remove("BISECT_START");
  }
}
