import type { Context } from "../context.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import { unbin, type BStr } from "../util/bytes.js";
import { GitError, isErrno, strerror } from "../util/errors.js";
import { followLinks, readText, removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { locateRef } from "./names.js";

export interface PackedRefsOptions {
  ctx: Context;
  commonDir: BStr;
  algo: HashAlgo;
  show: (path: BStr) => BStr;
  packedLockTimeout: () => number;
  peel: (oid: Oid) => Oid | null;
  adjust?: (path: BStr, isDirectory: boolean) => void;
  fsync?: boolean;
}

export interface PackedRef {
  name: BStr;
  oid: Oid;
  /** undefined when the file does not say. */
  peeled: Oid | null | undefined;
}
interface Snapshot {
  /** Sorted by name. */
  list: PackedRef[];
  map: Map<BStr, number>;
  stamp: string;
}

/** The packed-refs file: many refs in one sorted file, overruled by loose ones. */
export class PackedRefs {
  readonly path: BStr;
  private cache: Snapshot | null = null;
  constructor(private readonly o: PackedRefsOptions) {
    this.path = o.commonDir + "/packed-refs";
  }

  load(): Snapshot {
    const { fs } = this.o.ctx;
    const st = fs.stat(this.path);
    const stamp = st ? `${st.ino}:${st.size}:${st.mtimeSec}.${st.mtimeNsec}:${st.ctimeSec}.${st.ctimeNsec}` : "none";
    if (this.cache && this.cache.stamp === stamp) return this.cache;
    const list: PackedRef[] = [];
    const text = st ? readText(fs, this.path) : null;
    if (text) {
      const hexsz = this.o.algo.hexsz;
      let fully = false;
      let sorted = true;
      let at = 0;
      const bad = (l: BStr): GitError => new GitError("REF_INVALID", `unexpected line in ${this.o.show(this.path)}: ${l}`);
      while (at < text.length) {
        let nl = text.indexOf("\n", at);
        if (nl < 0) throw new GitError("REF_INVALID", `unterminated line in ${this.o.show(this.path)}: ${text.slice(at)}`);
        const c = text.charCodeAt(at);
        if (c === 35) {
          const l = text.slice(at, nl);
          if (l.startsWith("# pack-refs with:")) fully = / fully-peeled /.test(l + " ");
        } else if (c === 94) {
          const last = list[list.length - 1];
          if (!last || nl - at !== hexsz + 1) throw bad(text.slice(at, nl));
          last.peeled = text.slice(at + 1, nl);
        } else {
          if (text.charCodeAt(at + hexsz) !== 32) throw bad(text.slice(at, nl));
          const name = text.slice(at + hexsz + 1, nl);
          if (list.length && list[list.length - 1]!.name >= name) sorted = false;
          list.push({ name, oid: text.slice(at, at + hexsz), peeled: fully ? null : undefined });
        }
        at = nl + 1;
        nl = -1;
      }
      if (!sorted) list.sort((a, b) => cmp(a.name, b.name));
    }
    const map = new Map<BStr, number>();
    list.forEach((e, i) => map.set(e.name, i));
    return (this.cache = { list, map, stamp });
  }

  has(name: BStr): boolean {
    const at = locateRef(name);
    return at.kind === "shared" && this.load().map.has(at.name);
  }

  /** Lock the file. */
  edit(): PackedEdit {
    const lock = LockFile.take(this.o.ctx, this.path, { timeoutMs: this.o.packedLockTimeout() });
    this.cache = null;
    return new PackedEdit(this.o, this.path, lock, () => (this.cache = null));
  }
}

/** A new version of the file, put next to it first so that nothing can go wrong once refs start to change. */
export class PackedEdit {
  private readonly target: BStr;
  private staged = false;
  constructor(
    private readonly o: PackedRefsOptions,
    path: BStr,
    private readonly lock: LockFile,
    private readonly changed: () => void,
  ) {
    this.target = followLinks(o.ctx.fs, path) ?? path;
  }

  write(refs: PackedRef[]): void {
    const { fs } = this.o.ctx;
    const out: BStr[] = ["# pack-refs with: peeled fully-peeled sorted \n"];
    for (const e of refs.sort((a, b) => cmp(a.name, b.name))) {
      out.push(`${e.oid} ${e.name}\n`);
      const peeled = e.peeled === undefined ? this.o.peel(e.oid) : e.peeled;
      if (peeled) out.push(`^${peeled}\n`);
    }
    const path = this.target + ".new";
    let fd: number;
    try {
      fd = fs.open(path, "wx", 0o666);
    } catch (e) {
      throw new GitError("REF_CONFLICT", `unable to create file ${path}: ${strerror(e)}`, { cause: e });
    }
    this.staged = true;
    try {
      fs.write(fd, unbin(out.join("")));
      if (this.o.fsync) this.o.ctx.sync(fd);
    } catch (e) {
      throw isErrno(e) ? new GitError("FATAL", `error closing file ${path}: ${strerror(e)}`, { cause: e }) : e;
    } finally {
      fs.close(fd);
    }
  }

  commit(): void {
    if (this.staged) {
      this.o.ctx.fs.rename(this.target + ".new", this.target);
      this.staged = false;
      this.o.adjust?.(this.target, false);
      this.changed();
    }
    this.lock.rollback();
  }
  rollback(): void {
    if (this.staged) removeFile(this.o.ctx.fs, this.target + ".new");
    this.staged = false;
    this.lock.rollback();
  }
}

const cmp = (a: BStr, b: BStr): number => (a < b ? -1 : a > b ? 1 : 0);
