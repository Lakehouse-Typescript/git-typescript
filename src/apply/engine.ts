import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { wsRuleFor, type WsRule } from "../diff/whitespace.js";
import { fillStat, Index, makeEntry, type IndexEntry } from "../index/index.js";
import { applyDelta } from "../objects/delta.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import { MODE_GITLINK } from "../objects/tree.js";
import { isDir, S_IFLNK, S_IFMT, type Stat } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, splitLines, unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, isErrno, isMissing, strerror } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { PathRules } from "../util/path-safety.js";
import { quotePath } from "../util/quote.js";
import { wildmatch } from "../util/wildmatch.js";
import { revisions } from "../revision/parse.js";
import { runRerere } from "../merge/rerere.js";
import { Attributes } from "../worktree/attributes.js";
import { WorkTree } from "../worktree/worktree.js";
import { fixLine } from "./fix.js";
import { PatchFiles } from "./files.js";
import { squeezed, type NameRules } from "./names.js";
import type { ApplyOptions } from "./options.js";
import { PatchReader, reversed } from "./parse.js";
import { PatchedText } from "./place.js";
import { numstatText, statText, summaryText } from "./report.js";
import { PatchError, PatchText } from "./text.js";
import { mergeInstead, type ThreeWayResult } from "./threeway.js";
import { shownName, type FilePatch, type PatchHunk } from "./types.js";

/** What became of a file so far, for patches that touch it again. */
type Known = { text: BStr; mode: number } | "leaving" | "gone";

/** A patch on its way. */
export interface Task {
  patch: FilePatch;
  result: BStr;
  rejected: boolean;
  /** Blobs of a merge that left conflicts, by stage. */
  stages: (Oid | null)[] | null;
  /** The new file is there already: only a merge can help. */
  collides: boolean;
}

/** The old side as it was found. */
interface Before {
  /** The content; null when it cannot be had. */
  text(): BStr | null;
  mode: number;
}

const count = (n: number, one: string, many = one + "s"): string => `${n} ${n === 1 ? one : many}`;

/** Applies patches to the files, the index, or both. */
export class Applier {
  readonly files: PatchFiles;
  private readonly wt: WorkTree | null;
  private readonly attributes: Attributes;
  private readonly paths: PathRules | null;
  private readonly names: NameRules;
  private lock: LockFile | null = null;
  private ix: Index | null = null;

  /** Name of the current input. */
  private input = "";
  private wsErrors = 0;
  private wsMended = 0;
  private known = new Map<BStr, Known>();
  private links = new Map<BStr, "comes" | "goes">();

  constructor(
    readonly ctx: Context,
    readonly repo: Repository | null,
    readonly opts: ApplyOptions,
    readonly config: Config,
  ) {
    this.wt = repo && repo.workTree !== null && (this.usesIndex || repo.filesRoot === repo.workTree) ? new WorkTree(repo) : null;
    this.files = new PatchFiles(ctx, this.wt);
    this.attributes = new Attributes(repo ?? { ctx, config });
    this.paths = repo ? new PathRules(repo.config) : null;
    this.names = { strip: opts.strip, prefix: opts.prefix ?? repo?.prefix ?? "", root: opts.root };
  }

  private get usesIndex(): boolean {
    return this.opts.index || this.opts.cached;
  }
  private get writesIndex(): boolean {
    return this.opts.apply && (this.usesIndex || (this.opts.intentToAdd && this.repo !== null));
  }

  // ---- messages

  error(message: BStr): false {
    if (this.opts.verbosity >= 0) this.ctx.error(message);
    return false;
  }
  /** `error` for those who owe a result. */
  private refuse(message: BStr): null {
    this.error(message);
    return null;
  }
  warning(message: BStr): void {
    if (this.opts.verbosity >= 0) this.ctx.warning(message);
  }
  say(message: BStr): void {
    if (this.opts.verbosity >= 0) this.ctx.err(message + "\n");
  }
  private detail(message: BStr): void {
    if (this.opts.verbosity > 0 || (this.opts.reject && this.opts.verbosity >= 0)) this.ctx.err(message + "\n");
  }

