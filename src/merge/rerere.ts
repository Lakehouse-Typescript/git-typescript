import { parseInteger } from "../config/config.js";
import type { Index, IndexEntry } from "../index/index.js";
import { S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, splitLines, unbin, type BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { fatal, GitError, isErrno, strerror } from "../util/errors.js";
import { exists, mkdirs, readDirOrEmpty, readText, removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import type { Pathspec } from "../worktree/pathspec.js";
import { WorkTree } from "../worktree/worktree.js";
import { FileMerger, MergeFailure } from "./driver.js";
import { plainDiff } from "./plain-diff.js";

/**
 * Remembering how conflicts were solved. Every conflict has an id made from
 * its two sides; rr-cache/<id> holds the file as it was (preimage) and as the
 * user left it (postimage), numbered when several files share the conflict.
 */

/** Which record a conflicted path belongs to. */
interface Slot {
  id: BStr;
  /** null: not chosen yet. */
  variant: number | null;
}

type Image = "preimage" | "postimage" | "thisimage";

const CACHE = "rr-cache";

export function rerereEnabled(repo: Repository): boolean {
  return repo.config.bool("rerere.enabled") ?? repo.ctx.fs.stat(repo.gitPath(CACHE)) !== null;
}

/** What every command about records does first: check the settings and make room for records. */
export function prepareRerere(repo: Repository): void {
  repo.config.bool("rerere.autoupdate");
  mkdirs(repo.ctx.fs, repo.gitPath(CACHE), (d) => repo.adjustShared(d, true));
}

/** What rewriting a file with conflicts to its canonical form gives. */
interface Conflicts {
  /** Digest of the sides of all conflicts, or null when there is none. */
  id: BStr | null;
  text: BStr;
}

/** Strips labels and ancestors from the conflicts of a file and sorts their sides. Null when the markers do not add up. */
function canonical(repo: Repository, text: BStr, size: number): Conflicts | null {
  const lines = splitLines(text);
  const sides: BStr[] = [];
  let at = 0;
  const marker = (line: BStr, c: string): boolean => {
    if (!line.startsWith(c.repeat(size))) return false;
    const next = line.charAt(size);
    return c === "<" || c === ">" ? next === " " : next !== "" && " \t\n\v\f\r".includes(next);
  };
  const conflict = (depth: number): BStr | null => {
    const side = { ours: "", base: "", theirs: "" };
    let now: keyof typeof side = "ours";
    while (at < lines.length) {
      const line = lines[at++]!;
      if (marker(line, "<")) {
        const inner = conflict(depth + 1);
        if (inner === null) return null;
        side[now === "ours" ? "ours" : "theirs"] += inner;
      } else if (marker(line, "|")) {
        if (now !== "ours") return null;
        now = "base";
      } else if (marker(line, "=")) {
        if (now === "theirs") return null;
        now = "theirs";
      } else if (marker(line, ">")) {
        if (now !== "theirs") return null;
        const [a, b] = side.ours <= side.theirs ? [side.ours, side.theirs] : [side.theirs, side.ours];
        if (depth === 0) sides.push(`${a}\0${b}\0`);
        return `${"<".repeat(size)}\n${a}${"=".repeat(size)}\n${b}${">".repeat(size)}\n`;
      } else side[now] += line;
    }
    return null;
  };
  let out = "";
  while (at < lines.length) {
    const line = lines[at++]!;
    if (!marker(line, "<")) {
      out += line;
      continue;
    }
    const c = conflict(0);
    if (c === null) return null;
    out += c;
  }
  return { id: sides.length ? repo.ctx.platform.hash(repo.algo.name, unbin(sides.join(""))) : null, text: out };
}

const isRegular = (e: IndexEntry | null): boolean => e !== null && (e.mode & S_IFMT) === S_IFREG;

/** Unmerged paths, split into the ones with two regular files and the rest. */
export function conflictedPaths(ix: Index): { text: BStr[]; other: BStr[] } {
  const text: BStr[] = [];
  const other: BStr[] = [];
  let last: BStr | null = null;
  for (const e of ix.rows) {
    if (e.stage === 0 || e.path === last) continue;
    last = e.path;
    const [, ours, theirs] = ix.stages(e.path);
    (isRegular(ours) && isRegular(theirs) ? text : other).push(e.path);
  }
  return { text, other };
}

/** The record store together with the list of conflicts being worked on (MERGE_RR). */
export class Rerere {
  private readonly slots = new Map<BStr, Slot>();
  private lock: LockFile | null = null;
  /** Say nothing about what is recorded and reused. */
  quiet = false;
  private readonly merger: FileMerger;
  private readonly wt: WorkTree;

  private constructor(private readonly repo: Repository) {
    this.merger = new FileMerger(repo);
    this.wt = new WorkTree(repo);
    this.load();
  }

  /** Null when the feature is off. With `locked` the list can be changed and must be saved or released. */
  static open(repo: Repository, locked: boolean): Rerere | null {
    if (!rerereEnabled(repo)) return null;
    // From here on it stays in use, also without the setting.
    mkdirs(repo.ctx.fs, repo.gitPath(CACHE), (d) => repo.adjustShared(d, true));
    const lock = locked ? takeLock(repo) : null;
    const r = new Rerere(repo);
    r.lock = lock;
    return r;
  }

  private load(): void {
    const text = readText(this.repo.ctx.fs, this.repo.gitPath("MERGE_RR"));
    if (text === null) return;
    const width = this.repo.algo.hexsz;
    for (const record of text.split("\0")) {
      if (record === "") continue;
      const m = new RegExp(`^([0-9a-f]{${width}})(?:\\.(\\d+))?\t([^]+)$`).exec(record);
      if (!m) throw fatal("corrupt MERGE_RR");
      this.slots.set(m[3]!, { id: m[1]!, variant: Number(m[2] ?? 0) });
    }
  }

  get paths(): BStr[] {
    return [...this.slots.keys()].sort();
  }

  save(): void {
    if (!this.lock) return;
    this.lock.write(this.paths.map((p) => `${this.name(this.slots.get(p)!)}\t${p}\0`).join(""));
    this.lock.commit();
    this.lock = null;
  }
  release(): void {
    this.lock?.rollback();
    this.lock = null;
  }

  private tell(text: BStr): void {
    if (!this.quiet) this.repo.ctx.err(text);
  }
  private name(s: Slot): BStr {
    return s.variant ? `${s.id}.${s.variant}` : s.id;
  }
  private file(s: Slot, image: Image, variant = s.variant ?? 0): BStr {
    return this.repo.gitPath(`${CACHE}/${s.id}/${image}${variant ? `.${variant}` : ""}`);
  }
  private has(s: Slot, image: Image, variant?: number): boolean {
    return exists(this.repo.ctx.fs, this.file(s, image, variant));
  }
  private variants(id: BStr): number[] {
    return variantsOf(this.repo, id);
  }

  private write(path: BStr, text: BStr): void {
    const { fs } = this.repo.ctx;
    mkdirs(fs, path.slice(0, path.lastIndexOf("/")), (d) => this.repo.adjustShared(d, true));
    fs.writeFile(path, unbin(text));
  }

  /** The working file in canonical form; null after telling why it cannot be used. */
  private look(path: BStr): Conflicts | null {
    const { ctx } = this.repo;
    let text: BStr;
    try {
      text = bin(ctx.fs.readFile(this.wt.abs(path)));
    } catch (e) {
      ctx.error(`could not open '${path}': ${strerror(e)}`);
      return null;
    }
    const c = canonical(this.repo, text, this.merger.markerSize(path));
    if (c === null) ctx.error(`could not parse conflict hunks in '${path}'`);
    return c;
  }

  /** Forget a record that never got a resolution. */
  private drop(s: Slot): void {
    if (s.variant === null) return;
    const { fs } = this.repo.ctx;
    if (!this.has(s, "postimage")) removeFile(fs, this.file(s, "preimage"));
    removeFile(fs, this.file(s, "thisimage"));
  }

  /** Record new conflicts and new resolutions, and apply the ones that are known. Returns the paths that were solved. */
  update(ix: Index): BStr[] {
    for (const path of conflictedPaths(ix).text) {
      const old = this.slots.get(path);
      const seen = this.look(path);
      if (old && !(seen !== null && seen.id === null)) {
        this.drop(old);
        this.slots.delete(path);
      }
      if (seen?.id) this.slots.set(path, { id: seen.id, variant: null });
    }
    return this.paths.filter((p) => this.settle(p));
  }

  /** True when an earlier resolution fits. */
  private settle(path: BStr): boolean {
    const { ctx } = this.repo;
    const s = this.slots.get(path)!;
    const seen = this.look(path);
    if (s.variant !== null && seen !== null && seen.id === null) {
      this.write(this.file(s, "postimage"), bin(ctx.fs.readFile(this.wt.abs(path))));
      this.tell(`Recorded resolution for '${path}'.\n`);
      this.slots.delete(path);
      return false;
    }
    if (seen === null) return false;
    for (const v of this.variants(s.id)) {
      if (!this.has(s, "preimage", v) || !this.has(s, "postimage", v)) continue;
      const solved = this.replay({ id: s.id, variant: v }, path, seen.text);
      if (solved === null) continue;
      ctx.fs.writeFile(this.wt.abs(path), solved);
      const now = Math.floor(ctx.platform.now() / 1000);
      ctx.fs.utimes(this.file(s, "postimage", v), now, now);
      if (s.variant !== null && s.variant !== v) this.drop(s);
      this.slots.delete(path);
      return true;
    }
    s.variant ??= this.freeVariant(s);
    this.write(this.file(s, "preimage"), seen.text);
    this.tell(`Recorded preimage for '${path}'\n`);
    return false;
  }

  private freeVariant(s: Slot): number {
    for (let v = 0; ; v++) if (!this.has(s, "preimage", v) && !this.has(s, "postimage", v)) return v;
  }

  /** Make the change from preimage to postimage in `text`. */
  private replay(s: Slot, path: BStr, text: BStr): Uint8Array | null {
    const { fs } = this.repo.ctx;
    this.write(this.file(s, "thisimage"), text);
    const read = (i: Image): Uint8Array => fs.readFile(this.file(s, i));
    try {
      const r = this.merger.merge(read("preimage"), unbin(text), read("postimage"), { path, labels: { base: "", ours: "", theirs: "" } });
      return r.status === "clean" ? r.text : null;
    } catch (e) {
      if (e instanceof MergeFailure) return null;
      throw e;
    }
  }

  /** Drop the resolutions of the conflicts the index records for matching paths. */
  forget(ix: Index, spec: Pathspec): void {
    ix = ix.clone();
    for (const path of [...(ix.resolveUndo?.keys() ?? [])]) if (spec.matches(path)) ix.unresolve(path);
    for (const path of conflictedPaths(ix).text) if (spec.matches(path)) this.forgetPath(ix, path);
  }

  private forgetPath(ix: Index, path: BStr): void {
    const { ctx, odb } = this.repo;
    const [base, ours, theirs] = ix.stages(path).map((e) => (e ? odb.read(e.oid).data : new Uint8Array(0)));
    const size = this.merger.markerSize(path);
    const merged = this.merger.merge(base!, ours!, theirs!, { path, labels: { base: "", ours: "ours", theirs: "theirs" } });
    const seen = canonical(this.repo, bin(merged.text), size);
    if (!seen?.id) {
      ctx.error(`could not parse conflict hunks in '${path}'`);
      return;
    }
    for (const v of this.variants(seen.id)) {
      const s: Slot = { id: seen.id, variant: v };
      if (!this.has(s, "preimage") || !this.has(s, "postimage")) continue;
      if (this.replay(s, path, seen.text) === null) continue;
      try {
        ctx.fs.unlink(this.file(s, "postimage"));
      } catch (e) {
        ctx.error(isErrno(e, "ENOENT") ? `no remembered resolution for '${path}'` : `cannot unlink '${this.repo.show(this.file(s, "postimage"))}': ${strerror(e)}`);
        return;
      }
      this.write(this.file(s, "preimage"), seen.text);
      ctx.err(`Updated preimage for '${path}'\n`);
      this.slots.set(path, s);
      ctx.err(`Forgot resolution for '${path}'\n`);
      return;
    }
    ctx.error(`no remembered resolution for '${path}'`);
  }

  /** Give up on everything that is being worked on. */
  clear(): void {
    const { fs } = this.repo.ctx;
    for (const s of this.slots.values()) {
      if (this.has(s, "postimage")) continue;
      this.drop(s);
      dropEmptyDir(this.repo, s.id);
    }
    removeFile(fs, this.repo.gitPath("MERGE_RR"));
    this.release();
  }

  /** Paths nobody has solved yet: records without an answer and what cannot be recorded. */
  remaining(ix: Index): BStr[] {
    const { text, other } = conflictedPaths(ix);
    const left = new Set([...this.paths, ...other]);
    for (const p of text) {
      const e = this.slots.get(p);
      if (!e) left.delete(p);
    }
    return [...left].sort();
  }

  /** Changes made since the conflict was recorded, for one path. */
  diff(path: BStr): BStr {
    const { ctx } = this.repo;
    const s = this.slots.get(path)!;
    const read = (f: BStr, shown: BStr): BStr => {
      try {
        return bin(ctx.fs.readFile(f));
      } catch (e) {
        ctx.error(`Could not stat ${shown}: ${strerror(e)}`);
        throw fatal(`unable to generate diff for '${this.repo.show(this.repo.gitPath(`${CACHE}/${this.name(s)}`))}'`);
      }
    };
    const pre = this.file(s, "preimage");
    const before = read(pre, this.repo.show(pre));
    return `--- a/${path}\n+++ b/${path}\n${plainDiff(before, read(this.wt.abs(path), path))}`;
  }
}

function takeLock(repo: Repository, wait = true): LockFile {
  const timeoutMs = repo.config.int("rerere.locktimeout") ?? 1000;
  return LockFile.take(repo.ctx, repo.gitPath("MERGE_RR"), { timeoutMs: !wait ? 0 : timeoutMs < 0 ? Infinity : timeoutMs });
}

function variantsOf(repo: Repository, id: BStr): number[] {
  const { fs } = repo.ctx;
  const dir = repo.gitPath(`${CACHE}/${id}`);
  if (fs.stat(dir) === null) return [];
  const found = new Set<number>();
  for (const e of fs.readdir(dir)) {
    const m = /^(?:preimage|postimage)(?:\.(\d+))?$/.exec(e.name);
    if (m) found.add(Number(m[1] ?? 0));
  }
  return [...found].sort((a, b) => a - b);
}

function dropEmptyDir(repo: Repository, id: BStr): void {
  try {
    repo.ctx.fs.rmdir(repo.gitPath(`${CACHE}/${id}`));
  } catch (e) {
    if (!isErrno(e, "ENOTEMPTY", "EEXIST", "ENOENT")) throw e;
  }
}

/** Remove records nobody needed for a while. With `skipLocked` a taken lock means there is nothing to do. */
export function rerereGc(repo: Repository, skipLocked = false): void {
  const { fs } = repo.ctx;
  if (!rerereEnabled(repo)) return;
  let lock: LockFile;
  try {
    lock = takeLock(repo, !skipLocked);
  } catch (e) {
    if (skipLocked && e instanceof GitError && e.code === "LOCKED") return;
    throw e;
  }
  try {
    const isStale = staleTest(repo);
    for (const id of recordIds(repo)) {
      for (const v of variantsOf(repo, id)) {
        if (!isStale(id, v)) continue;
        for (const i of ["postimage", "preimage", "thisimage"] as const) removeFile(fs, imagePath(repo, id, v, i));
      }
      dropEmptyDir(repo, id);
    }
  } finally {
    lock.rollback();
  }
}

/** How many records with ids that start with `prefix` would go. */
export function countStaleRecords(repo: Repository, prefix: BStr): number {
  const ids = recordIds(repo).filter((id) => id.startsWith(prefix));
  if (!ids.length || !rerereEnabled(repo)) return 0;
  const isStale = staleTest(repo);
  return ids.reduce((n, id) => n + variantsOf(repo, id).filter((v) => isStale(id, v)).length, 0);
}

const imagePath = (repo: Repository, id: BStr, variant: number, image: Image): BStr => repo.gitPath(`${CACHE}/${id}/${image}${variant ? `.${variant}` : ""}`);

function recordIds(repo: Repository): BStr[] {
  const hex = new RegExp(`^[0-9a-f]{${repo.algo.hexsz}}$`);
  return readDirOrEmpty(repo.ctx.fs, repo.gitPath(CACHE)).map((e) => e.name).filter((name) => hex.test(name));
}

/** Tells which records nobody needed for longer than the settings allow. */
function staleTest(repo: Repository): (id: BStr, variant: number) => boolean {
  const { fs, clock } = repo.ctx;
  const cutoff = (key: string, days: number): number => {
    const v = repo.config.get(key);
    const n = v === null || v === "" ? days : parseInteger(v);
    return typeof n === "number" ? clock.now() - n * 86400 : (parseExpiry(v!, clock) ?? clock.now() - days * 86400);
  };
  const resolved = cutoff("gc.rerereresolved", 60);
  const unresolved = cutoff("gc.rerereunresolved", 15);
  return (id, variant) => {
    const post = fs.stat(imagePath(repo, id, variant, "postimage"));
    const st = post ?? fs.stat(imagePath(repo, id, variant, "preimage"));
    return st !== null && st.mtimeSec < (post ? resolved : unresolved);
  };
}

/** What commands do after a merge stopped or a commit was made: apply and record. Failing to get the lock is an error. */
export function runRerere(repo: Repository, autoupdate: boolean | null = null, ix: Index = repo.readIndex(), quiet = false): void {
  const r = Rerere.open(repo, true);
  if (!r) return;
  r.quiet = quiet;
  try {
    const solved = r.update(ix);
    const stage = autoupdate ?? repo.config.bool("rerere.autoupdate", false)!;
    if (stage && solved.length) stagePaths(repo, solved);
    if (!quiet) for (const p of solved) repo.ctx.err(`${stage ? "Staged" : "Resolved"} '${p}' using previous resolution.\n`);
    r.save();
  } finally {
    r.release();
  }
}

function stagePaths(repo: Repository, paths: readonly BStr[]): void {
  const lock = repo.lockIndex();
  const ix = repo.readIndex();
  const wt = new WorkTree(repo);
  for (const p of paths) {
    const st = wt.lstat(p);
    if (st) ix.add(wt.entryFor(ix, p, st, { write: true }));
  }
  ix.writeTo(lock);
  lock.commit();
}

/** Forget which conflicts are being worked on; what is on record about them stays. */
export function leaveConflicts(repo: Repository): void {
  removeFile(repo.ctx.fs, repo.gitPath("MERGE_RR"));
}

/** Drop what is recorded about the conflicts of an operation that was given up. */
export function clearRerere(repo: Repository): void {
  Rerere.open(repo, true)?.clear();
}
