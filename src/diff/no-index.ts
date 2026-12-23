import type { Context } from "../context.js";
import { isDir, isLnk, S_IFMT, type Stat } from "../platform/types.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import type { LooseFiles } from "../worktree/loose-files.js";
import type { Pathspec } from "../worktree/pathspec.js";
import type { DiffOptions } from "./options.js";
import { baseName } from "./rename.js";
import type { DiffPair, DiffSide } from "./types.js";

/** Comparing two files or directories that need not belong to a repository. */

const S_IFIFO = 0o010000;
type Found = Stat | "stdin" | "missing" | null;
const isPipe = (s: Found): boolean => s !== null && typeof s === "object" && (s.mode & S_IFMT) === S_IFIFO;
const isDirectory = (s: Found): boolean => s !== null && typeof s === "object" && isDir(s.mode);

const join = (dir: BStr, name: BStr): BStr => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);

interface Place {
  name: BStr;
  /** null: nothing there. */
  stat: Found;
}

export class FileComparison {
  private readonly nullOid: BStr;
  private readonly pairs: DiffPair[] = [];
  constructor(
    private readonly ctx: Context,
    private readonly opts: DiffOptions,
    private readonly files: () => LooseFiles,
  ) {
    this.nullOid = opts.repo?.algo.nullOid ?? "0".repeat(40);
  }

  /** Pairs for the two paths. `paths` limits what is compared below directories, and is asked for only then. */
  compare(first: BStr, second: BStr, paths: (directories: boolean) => Pathspec | null): DiffPair[] {
    let a = this.place(first, true);
    let b = this.place(second, true);
    const leads = [a, b].map((p) => this.leadsToDirectory(p));
    if (leads[0] !== leads[1]) {
      // A file against a directory means the file of that name in there.
      const [file, dir] = leads[0] ? [b, a] : [a, b];
      if (file.stat === "stdin") throw fatal("cannot compare stdin to a directory");
      if (isPipe(file.stat)) throw fatal("cannot compare a named pipe to a directory");
      const inside = this.place(join(dir.name, baseName(file.name)), true);
      if (dir === a) a = inside;
      else b = inside;
    }
    const spec = paths(isDirectory(a.stat) && isDirectory(b.stat));
    for (const p of [a, b]) {
      if (p.stat !== "missing") continue;
      this.ctx.error(`Could not access '${p.name}'`);
      throw new ExitError(1);
    }
    this.walk(a, b, "", spec);
    return this.pairs;
  }

  private leadsToDirectory(p: Place): boolean {
    if (p.stat === null || typeof p.stat === "string") return false;
    const st = isLnk(p.stat.mode) ? this.ctx.fs.stat(this.ctx.abs(p.name)) : p.stat;
    return isDirectory(st);
  }

  private place(name: BStr, given: boolean): Place {
    if (name === "/dev/null") return { name, stat: null };
    if (given && name === "-") return { name, stat: "stdin" };
    const path = this.path(name);
    const st = this.ctx.fs.lstat(path);
    if (!st) return { name, stat: "missing" };
    if (given && isLnk(st.mode)) {
      const target = this.ctx.fs.stat(path);
      if (target && isPipe(target)) return { name, stat: target };
    }
    return { name, stat: st };
  }

  /** With "/" at the end a link is followed. */
  private path(name: BStr): BStr {
    const path = this.ctx.abs(name);
    return name.endsWith("/") && !path.endsWith("/") ? path + "/" : path;
  }

  private side(p: Place): DiffSide {
    const { ctx } = this;
    const { stat, name } = p;
    const none = { path: name, mode: 0, oid: this.nullOid, dirty: 0 };
    if (stat === null || stat === "missing") return { ...none, path: "/dev/null" };
    if (stat === "stdin") {
      const data = ctx.stdin.readAll();
      return { ...none, mode: 0o100644, hashed: this.nullOid, data };
    }
    const path = ctx.abs(name);
    const link = isLnk(stat.mode);
    const mode = link ? 0o120000 : stat.mode & 0o100 ? 0o100755 : 0o100644;
    if (isPipe(stat)) return { ...none, mode, hashed: this.nullOid, data: ctx.fs.readFile(path) };
    return { ...none, mode, file: name, read: () => (link ? unbin(ctx.fs.readlink(path)) : this.files().clean(name, ctx.fs.readFile(path), "warn")) };
  }

  private add(a: Place, b: Place): void {
    if (this.opts.reverse) [a, b] = [b, a];
    const one = this.side(a);
    const two = this.side(b);
    if (one.mode === 0 && two.mode === 0) return;
    const status = one.mode === 0 ? "A" : two.mode === 0 ? "D" : (one.mode & S_IFMT) !== (two.mode & S_IFMT) ? "T" : "M";
    if (status === "M" && one.mode === two.mode && this.equal(one, two)) return;
    this.pairs.push({ one, two, status, score: 0 });
  }

  private equal(a: DiffSide, b: DiffSide): boolean {
    a.data ??= a.read!();
    b.data ??= b.read!();
    return a.data.length === b.data.length && bin(a.data) === bin(b.data);
  }

  private walk(a: Place, b: Place, below: BStr, spec: Pathspec | null): void {
    const nothing: Place = { name: "/dev/null", stat: null };
    const dirA = isDirectory(a.stat);
    const dirB = isDirectory(b.stat);
    if (a.stat && b.stat && dirA !== dirB) {
      // The file comes first.
      if (dirA) this.walk(nothing, b, below, spec);
      this.walk(a, nothing, below, spec);
      if (dirB) this.walk(nothing, b, below, spec);
      return;
    }
    if (!dirA && !dirB) {
      this.add(a, b);
      return;
    }
    const names = new Map<BStr, [boolean, boolean]>();
    const list = (p: Place, side: 0 | 1): void => {
      for (const e of this.ctx.fs.readdir(this.path(p.name))) {
        const seen = names.get(e.name) ?? [false, false];
        seen[side] = true;
        names.set(e.name, seen);
      }
    };
    if (dirA) list(a, 0);
    if (dirB) list(b, 1);
    for (const n of [...names.keys()].sort((x, y) => (x < y ? -1 : 1))) {
      const [inA, inB] = names.get(n)!;
      const path = below + n;
      const x = inA ? this.place(join(a.name, n), false) : nothing;
      const y = inB ? this.place(join(b.name, n), false) : nothing;
      const dir = isDirectory(x.stat) || isDirectory(y.stat);
      if (spec && !spec.matches(path, dir) && !(dir && spec.mayContain(path))) continue;
      this.walk(x, y, `${path}/`, spec);
    }
  }
}