  // ---- everything

  /** Returns the exit status. The inputs are read one at a time, each as the one before is done. */
  run(inputs: Iterable<{ name: BStr; text: BStr }>): number {
    const status = this.all(inputs);
    if (status !== 0) this.ctx.because(this.ix?.unmerged() ? "MERGE_CONFLICT" : "PATCH_REJECTED");
    return status;
  }
  private all(inputs: Iterable<{ name: BStr; text: BStr }>): number {
    let failed = false;
    try {
      for (const { name, text } of inputs) {
        const ok = this.one(name, text);
        if (ok === null) return 1;
        failed ||= !ok;
      }
      const status = this.whitespaceSummary();
      if (status) return status;
      if (this.lock && this.ix) {
        this.ix.writeTo(this.lock);
        this.lock.commit();
        this.lock = null;
      }
      return failed ? 1 : 0;
    } catch (e) {
      if (!(e instanceof PatchError)) throw e;
      this.error(e.message);
      return 128;
    } finally {
      this.lock?.rollback();
      this.lock = null;
    }
  }

  private whitespaceSummary(): number {
    const { opts, wsErrors: n } = this;
    if (!n) return 0;
    if (opts.showErrors !== null && n > opts.showErrors) this.warning(`squelched ${count(n - opts.showErrors, "whitespace error")}`);
    const lines = n === 1 ? "1 line adds" : `${n} lines add`;
    if (opts.whitespace === "error") {
      this.error(`${lines} whitespace errors.`);
      return 128;
    }
    if (this.wsMended && opts.apply) this.warning(`${count(this.wsMended, "line")} applied after fixing whitespace errors.`);
    else this.warning(`${lines} whitespace errors.`);
    return 0;
  }

  /** One input: true when all went in, false with conflicts left, null when something did not go in. */
  private one(name: BStr, text: BStr): boolean | null {
    const { opts } = this;
    this.input = name;
    this.known = new Map();
    this.links = new Map();
    const patches = this.parse(name, text);
    if (patches.length === 0 && !this.skipped) {
      if (opts.allowEmpty) return true;
      throw new PatchError('No valid patches in input (allow with "--allow-empty")');
    }
    if (this.wsErrors && opts.whitespace === "error") opts.apply = false;
    if (this.writesIndex) this.lock ??= opts.indexFile === null ? this.repo!.lockIndex() : LockFile.take(this.ctx, opts.indexFile);
    if (this.usesIndex && !this.opts.cached) this.repo?.requireWorkTree();
    if (this.usesIndex || this.writesIndex) this.openIndex();

    const tasks = patches.map((patch): Task => ({ patch, result: "", rejected: false, stages: null, collides: false }));
    if ((opts.check || opts.apply) && !this.checkAll(tasks) && !opts.reject) return null;
    if (this.wsErrors && opts.whitespace === "error") opts.apply = false;
    if (opts.apply) {
      this.writeOut(tasks);
      if (tasks.some((t) => t.rejected || t.patch.hunks.some((h) => h.rejected))) return null;
      if (this.conflicts(tasks)) return false;
    }
    if (opts.fakeAncestor !== null) this.fakeAncestor(patches, opts.fakeAncestor);
    const out = (s: BStr): void => this.ctx.out(s);
    if (opts.stat && opts.verbosity >= 0) out(statText(patches));
    if (opts.numstat && opts.verbosity >= 0) out(numstatText(patches, opts.nul));
    if (opts.summary && opts.verbosity >= 0) out(summaryText(patches));
    return true;
  }

  private openIndex(): Index {
    return (this.ix ??= this.repo!.readIndex(this.opts.indexFile ?? undefined));
  }

