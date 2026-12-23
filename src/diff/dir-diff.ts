import type { Oid } from "../objects/hash.js";
import { MODE_FILE } from "../objects/tree.js";
import { isReg, S_IFGITLINK, S_IFLNK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { mkdirs, removeTree } from "../util/fsutil.js";
import { WorkTree } from "../worktree/worktree.js";
import { dirname, normalizeAbs } from "../util/paths.js";
import { makeTempDir } from "./tempfile.js";

/** Lays out the two sides of a diff in directories, for programs that compare whole directories. */

export interface Change {
  oldMode: number;
  newMode: number;
  oldOid: Oid;
  newOid: Oid;
  status: string;
  oldPath: BStr;
  newPath: BStr;
}

/** Read what `diff --raw -z` prints, up to the first thing that is something else; that is the `odd` character. */
export function parseRaw(text: BStr): { changes: Change[]; odd: BStr | null } {
  const changes: Change[] = [];
  const line = /:([0-7]+) ([0-7]+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*\0([^\0]*)\0/y;
  for (let at = 0; at < text.length; ) {
    line.lastIndex = at;
    const m = line.exec(text);
    if (!m) return { changes, odd: text[at]! };
    at = line.lastIndex;
    const [, oldMode, newMode, oldOid, newOid, status, oldPath] = m as unknown as BStr[];
    let newPath = oldPath!;
    if (status === "R" || status === "C") {
      const end = text.indexOf("\0", at);
      newPath = text.slice(at, end);
      at = end + 1;
    }
    changes.push({ oldMode: parseInt(oldMode!, 8), newMode: parseInt(newMode!, 8), oldOid: oldOid!, newOid: newOid!, status: status!, oldPath: oldPath!, newPath });
  }
  return { changes, odd: null };
}

interface FileState {
  content: Oid;
  executable: boolean;
}

export class DirDiff {
  private readonly dir: BStr;
  private readonly forget: () => void;
  private readonly wt: WorkTree;
  /** Files that stand for one of the work tree, and how that one was. */
  private readonly borrowed = new Map<BStr, FileState>();

  /** `links`: files of the work tree are linked and not copied. */
  constructor(
    private readonly repo: Repository,
    private readonly links: boolean,
  ) {
    const { ctx } = repo;
    this.wt = new WorkTree(repo);
    this.dir = normalizeAbs(makeTempDir(ctx, "git-difftool."));
    this.forget = ctx.onExit(() => this.remove());
    ctx.fs.mkdir(this.left, 0o700);
    ctx.fs.mkdir(this.right, 0o700);
  }
  get left(): BStr {
    return `${this.dir}/left`;
  }
  get right(): BStr {
    return `${this.dir}/right`;
  }

  /** Put both sides of a change in place. False after a complaint. */
  add(c: Change): boolean {
    if (c.status === "U") return true;
    if (c.oldMode && !this.put(this.left, c.oldPath, c.oldMode, c.oldOid)) return false;
    if (!c.newMode) return true;
    return this.borrow(c) || this.put(this.right, c.newPath, c.newMode, c.newOid);
  }

  /** Use the file of the work tree when it is the new side, so that it can be edited. */
  private borrow({ newPath: path, newMode, newOid }: Change): boolean {
    const { wt, repo } = this;
    const { fs } = repo.ctx;
    if (!isReg(newMode)) return false;
    const st = wt.lstat(path);
    if (!st || !isReg(st.mode) || (newOid !== repo.algo.nullOid && wt.hashFile(path, st) !== newOid)) return false;
    const to = this.place(this.right, path);
    if (this.links) fs.symlink(wt.abs(path), to);
    else fs.writeFile(to, fs.readFile(wt.abs(path)), { mode: st.mode & 0o777 });
    this.borrowed.set(path, this.state(wt.abs(path))!);
    return true;
  }

  private put(side: BStr, path: BStr, mode: number, oid: Oid): boolean {
    const { repo, wt } = this;
    const type = mode & S_IFMT;
    const missing = oid === repo.algo.nullOid;
    // Programs would follow links and enter submodules, so these are files that tell about them.
    if (type === S_IFGITLINK || type === S_IFLNK) {
      const text = type === S_IFGITLINK ? `Subproject commit ${oid}` : bin(missing ? wt.readRaw(path, wt.lstat(path)!) : repo.odb.read(oid).data);
      repo.ctx.fs.writeFile(this.place(side, path), unbin(`${text}\n`), { mode: 0o644 });
      return true;
    }
    const data = repo.odb.tryRead(oid)?.data;
    if (!data) {
      repo.ctx.error(`unable to read sha1 file of ${path} (${oid})`);
      repo.ctx.error(`could not write '${path}'`);
      return false;
    }
    wt.writeBlob(this.place(side, path), path, mode & 0o111 ? mode : MODE_FILE, data);
    return true;
  }
  private place(side: BStr, path: BStr): BStr {
    const abs = `${side}/${path}`;
    mkdirs(this.repo.ctx.fs, dirname(abs));
    return abs;
  }

  /** How a file is now; null when it is no regular one. */
  private state(abs: BStr): FileState | null {
    const { ctx, odb } = this.repo;
    const st = ctx.fs.lstat(abs);
    return st && isReg(st.mode) ? { content: odb.hash("blob", ctx.fs.readFile(abs)), executable: (st.mode & 0o100) !== 0 } : null;
  }

  /** Bring what was edited back to the work tree and clean up. False when files there were edited too: then everything is left as it is. */
  finish(): boolean {
    const { ctx } = this.repo;
    const { fs } = ctx;
    let clean = true;
    for (const [path, before] of this.borrowed) {
      const from = `${this.right}/${path}`;
      const edited = this.state(from);
      if (!edited || (!this.links && same(edited, before))) continue;
      const to = this.wt.abs(path);
      const now = this.state(to);
      if (now && same(now, before)) {
        fs.unlink(to);
        fs.writeFile(to, fs.readFile(from), { flag: "wx", mode: fs.lstat(from)!.mode & 0o777 });
        continue;
      }
      ctx.warning(`both files modified: '${to}' and '${from}'.`);
      ctx.warning("working tree file has been left.");
      ctx.warning("");
      clean = false;
    }
    if (clean) this.remove();
    else {
      ctx.warning(`temporary files exist in '${this.dir}'.`);
      ctx.warning("you may want to cleanup or recover these.");
    }
    this.forget();
    return clean;
  }

  private remove(): void {
    removeTree(this.repo.ctx.fs, this.dir);
  }
}

const same = (a: FileState, b: FileState): boolean => a.content === b.content && a.executable === b.executable;
