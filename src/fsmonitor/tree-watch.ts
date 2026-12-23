import { isDir, type FileSystem, type Watcher } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { isErrno, isMissing } from "../util/errors.js";

interface Dir {
  stop(): void;
  /** Null for directories we may not read. */
  readonly below: Map<BStr, Dir | null>;
}

export interface TreeEvents {
  /** Something happened to a path (relative to the top). */
  changed(path: BStr): void;
  /** `.git` or the top itself came or went. */
  shaken(): void;
  /** A directory cannot be watched. */
  failed(e: unknown): void;
}

/** Watches a work tree. What is inside of `.git` directories is left out. */
export class TreeWatch {
  private root: Dir | null = null;
  private readonly topName: BStr;

  constructor(
    private readonly fs: FileSystem,
    private readonly watcher: Watcher,
    private readonly top: BStr,
    private readonly on: TreeEvents,
  ) {
    this.topName = top.slice(top.lastIndexOf("/") + 1);
  }

  start(): void {
    this.stop();
    this.root = this.open("", false);
  }
  stop(): void {
    if (this.root) this.close(this.root);
    this.root = null;
  }

  /** Watch a directory and all below. The watch comes before the look at the contents, so nothing gets lost in between. */
  private open(path: BStr, announce: boolean): Dir | null {
    const abs = path === "" ? this.top : `${this.top}/${path}`;
    const dir: Dir = { below: new Map(), stop() {} };
    try {
      dir.stop = this.watcher.add(abs, (name, moved) => this.event(dir, path, name, moved));
      for (const e of this.fs.readdir(abs)) {
        const child = path === "" ? e.name : `${path}/${e.name}`;
        if (announce) this.on.changed(child);
        if (e.kind !== "dir" || e.name === ".git") continue;
        dir.below.set(e.name, this.open(child, announce));
      }
      return dir;
    } catch (e) {
      this.close(dir);
      if (isMissing(e)) this.on.shaken();
      else if (!isErrno(e, "EACCES")) throw e;
      return null;
    }
  }
  private close(d: Dir): void {
    d.stop();
    for (const b of d.below.values()) if (b) this.close(b);
  }

  private event(dir: Dir, path: BStr, name: BStr, moved: boolean): void {
    if (path === "") {
      if (name === ".git" || (moved && name === this.topName)) this.on.shaken();
      if (name === ".git") return;
    }
    const child = path === "" ? name : `${path}/${name}`;
    this.on.changed(child);
    const old = dir.below.get(name);
    if ((!moved && old !== null) || name === ".git") return;
    if (old) this.close(old);
    dir.below.delete(name);
    try {
      const st = this.fs.lstat(`${this.top}/${child}`);
      if (st && isDir(st.mode)) dir.below.set(name, this.open(child, true));
    } catch (e) {
      this.on.failed(e);
    }
  }
}