  // ---- reading patches

  private skipped = false;

  private parse(name: BStr, text: BStr): FilePatch[] {
    const { opts } = this;
    const out: FilePatch[] = [];
    this.skipped = false;
    const reader = new PatchReader(this.ctx, new PatchText(name, text), {
      names: this.names,
      recount: opts.recount,
      reverse: opts.reverse,
      applying: opts.apply || opts.check,
      whitespace: (p) => (opts.whitespace === "nowarn" || !this.wanted(this.placed(p)) ? null : this.whitespaceRule(p)),
      context: opts.whitespace === "fix" && !opts.reverse,
      onBadLine: (at, problem, line) => this.badLine(at, problem, line),
    });
    for (let p = reader.next(); p; p = reader.next()) {
      p = this.placed(p);
      if (opts.reverse) p = reversed(p);
      if (this.wanted(p)) {
        if (opts.reverse) out.unshift(p);
        else out.push(p);
      } else {
        this.detail(`Skipped patch '${shownName(p)}'.`);
        this.skipped = true;
      }
    }
    return out;
  }

  /** The patch with its names from the top. */
  private placed(p: FilePatch): FilePatch {
    const { root } = this.opts;
    const lead = (p.fromTop ? "" : this.names.prefix) + root;
    if (lead === "") return p;
    const full = (name: BStr | null): BStr | null => (name === null ? null : root === "" ? lead + name : squeezed(lead + name));
    return { ...p, oldName: full(p.oldName), newName: full(p.newName) };
  }

  private wanted(p: FilePatch): boolean {
    const name = p.newName ?? p.oldName!;
    const { prefix } = this.names;
    if (!name.startsWith(prefix)) return false;
    let included = false;
    for (const r of this.opts.only) {
      if (wildmatch(r.pattern, name)) return r.include;
      included ||= r.include;
    }
    return !included;
  }

  private whitespaceRule(p: FilePatch): WsRule {
    const rule = { ...wsRuleFor(this, this.attributes, p.newName ?? p.oldName!) };
    if (p.crlf) rule.crAtEol = true;
    // Links never end in a newline.
    return ((p.newMode || p.oldMode) & S_IFMT) === S_IFLNK ? { ...rule, incompleteLine: false } : rule;
  }

  private badLine(at: number, problem: string, line: BStr): void {
    this.wsErrors++;
    const { showErrors, verbosity } = this.opts;
    if (verbosity < 0 || (showErrors !== null && this.wsErrors > showErrors)) return;
    this.ctx.err(`${this.input}:${at}: ${problem}.\n${line}\n`);
  }

  // ---- checking

  private checkAll(tasks: Task[]): boolean {
    for (const { patch: p } of tasks) {
      if (p.oldName !== null && (p.newName === null || p.isRename)) this.known.set(p.oldName, "leaving");
      if (p.oldName !== null && (p.oldMode & S_IFMT) === S_IFLNK && (p.isRename || p.isDelete)) this.links.set(p.oldName, "goes");
      if (p.newName !== null && (p.newMode & S_IFMT) === S_IFLNK) this.links.set(p.newName, "comes");
    }
    let ok = true;
    for (const t of tasks) {
      this.detail(`Checking patch ${this.shown(t.patch)}...`);
      if (this.check(t)) continue;
      ok = false;
      t.rejected = true;
    }
    return ok;
  }

  private shown(p: FilePatch): BStr {
    const { oldName: a, newName: b } = p;
    return a !== null && b !== null && a !== b ? `${quotePath(a)} => ${quotePath(b)}` : quotePath((b ?? a)!);
  }

