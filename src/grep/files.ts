import { DriverSet, type DiffDriver } from "../diff/driver.js";
import { funcText } from "../diff/hunks.js";
import { convertedText } from "../diff/textconv.js";
import type { DiffSide } from "../diff/types.js";
import { listTree } from "../diff/compare.js";
import { Index, isFolded, type IndexEntry } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { MODE_FILE, MODE_GITLINK, MODE_TREE } from "../objects/tree.js";
import { isReg, S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { isActiveSubmodule, submodulesAt } from "../submodule/modules.js";
import { openSubmodule, openSubmoduleStore } from "../submodule/repo.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { isBinary } from "../worktree/convert.js";
import { Ignore } from "../worktree/ignore.js";
import type { Pathspec } from "../worktree/pathspec.js";
import { Walker } from "../worktree/untracked.js";
import type { Subject } from "./search.js";

/** The files that grep looks through. */

export interface FileOptions {
  spec: Pathspec;
  /** Also look into submodules. */
  recurse: boolean;
  textconv: boolean;
  /** How a path from the top of the repository is shown, after the name of a tree if there is one. */
  name(path: BStr, tree: BStr | null): BStr;
}

/** Told about each file; false ends the search. */
type Visit = (f: Subject & { path: BStr }) => boolean;

/** A repository on the way down through submodules, and where it is. */
interface Place {
  repo: Repository;
  /** Path from the top of the outermost one, with a slash at its end, or "". */
  above: BStr;
  /** Attributes are for the files of commits, not for those of any tree. */
  plain?: boolean;
}

export class Files {
  /** For files whose attributes do not count. */
  private everywhere: DriverSet | null = null;
  constructor(
    private readonly repo: Repository,
    private readonly o: FileOptions,
    private readonly visit: Visit,
  ) {}

  /** What is tracked: as it is in the work tree, or as it was added. */
  tracked(cached: boolean): void {
    this.index({ repo: this.repo, above: "" }, cached);
  }

  private index(at: Place, cached: boolean): boolean {
    const { spec, recurse } = this.o;
    const { repo, above } = at;
    let last: BStr | null = null;
    for (const e of repo.readIndex().rows) {
      const path = above + e.path;
      if (path === last) continue;
      if (isFolded(e)) {
        if (cached && !this.folded(at, e)) return false;
        continue;
      }
      if ((e.mode & S_IFMT) === S_IFREG && spec.matches(path)) {
        if (!cached && e.skipWorktree) continue;
        if (cached || e.assumeValid) {
          if (e.stage || e.intentToAdd) continue;
          if (!this.blob(at, e.path, e.mode, e.oid, null)) return false;
        } else if (!this.file(at, e.path)) return false;
        last = path;
      } else if (recurse && e.mode === MODE_GITLINK && spec.mayContain(path) && isActiveSubmodule(repo, e.path)) {
        const sub = openSubmodule(repo, e.path);
        if (sub && !this.index({ repo: sub, above: `${path}/` }, cached)) return false;
        last = path;
      }
    }
    return true;
  }

  /** Files of a directory that a sparse index has as one row. */
  private folded(at: Place, row: IndexEntry): boolean {
    const { spec } = this.o;
    const files: { path: BStr; mode: number; oid: Oid }[] = [];
    listTree(at.repo, row.oid, (path, mode, oid) => {
      if ((mode & S_IFMT) === S_IFREG && spec.matches(at.above + path)) files.push({ path, mode, oid });
    }, row.path, (dir) => spec.mayContain(at.above + dir));
    return files.every((f) => this.blob(at, f.path, f.mode, f.oid, null));
  }

  /** Everything in the work tree, whether git knows it or not. */
  all(ignoring: boolean, enterRepositories: boolean): void {
    const { repo } = this;
    const nothing = new Index(repo, repo.indexPath);
    const w = new Walker(repo, nothing, { ignore: ignoring ? new Ignore(repo) : null, pathspec: this.o.spec, enterRepositories });
    w.start("");
    for (const path of w.untracked.sort((a, b) => (a < b ? -1 : 1))) {
      if (!path.endsWith("/") && !this.file({ repo, above: "" }, path)) return;
    }
  }

  /** What an object holds; `name` is how the user called it. */
  object(oid: Oid, name: BStr): boolean {
    const { repo } = this;
    const type = repo.odb.typeOf(oid);
    if (type === "blob") {
      const path = /^[^:]*:(.+)$/.exec(name)?.[1] ?? null;
      return this.blob({ repo, above: "" }, path ?? name, MODE_FILE, oid, null, this.o.name(name, null));
    }
    const tree = repo.peelTo(oid, "tree");
    if (tree === null) throw fatal(`unable to grep from object of type ${type ?? "unknown"}`);
    return this.wholeTree({ repo, above: "", plain: repo.peelTo(oid, "commit") === null }, tree, oid, name);
  }

  private wholeTree(at: Place, tree: Oid, whole: Oid, name: BStr): boolean {
    // Blobs that are still elsewhere come all at once.
    if (at.repo.partial) at.repo.prefetch(this.blobsIn(at, tree, ""));
    return this.tree(at, tree, whole, name, "");
  }

  private *blobsIn(at: Place, tree: Oid, dir: BStr): Generator<Oid> {
    const { spec } = this.o;
    for (const e of at.repo.tree(tree)) {
      const path = at.above + dir + e.name;
      const type = e.mode & S_IFMT;
      if (type === S_IFREG && spec.matches(path)) yield e.oid;
      else if (type === MODE_TREE && spec.mayContain(path)) yield* this.blobsIn(at, e.oid, `${dir}${e.name}/`);
    }
  }

  private tree(at: Place, tree: Oid, whole: Oid, name: BStr, dir: BStr): boolean {
    const { spec, recurse } = this.o;
    for (const e of at.repo.tree(tree)) {
      const path = dir + e.name;
      const full = at.above + path;
      const type = e.mode & S_IFMT;
      if (type === S_IFREG) {
        if (spec.matches(full) && !this.blob(at, path, e.mode, e.oid, name)) return false;
      } else if (type === MODE_TREE) {
        if (spec.mayContain(full) && !this.tree(at, e.oid, whole, name, `${path}/`)) return false;
      } else if (recurse && type === MODE_GITLINK && spec.mayContain(full) && !this.submodule(at, path, e.oid, whole, name)) return false;
    }
    return true;
  }

  private submodule({ repo, above }: Place, path: BStr, commit: Oid, whole: Oid, name: BStr): boolean {
    const module = submodulesAt(repo, whole).byPath(path)?.name ?? null;
    if (!isActiveSubmodule(repo, path, module)) return true;
    const sub = openSubmoduleStore(repo, path, module);
    if (!sub) return true;
    const tree = sub.peelTo(commit, "tree");
    if (tree === null) throw fatal(`unable to read tree (${commit})`);
    return this.wholeTree({ repo: sub, above: `${above}${path}/` }, tree, commit, name);
  }

  private file({ repo, above }: Place, path: BStr): boolean {
    const { ctx } = repo;
    const abs = repo.abs(path);
    let data: Uint8Array;
    try {
      const st = ctx.fs.lstat(abs);
      if (!st || !isReg(st.mode)) return true;
      data = ctx.fs.readFile(abs);
    } catch (e) {
      if (!isErrno(e, "ENOENT")) ctx.error(`failed to stat '${this.o.name(above + path, null)}': ${strerror(e)}`);
      return true;
    }
    return this.show(repo, { path, mode: MODE_FILE, oid: "", dirty: 0, worktree: true }, data, this.o.name(above + path, null), above + path);
  }

  private blob({ repo, above, plain }: Place, path: BStr, mode: number, oid: Oid, tree: BStr | null, name = this.o.name(above + path, tree)): boolean {
    const data = repo.odb.tryRead(oid)?.data;
    if (!data) {
      repo.ctx.error(`'${name}': unable to read ${oid}`);
      return true;
    }
    return this.show(repo, { path, mode, oid, dirty: 0 }, data, name, above + path, plain);
  }

  private show(repo: Repository, side: DiffSide, data: Uint8Array, name: BStr, path: BStr, plain = false): boolean {
    const drivers = plain ? (this.everywhere ??= new DriverSet(null, repo.config, Infinity)) : DriverSet.of(repo);
    let driver: DiffDriver | null = null;
    const own = (): DiffDriver => (driver ??= drivers.forPath(side.path));
    const convert = this.o.textconv ? drivers.converter(side) : null;
    let binary: boolean | null = convert ? false : null;
    return this.visit({
      name,
      path,
      text: convert ? convertedText(side, convert, { repo }, {}) : bin(data),
      get isBinary() {
        return (binary ??= own().binary ?? isBinary(data));
      },
      startsFunction: (line) => funcText(line, own().func) !== null,
    });
  }
}
