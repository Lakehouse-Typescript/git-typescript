import type { BStr } from "../util/bytes.js";
import { S_IFDIR, S_IFLNK, S_IFMT, S_IFREG, type DirEntry, type FileSystem, type OpenFlags, type Stat } from "./types.js";

/** A POSIX-like file system held in memory, with a journal so that a store can keep a copy elsewhere. */

export class FsError extends Error {
  constructor(
    readonly code: string,
    readonly syscall: string,
    readonly path: BStr,
  ) {
    super(`${code}: ${MESSAGES[code] ?? "error"}, ${syscall} '${path}'`);
  }
}
const MESSAGES: Record<string, string> = {
  ENOENT: "no such file or directory",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  EEXIST: "file already exists",
  ENOTEMPTY: "directory not empty",
  EINVAL: "invalid argument",
  ELOOP: "too many symbolic links encountered",
  EBADF: "bad file descriptor",
};

interface Node {
  ino: number;
  mode: number;
  nlink: number;
  mtime: number;
  ctime: number;
  /** File content; only the first `size` bytes count. */
  data: Uint8Array;
  size: number;
  children: Map<BStr, Node> | null;
  target: BStr;
}

/** One change, in terms of inodes, as handed to a store. */
export type FsChange =
  | { type: "node"; ino: number; mode: number; mtime: number; ctime: number; data: Uint8Array | null; target: BStr; children: [BStr, number][] | null }
  | { type: "gone"; ino: number };

const EMPTY = new Uint8Array(0);
const MAX_LINKS = 40;

export class MemoryFileSystem implements FileSystem {
  private nodes = new Map<number, Node>();
  private root: Node;
  private nextIno = 2;
  private nextFd = 100;
  private readonly fds = new Map<number, { node: Node; pos: number; append: boolean }>();
  /** Inodes that changed since the store last looked. */
  private readonly dirty = new Set<number>();
  private onChange: (() => void) | null = null;
  private last = 0;

  constructor(
    private readonly clock: () => number = () => Date.now(),
    private readonly ids: { uid: number; gid: number } = { uid: 0, gid: 0 },
  ) {
    this.root = this.make(S_IFDIR | 0o755, 1);
  }

  private make(mode: number, ino = this.nextIno++): Node {
    const now = this.tick();
    const n: Node = { ino, mode, nlink: (mode & S_IFMT) === S_IFDIR ? 2 : 1, mtime: now, ctime: now, data: EMPTY, size: 0, children: (mode & S_IFMT) === S_IFDIR ? new Map() : null, target: "" };
    this.nodes.set(ino, n);
    this.touch(n);
    return n;
  }
  /** Milliseconds with a fraction, always moving forward, so that later writes are visibly later. */
  private tick(): number {
    const t = this.clock();
    this.last = t > this.last ? t : this.last + 0.001;
    return this.last;
  }
  private touch(n: Node): void {
    this.dirty.add(n.ino);
    this.onChange?.();
  }