  private check(t: Task): boolean {
    const p = t.patch;
    const before = this.oldSide(p);
    if (!before) return false;
    const { oldName, newName } = p;
    if (newName !== null && (p.isNew || p.isRename || p.isCopy)) {
      const k = this.known.get(newName);
      if (!this.checkNew(t, newName, k === "gone" || k === "leaving")) return false;
      if (!p.newMode) p.newMode = p.isNew ? 0o100644 : p.oldMode;
    }
    if (newName !== null && oldName !== null) {
      if (!p.newMode) p.newMode = p.oldMode;
      if ((p.oldMode ^ p.newMode) & S_IFMT) {
        const of = oldName === newName ? "" : ` of ${oldName}`;
        return this.error(`new mode (${p.newMode.toString(8)}) of ${newName} does not match old mode (${p.oldMode.toString(8)})${of}`);
      }
    }
    if (!this.opts.unsafePaths || this.usesIndex) this.checkPath(p);
    if (p.isDelete === false && this.beyondLink(newName!)) return this.error(`affected file '${newName}' is beyond a symbolic link`);
    const text = before.text();
    if (text === null || !this.apply(t, text)) return this.error(`${oldName ?? newName}: patch does not apply`);
    this.remember(t);
    return true;
  }

  private checkPath(p: FilePatch): void {
    const bad = (name: BStr | null, mode: number): boolean => name !== null && !(this.paths ? this.paths.ok(name, mode) : saneAnywhere(name));
    const old = p.isDelete || (!p.isNew && !p.isCopy) ? p.oldName : null;
    const name = bad(old, p.oldMode) ? old : bad(p.newName, p.newMode) ? p.newName : null;
    if (name !== null) throw new PatchError(`invalid path '${name}'`);
  }

  private remember({ patch: p, result }: Task): void {
    if (p.newName !== null) this.known.set(p.newName, { text: result, mode: p.newMode });
    if (p.oldName !== null && (p.newName === null || p.isRename)) this.known.set(p.oldName, "gone");
  }

  /** What earlier patches left of a file; undefined when they did not touch it. */
  private earlier(p: FilePatch): Exclude<Known, "leaving"> | undefined {
    // Renames and copies are about the files as they were.
    if (p.isRename || p.isCopy || p.oldName === null) return undefined;
    const k = this.known.get(p.oldName);
    return k === "leaving" ? undefined : k;
  }

  /** Find the old side and compare it with what the patch says about it. */
  private oldSide(p: FilePatch): Before | null {
    const { cached } = this.opts;
    const name = p.oldName;
    const nothing: Before = { text: () => "", mode: 0 };
    if (name === null || p.isNew) return nothing;
    const vanish = (): Before => {
      p.isNew = true;
      p.isDelete = false;
      p.oldName = null;
      return nothing;
    };
    const past = this.earlier(p);
    if (past === "gone") return this.refuse(`path ${name} has been renamed/deleted`);
    let mode = past?.mode ?? 0;
    let st: Stat | null = null;
    let entry: IndexEntry | null = null;
    if (!past) {
      if (!cached) {
        try {
          st = this.files.lstat(name);
        } catch (e) {
          if (!isMissing(e)) return this.refuse(`${name}: ${strerror(e)}`);
        }
        const why = st ? "ENOENT" : this.files.missing(name);
        if (why !== "ENOENT") return this.refuse(`${name}: ${strerror({ code: why })}`);
      }
      if (this.usesIndex) {
        const ix = this.openIndex();
        entry = ix.get(name);
        if (!entry) return p.isNew === null ? vanish() : this.refuse(`${name}: does not exist in index`);
        if (!cached) {
          if (!st) {
            if (!this.wt!.checkout(entry, { force: true })) return null;
            st = this.files.lstat(name);
          }
          if (!st || !this.agrees(ix, entry, st)) return this.refuse(`${name}: does not match index`);
        }
        mode = cached ? entry.mode : this.files.mode(st!, entry);
      } else {
        if (!st) return p.isNew === null ? vanish() : this.refuse(`${name}: ${strerror({ code: "ENOENT" })}`);
        entry = this.repo && this.wt ? this.openIndex().get(name) : null;
        mode = this.files.mode(st, entry);
      }
    }
    p.isNew = false;
    if (!p.oldMode) p.oldMode = mode;
    if ((mode ^ p.oldMode) & S_IFMT) return this.refuse(`${name}: wrong type`);
    if (mode !== p.oldMode) this.warning(`${name} has type ${mode.toString(8)}, expected ${p.oldMode.toString(8)}`);
    if (!p.newMode && !p.isDelete) p.newMode = mode;
    return { text: () => (past ? past.text : this.load(p, name, mode, st, entry)), mode };
  }

  private agrees(ix: Index, e: IndexEntry, st: Stat): boolean {
    if (e.mode === MODE_GITLINK) return isDir(st.mode);
    return e.skipWorktree || this.wt!.isUnchanged(ix, e, st);
  }

  private load(p: FilePatch, name: BStr, mode: number, st: Stat | null, entry: IndexEntry | null): BStr | null {
    if (mode === MODE_GITLINK) {
      if (entry && this.usesIndex) return `Subproject commit ${entry.oid}\n`;
      // Without the index nobody looks which commit it is.
      return p.hunks[0]?.lines.find((l) => l[0] === "-")?.slice(1) ?? "";
    }
    if (this.opts.cached) return bin(this.repo!.odb.read(entry!.oid, "blob").data);
    if (this.files.behindSymlink(name)) return this.refuse(`reading from '${name}' beyond a symbolic link`);
    return bin(this.files.read(name, st!, p.crlf));
  }

  /** Whether a file can be made. */
  private checkNew(t: Task, name: BStr, mayExist: boolean): boolean {
    const { opts } = this;
    let taken = "";
    if (this.usesIndex && !mayExist) {
      const e = this.openIndex().get(name);
      if (e?.intentToAdd && !opts.cached && !opts.threeWay) return this.error(`${name}: does not match index`);
      if (e && !(e.intentToAdd && opts.cached)) taken = "index";
    }
    if (!taken && !opts.cached) {
      let st: Stat | null = null;
      try {
        st = this.files.lstat(name);
      } catch (e) {
        if (!isMissing(e)) return this.error(`${name}: ${strerror(e)}`);
      }
      if (st && !isDir(st.mode) && !mayExist && !this.files.behindSymlink(name)) taken = "working directory";
    }
    if (!taken) return true;
    if (opts.threeWay) {
      t.collides = true;
      return true;
    }
    return this.error(`${name}: already exists in ${taken}`);
  }

  /** Whether a name leads through a link, one of those that the patches make included. */
  private beyondLink(name: BStr): boolean {
    for (let s = name.lastIndexOf("/"); s > 0; s = name.lastIndexOf("/", s - 1)) {
      const dir = name.slice(0, s);
      const change = this.links.get(dir);
      if (change === "comes") return true;
      const past = this.known.get(dir);
      if (typeof past === "object" && (past.mode & S_IFMT) === S_IFLNK) return true;
      if (change === "goes" || past === "gone") continue;
      if (this.usesIndex) {
        const e = this.openIndex().get(dir);
        if (e && (e.mode & S_IFMT) === S_IFLNK) return true;
      } else {
        const st = this.files.lstat(dir);
        if (st && (st.mode & S_IFMT) === S_IFLNK) return true;
      }
    }
    return false;
  }

  // ---- applying

  private apply(t: Task, before: BStr): boolean {
    const p = t.patch;
    let done = false;
    if (this.opts.threeWay) {
      const r = this.merge(t, before);
      if (r) {
        t.result = r.text;
        t.stages = r.stages;
        done = true;
      } else {
        if (t.collides) return false;
        this.say("Falling back to direct application...");
      }
    }
    if (!done) {
      const text = this.applyTo(before, p);
      if (text === null) return false;
      t.result = text;
    }
    if (!p.isDelete || t.result === "") return true;
    this.remember(t);
    return this.error("removal patch leaves file contents");
  }