  private walk(path: BStr, call: string, follow = true): Node {
    const n = this.find(path, call, follow);
    if (!n) throw new FsError("ENOENT", call, path);
    return n;
  }
  /** Null when the last component is missing; parents that are missing throw. */
  private find(path: BStr, call: string, follow: boolean, depth = 0): Node | null {
    if (depth > MAX_LINKS) throw new FsError("ELOOP", call, path);
    const parts = path.split("/");
    const stack: Node[] = [this.root];
    const names: BStr[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const at = stack[stack.length - 1]!;
      if (p === "" || p === ".") {
        if (p === "" && i === parts.length - 1 && i > 0 && !at.children) throw new FsError("ENOTDIR", call, path);
        continue;
      }
      if (!at.children) throw new FsError("ENOTDIR", call, path);
      if (p === "..") {
        if (stack.length > 1) {
          stack.pop();
          names.pop();
        }
        continue;
      }
      const c = at.children.get(p);
      const lastOne = parts.slice(i + 1).every((x) => x === "");
      if (!c) {
        if (lastOne) return null;
        throw new FsError("ENOENT", call, path);
      }
      if ((c.mode & S_IFMT) === S_IFLNK && (!lastOne || follow || i < parts.length - 1)) {
        const rest = parts.slice(i + 1).join("/");
        const base = c.target.startsWith("/") ? c.target : `/${names.join("/")}/${c.target}`;
        return this.find(rest === "" ? base : `${base}/${rest}`, call, follow, depth + 1);
      }
      stack.push(c);
      names.push(p);
    }
    return stack[stack.length - 1]!;
  }
  private parentOf(path: BStr, call: string): { dir: Node; name: BStr } {
    const clean = path.replace(/\/+$/, "");
    const slash = clean.lastIndexOf("/");
    const name = clean.slice(slash + 1);
    if (name === "" || name === "." || name === "..") throw new FsError("EINVAL", call, path);
    const dir = this.walk(slash <= 0 ? "/" : clean.slice(0, slash), call);
    if (!dir.children) throw new FsError("ENOTDIR", call, path);
    return { dir, name };
  }
  private changed(dir: Node): void {
    dir.mtime = dir.ctime = this.tick();
    this.touch(dir);
  }
  private statOf(n: Node): Stat {
    const sec = (t: number): number => Math.floor(t / 1000);
    const nsec = (t: number): number => Math.floor((t % 1000) * 1000) * 1000;
    return {
      mode: n.mode,
      size: n.children ? 4096 : (n.mode & S_IFMT) === S_IFLNK ? n.target.length : n.size,
      mtimeSec: sec(n.mtime),
      mtimeNsec: nsec(n.mtime),
      ctimeSec: sec(n.ctime),
      ctimeNsec: nsec(n.ctime),
      dev: 1,
      ino: n.ino,
      uid: this.ids.uid,
      gid: this.ids.gid,
      nlink: n.nlink,
    };
  }
  private quietly(f: () => Node | null): Stat | null {
    try {
      const n = f();
      return n ? this.statOf(n) : null;
    } catch (e) {
      if (e instanceof FsError && (e.code === "ENOENT" || e.code === "ENOTDIR")) return null;
      throw e;
    }
  }
  private setData(n: Node, data: Uint8Array, size = data.length): void {
    n.data = data;
    n.size = size;
    n.mtime = n.ctime = this.tick();
    this.touch(n);
  }
  private release(n: Node): void {
    if (--n.nlink > 0) {
      this.touch(n);
      return;
    }
    this.nodes.delete(n.ino);
    this.touch(n);
  }