  private merge(t: Task, before: BStr): ThreeWayResult | null {
    const p = t.patch;
    if (p.isDelete || (p.isNew && !t.collides) || (p.isRename && p.added + p.deleted === 0) || p.oldMode === MODE_GITLINK || p.newMode === MODE_GITLINK) return null;
    return mergeInstead(this, t, before, () => {
      const name = p.newName!;
      const ix = this.openIndex();
      const e = ix.get(name);
      if (!e) return this.refuse(`${name}: does not exist in index`);
      let st = this.files.lstat(name);
      if (!st) {
        if (!this.wt!.checkout(e, { force: true })) return null;
        st = this.files.lstat(name);
      }
      if (!st || !this.agrees(ix, e, st)) return this.refuse(`${name}: does not match index`);
      return bin(this.files.read(name, st, p.crlf));
    });
  }

  /** The new content, or null with the reason told. */
  applyTo(text: BStr, p: FilePatch): BStr | null {
    if (p.isBinary) return this.applyBinary(text, p);
    if (p.hunks.length === 0) return text;
    const { opts } = this;
    const rule = this.whitespaceRule(p);
    const target = new PatchedText(splitLines(text), {
      fix: opts.whitespace === "fix" ? rule : null,
      mend: this.wsErrors > 0,
      blankAtEof: rule.blankAtEof && opts.whitespace !== "nowarn",
      ignoreSpace: opts.ignoreSpace,
      context: opts.context,
      zeroContext: opts.zeroContext,
      allowOverlap: opts.allowOverlap,
      noAdd: opts.noAdd,
      inaccurateEof: opts.inaccurateEof,
    });
    for (const [i, h] of p.hunks.entries()) if (!this.place(target, h, i + 1, p)) return null;
    return target.lines.join("");
  }

  private place(target: PatchedText, h: PatchHunk, nr: number, p: FilePatch): boolean {
    const { opts } = this;
    const placed = target.apply(h);
    if (typeof placed === "string") {
      if (opts.verbosity > 0 || opts.reject) this.error(`while searching for:\n${placed}`);
      this.error(`patch failed: ${p.oldName ?? p.newName}:${h.oldStart}`);
      if (!opts.reject) return false;
      h.rejected = true;
      return true;
    }
    if (opts.whitespace === "fix" && !opts.noAdd) this.countMended(h, p);
    if (placed.blankTail) this.badLine(h.at + inputLines(h, placed.blankTail), "new blank line at EOF", "+");
    if (placed.at !== placed.expected) {
      const offset = (placed.at - placed.expected) * (opts.reverse ? -1 : 1);
      this.detail(`Hunk #${nr} succeeded at ${placed.at + 1} (offset ${offset} line${offset === 1 ? "" : "s"}).`);
    }
    if (placed.reduced) this.say(`Context reduced to (${placed.lead}/${placed.trail}) to apply fragment at ${placed.at + 1}`);
    return true;
  }

  private countMended(h: PatchHunk, p: FilePatch): void {
    const rule = this.whitespaceRule(p);
    for (const l of h.lines) {
      if (l[0] !== "+") continue;
      const line = l.slice(1);
      const mended = fixLine(line, rule);
      // The loss of a CR alone is not counted.
      if (mended !== line && mended !== line.replace(/\r\n$/, "\n")) this.wsMended++;
    }
  }

  private hash(text: BStr): Oid {
    const data = unbin(text);
    return this.repo ? this.repo.odb.hash("blob", data) : this.ctx.platform.hash("sha1", unbin(`blob ${data.length}\0`), data);
  }

  private applyBinary(text: BStr, p: FilePatch): BStr | null {
    const name = (p.newName ?? p.oldName)!;
    const size = this.repo?.algo.nullOid.length ?? 40;
    const full = (id: BStr): boolean => id.length === size && /^[0-9a-f]+$/i.test(id);
    if (!full(p.oldOid) || !full(p.newOid)) return this.refuse(`cannot apply binary patch to '${name}' without full index line`);
    if (p.oldName !== null) {
      const here = this.hash(text);
      if (here !== p.oldOid) return this.refuse(`the patch applies to '${name}' (${here}), which does not match the current contents.`);
    } else if (text !== "") return this.refuse(`the patch applies to an empty '${name}' but it is not empty`);
    if (isNullOid(p.newOid)) return "";
    if (this.repo?.odb.has(p.newOid)) {
      const o = this.repo.odb.tryRead(p.newOid);
      return o?.type === "blob" ? bin(o.data) : this.refuse(`the necessary postimage ${p.newOid} for '${name}' cannot be read`);
    }
    const change = p.binary?.forward;
    if (!change) return this.refuse(`missing binary patch data for '${name}'`);
    if (this.opts.reverse && !p.binary!.back) return this.refuse(`cannot reverse-apply a binary patch without the reverse hunk to '${name}'`);
    let data: Uint8Array;
    try {
      data = change.kind === "literal" ? change.data : applyDelta(unbin(text), change.data);
    } catch {
      return this.refuse(`binary patch does not apply to '${name}'`);
    }
    const result = bin(data);
    const got = this.hash(result);
    if (got !== p.newOid) return this.refuse(`binary patch to '${name}' creates incorrect result (expecting ${p.newOid}, got ${got})`);
    return result;
  }

  // ---- writing

  private writeOut(tasks: readonly Task[]): void {
    // Everything old goes first, so that names can be taken over.
    for (const t of tasks) if (!t.rejected) this.removeOld(t);
    for (const t of tasks) {
      if (t.rejected) continue;
      if (!t.patch.isDelete) this.create(t);
      this.rejects(t);
    }
  }

  private removeOld({ patch: p }: Task): void {
    if (p.isNew || p.isCopy || p.oldName === null) return;
    if (this.usesIndex) this.openIndex().remove(p.oldName);
    if (!this.opts.cached) this.files.remove(p.oldName, p.oldMode, p.isDelete === true || p.isRename);
  }

  private create(t: Task): void {
    const { opts } = this;
    const p = t.patch;
    const name = p.newName!;
    const mode = p.newMode || 0o100644;
    const data = unbin(t.result);
    if (!opts.cached) {
      try {
        this.files.write(name, mode, data);
      } catch (e) {
        if (e instanceof GitError) throw e;
        const why = isErrno(e, "EEXIST") && this.files.missing(name) === "ENOTDIR" ? { code: "ENOTDIR" } : e;
        this.error(`unable to write file '${name}' mode ${mode.toString(8)}: ${strerror(why)}`);
        throw new ExitError(128);
      }
    }
    if (!this.writesIndex) return;
    const ix = this.openIndex();
    if (t.stages) {
      ix.remove(name);
      t.stages.forEach((oid, i) => {
        if (oid !== null) this.addEntry(makeEntry(name, mode, oid, i + 1));
      });
      return;
    }
    if (!this.usesIndex) {
      if (!p.isNew) return;
      const e = makeEntry(name, mode, this.repo!.odb.write("blob", new Uint8Array(0)));
      e.intentToAdd = true;
      this.addEntry(e);
      return;
    }
    let oid: Oid;
    if (mode === MODE_GITLINK) {
      const m = /^Subproject commit ([0-9a-f]+)\n?$/.exec(t.result);
      if (!m) throw new PatchError(`corrupt patch for submodule ${name}`);
      oid = m[1]!;
    } else oid = this.repo!.odb.write("blob", data);
    const e = makeEntry(name, mode, oid);
    if (!opts.cached && mode !== MODE_GITLINK) {
      const st = this.files.lstat(name);
      if (!st) throw new PatchError(`unable to stat newly created file '${name}'`);
      fillStat(e, st);
    }
    this.addEntry(e);
  }