  stat(path: BStr): Stat | null {
    return this.quietly(() => this.find(path, "stat", true));
  }
  lstat(path: BStr): Stat | null {
    return this.quietly(() => this.find(path, "lstat", false));
  }
  readFile(path: BStr): Uint8Array {
    const n = this.walk(path, "open");
    if (n.children) throw new FsError("EISDIR", "read", path);
    return n.data.slice(0, n.size);
  }
  writeFile(path: BStr, data: Uint8Array, opts: { flag?: OpenFlags; mode?: number } = {}): void {
    const n = this.openNode(path, opts.flag ?? "w", opts.mode ?? 0o666);
    if (opts.flag?.startsWith("a")) {
      const joined = new Uint8Array(n.size + data.length);
      joined.set(n.data.subarray(0, n.size));
      joined.set(data, n.size);
      this.setData(n, joined);
    } else this.setData(n, data.slice());
  }
  readdir(path: BStr): DirEntry[] {
    const n = this.walk(path, "scandir");
    if (!n.children) throw new FsError("ENOTDIR", "scandir", path);
    return [...n.children].map(([name, c]) => {
      const t = c.mode & S_IFMT;
      return { name, kind: t === S_IFDIR ? "dir" : t === S_IFLNK ? "symlink" : t === S_IFREG ? "file" : "other" };
    });
  }
  mkdir(path: BStr, mode = 0o777): void {
    if (path.replace(/\/+$/, "") === "") throw new FsError("EEXIST", "mkdir", path);
    const { dir, name } = this.parentOf(path, "mkdir");
    if (dir.children!.has(name)) throw new FsError("EEXIST", "mkdir", path);
    dir.children!.set(name, this.make(S_IFDIR | (mode & 0o7777 & ~0o022)));
    dir.nlink++;
    this.changed(dir);
  }
  rmdir(path: BStr): void {
    const { dir, name } = this.parentOf(path, "rmdir");
    const n = dir.children!.get(name);
    if (!n) throw new FsError("ENOENT", "rmdir", path);
    if (!n.children) throw new FsError("ENOTDIR", "rmdir", path);
    if (n.children.size) throw new FsError("ENOTEMPTY", "rmdir", path);
    dir.children!.delete(name);
    dir.nlink--;
    n.nlink = 1;
    this.release(n);
    this.changed(dir);
  }
  unlink(path: BStr): void {
    const { dir, name } = this.parentOf(path, "unlink");
    const n = dir.children!.get(name);
    if (!n) throw new FsError("ENOENT", "unlink", path);
    if (path.endsWith("/")) throw new FsError("ENOTDIR", "unlink", path);
    if (n.children) throw new FsError("EISDIR", "unlink", path);
    dir.children!.delete(name);
    this.release(n);
    this.changed(dir);
  }
  rename(from: BStr, to: BStr): void {
    const a = this.parentOf(from, "rename");
    const b = this.parentOf(to, "rename");
    const n = a.dir.children!.get(a.name);
    if (!n) throw new FsError("ENOENT", "rename", from);
    const old = b.dir.children!.get(b.name);
    if (old === n) return;
    if (!n.children && (from.endsWith("/") || to.endsWith("/"))) throw new FsError("ENOTDIR", "rename", to);
    if (n.children) for (let up: Node | null = b.dir; up; up = this.upOf(up)) if (up === n) throw new FsError("EINVAL", "rename", from);
    if (old) {
      let above = false;
      for (let up: Node | null = a.dir; up && old.children; up = this.upOf(up)) above ||= up === old;
      if (old.children?.size && (n.children || above)) throw new FsError("ENOTEMPTY", "rename", to);
      if (old.children && !n.children) throw new FsError("EISDIR", "rename", to);
      if (!old.children && n.children) throw new FsError("ENOTDIR", "rename", to);
      if (old.children) {
        old.nlink = 1;
        b.dir.nlink--;
      }
      this.release(old);
    }
    a.dir.children!.delete(a.name);
    b.dir.children!.set(b.name, n);
    if (n.children && a.dir !== b.dir) {
      a.dir.nlink--;
      b.dir.nlink++;
    }
    n.ctime = this.tick();
    this.touch(n);
    this.changed(a.dir);
    if (a.dir !== b.dir) this.changed(b.dir);
  }
  private upOf(dir: Node): Node | null {
    if (dir === this.root) return null;
    for (const n of this.nodes.values()) if (n.children) for (const c of n.children.values()) if (c === dir) return n;
    return null;
  }
  link(existing: BStr, path: BStr): void {
    const n = this.walk(existing, "link", false);
    const { dir, name } = this.parentOf(path, "link");
    if (dir.children!.has(name)) throw new FsError("EEXIST", "link", path);
    n.nlink++;
    n.ctime = this.tick();
    dir.children!.set(name, n);
    this.touch(n);
    this.changed(dir);
  }
  symlink(target: BStr, path: BStr): void {
    if (target === "") throw new FsError("ENOENT", "symlink", path);
    const { dir, name } = this.parentOf(path, "symlink");
    if (dir.children!.has(name)) throw new FsError("EEXIST", "symlink", path);
    const n = this.make(S_IFLNK | 0o777);
    n.target = target;
    dir.children!.set(name, n);
    this.changed(dir);
  }
  readlink(path: BStr): BStr {
    const n = this.walk(path, "readlink", false);
    if ((n.mode & S_IFMT) !== S_IFLNK) throw new FsError("EINVAL", "readlink", path);
    return n.target;
  }
  chmod(path: BStr, mode: number): void {
    const n = this.walk(path, "chmod");
    n.mode = (n.mode & S_IFMT) | (mode & 0o7777);
    n.ctime = this.tick();
    this.touch(n);
  }
  utimes(path: BStr, _atimeSec: number, mtimeSec: number): void {
    const n = this.walk(path, "utime");
    n.mtime = mtimeSec * 1000;
    n.ctime = this.tick();
    this.touch(n);
  }
  realpath(path: BStr): BStr {
    let depth = 0;
    let todo = path.split("/").filter((p) => p !== "" && p !== ".");
    let done: BStr[] = [];
    while (todo.length) {
      const p = todo.shift()!;
      if (p === "..") {
        done.pop();
        continue;
      }
      const here = `/${[...done, p].join("/")}`;
      const n = this.walk(here, "lstat", false);
      if ((n.mode & S_IFMT) === S_IFLNK) {
        if (++depth > MAX_LINKS) throw new FsError("ELOOP", "realpath", path);
        if (n.target.startsWith("/")) done = [];
        todo = [...n.target.split("/").filter((x) => x !== "" && x !== "."), ...todo];
      } else done.push(p);
    }
    return "/" + done.join("/");
  }
  access(path: BStr, mode: number): boolean {
    const st = this.stat(path);
    if (!st) return false;
    return (mode & 1) === 0 || (st.mode & 0o111) !== 0 || (st.mode & S_IFMT) === S_IFDIR;
  }