  private addEntry(e: IndexEntry): void {
    if (this.openIndex().add(e, { replace: false })) return;
    this.error(`'${e.path}' appears as both a file and as a directory`);
    throw new PatchError(`unable to add cache entry for ${e.path}`);
  }

  private rejects({ patch: p }: Task): void {
    const bad = p.hunks.filter((h) => h.rejected).length;
    if (!bad) {
      if (this.opts.verbosity > 0 || this.opts.reject) this.detail(`Applied patch ${this.shown(p)} cleanly.`);
      return;
    }
    if (p.newName === null) throw fatal("internal error");
    this.say(`Applying patch ${this.shown(p)} with ${count(bad, "reject")}...`);
    const name = p.newName;
    let out = `diff a/${name} b/${name}\t(rejected hunks)\n`;
    p.hunks.forEach((h, i) => {
      if (!h.rejected) {
        this.say(`Hunk #${i + 1} applied cleanly.`);
        return;
      }
      this.say(`Rejected hunk #${i + 1}.`);
      out += h.source.endsWith("\n") ? h.source : `${h.source}\n`;
    });
    const file = this.files.abs(`${name}.rej`);
    removeFile(this.ctx.fs, file);
    this.ctx.fs.writeFile(file, unbin(out));
  }

  private conflicts(tasks: readonly Task[]): boolean {
    const names = tasks.filter((t) => t.stages && !t.rejected).map((t) => t.patch.newName!).sort();
    if (names.length === 0) return false;
    for (const n of new Set(names)) this.say(`U ${n}`);
    this.pendingRerere = !this.opts.cached;
    return true;
  }
  private pendingRerere = false;

  /** Give earlier resolutions a chance once the index is written. */
  replay(): void {
    if (this.pendingRerere) runRerere(this.repo!);
  }

  private fakeAncestor(patches: readonly FilePatch[], file: BStr): void {
    const repo = this.repo!;
    const ix = new Index(repo, this.ctx.abs(file));
    for (const p of patches) {
      const name = p.oldName ?? p.newName!;
      if (p.isNew) continue;
      let oid: Oid | null = null;
      if (p.oldMode === MODE_GITLINK) oid = /^-Subproject commit ([0-9a-f]+)/.exec(p.hunks[0]?.lines[0] ?? "")?.[1] ?? null;
      else if (p.oldOid === "" && p.added + p.deleted === 0) {
        const e = this.openIndex().get(name);
        if (!e) throw new PatchError(`mode change for ${name}, which is not in current HEAD`);
        oid = e.oid;
      } else oid = this.blob(p.oldOid);
      if (oid === null) throw new PatchError(`sha1 information is lacking or useless (${name}).`);
      ix.add(makeEntry(name, p.oldMode || 0o100644, oid));
    }
    const lock = ix.lock();
    try {
      ix.writeTo(lock);
    } catch (e) {
      if (!isErrno(e) && !(e instanceof GitError)) throw e;
      throw new PatchError(`could not write temporary index to ${file}`);
    } finally {
      lock.rollback();
    }
  }

  /** The blob an index line names, when it is here. */
  blob(id: BStr): Oid | null {
    if (id === "") return null;
    return revisions(this.repo!).find(id, { want: "blob", quiet: true })?.oid ?? null;
  }
}

/** Without a repository only the parts of the path matter. */
const saneAnywhere = (name: BStr): boolean => !name.startsWith("/") && !name.split("/").some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git");

/** How far down in the input one of the lines of a hunk is; notes about missing newlines come in between. */
function inputLines(h: PatchHunk, nr: number): number {
  let at = 0;
  for (const l of h.source.split("\n").slice(1)) {
    at++;
    if (l[0] !== "\\" && --nr === 0) break;
  }
  return at;
}