  private openNode(path: BStr, flags: OpenFlags, mode: number): Node {
    let n = this.find(path, "open", true);
    if (n) {
      if (flags === "wx" || flags === "wx+") throw new FsError("EEXIST", "open", path);
      if (n.children && flags !== "r") throw new FsError("EISDIR", "open", path);
      if (flags === "w") this.setData(n, EMPTY);
      return n;
    }
    if (flags === "r" || flags === "r+") throw new FsError("ENOENT", "open", path);
    if (path.endsWith("/")) throw new FsError("EISDIR", "open", path);
    let at = path;
    // A dangling symlink is created where it points.
    for (let i = 0; i < MAX_LINKS; i++) {
      const { dir, name } = this.parentOf(at, "open");
      const l = dir.children!.get(name);
      if (!l) {
        n = this.make(S_IFREG | (mode & 0o7777 & ~0o022));
        dir.children!.set(name, n);
        this.changed(dir);
        return n;
      }
      at = l.target.startsWith("/") ? l.target : `${at.slice(0, at.lastIndexOf("/"))}/${l.target}`;
    }
    throw new FsError("ELOOP", "open", path);
  }
  open(path: BStr, flags: OpenFlags, mode = 0o666): number {
    const node = this.openNode(path, flags, mode);
    const fd = this.nextFd++;
    this.fds.set(fd, { node, pos: 0, append: flags.startsWith("a") });
    return fd;
  }
  private file(fd: number, call: string): { node: Node; pos: number; append: boolean } {
    const f = this.fds.get(fd);
    if (!f) throw new FsError("EBADF", call, "");
    return f;
  }
  close(fd: number): void {
    this.file(fd, "close");
    this.fds.delete(fd);
  }
  read(fd: number, buf: Uint8Array, offset: number, length: number, position: number | null): number {
    const f = this.file(fd, "read");
    if (f.node.children) throw new FsError("EISDIR", "read", "");
    const from = position ?? f.pos;
    const n = Math.max(0, Math.min(length, f.node.size - from));
    if (n) buf.set(f.node.data.subarray(from, from + n), offset);
    if (position === null) f.pos += n;
    return n;
  }
  write(fd: number, buf: Uint8Array, offset = 0, length = buf.length - offset, position: number | null = null): number {
    const f = this.file(fd, "write");
    const n = f.node;
    const at = f.append ? n.size : (position ?? f.pos);
    const end = at + length;
    let data = n.data;
    if (end > data.length) {
      // Doubling keeps long appends linear.
      data = new Uint8Array(Math.max(end, data.length * 2, 256));
      data.set(n.data.subarray(0, n.size));
    }
    data.set(buf.subarray(offset, offset + length), at);
    this.setData(n, data, Math.max(n.size, end));
    if (position === null) f.pos = end;
    return length;
  }
  ftruncate(fd: number, size: number): void {
    const { node } = this.file(fd, "ftruncate");
    const d = new Uint8Array(size);
    d.set(node.data.subarray(0, Math.min(size, node.size)));
    this.setData(node, d);
  }
  fstat(fd: number): Stat {
    return this.statOf(this.file(fd, "fstat").node);
  }
  fsync(_fd: number): void {}

  // ---- keeping a copy

  /** Call `f` after every change; used by stores to schedule a save. */
  watch(f: (() => void) | null): void {
    this.onChange = f;
  }
  /** What changed since the last call. */
  takeChanges(): FsChange[] {
    const out: FsChange[] = [];
    for (const ino of this.dirty) {
      const n = this.nodes.get(ino);
      if (!n) out.push({ type: "gone", ino });
      else
        out.push({
          type: "node",
          ino,
          mode: n.mode,
          mtime: n.mtime,
          ctime: n.ctime,
          data: (n.mode & S_IFMT) === S_IFREG ? n.data.slice(0, n.size) : null,
          target: n.target,
          children: n.children ? [...n.children].map(([k, c]) => [k, c.ino]) : null,
        });
    }
    this.dirty.clear();
    return out;
  }
  /** Replace everything with what a store kept. */
  load(changes: Iterable<FsChange>): void {
    const kept = new Map<number, Extract<FsChange, { type: "node" }>>();
    for (const c of changes) if (c.type === "node") kept.set(c.ino, c);
    if (!kept.has(1)) return;
    this.nodes = new Map();
    for (const c of kept.values()) {
      this.nodes.set(c.ino, { ino: c.ino, mode: c.mode, nlink: c.children ? 2 : 0, mtime: c.mtime, ctime: c.ctime, data: c.data ?? EMPTY, size: c.data?.length ?? 0, children: c.children ? new Map() : null, target: c.target });
      this.nextIno = Math.max(this.nextIno, c.ino + 1);
      this.last = Math.max(this.last, c.mtime, c.ctime);
    }
    for (const c of kept.values()) {
      const dir = this.nodes.get(c.ino)!;
      for (const [name, ino] of c.children ?? []) {
        const child = this.nodes.get(ino);
        if (!child) continue;
        dir.children!.set(name, child);
        if (child.children) dir.nlink++;
        else child.nlink++;
      }
    }
    this.root = this.nodes.get(1)!;
    // A save that was cut short can leave files nothing points to.
    for (const n of [...this.nodes.values()]) if (n.nlink === 0) this.nodes.delete(n.ino);
    this.dirty.clear();
  }
}
