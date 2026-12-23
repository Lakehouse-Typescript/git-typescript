import type { HashAlgo, Oid } from "../objects/hash.js";
import { compareTreeEntries, encodeTree, parseTree } from "../objects/tree.js";
import { isDir, S_IFDIR } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { ObjectSink } from "./sink.js";

/** A file or directory of a branch. Directories are read when somebody looks into them. */
export class TreeNode {
  /** What a directory holds, once it is known. */
  kids: Map<BStr, TreeNode> | null = null;
  /** Whether `kids` is in the order of a tree object. */
  sorted = true;
  /** `oid` no longer says what is in the directory. */
  dirty = false;
  /** The last version that was read or written; the next one is stored as the difference to it. */
  last: { oid: Oid; data: Uint8Array } | null = null;
  /** Number of notes in here, once somebody has counted them. */
  notes: number | null = null;

  constructor(
    public mode: number,
    public oid: Oid,
  ) {}

  touch(): void {
    this.dirty = true;
    this.notes = null;
  }

  copy(): TreeNode {
    const n = new TreeNode(this.mode, this.oid);
    n.last = this.last;
    n.dirty = this.dirty;
    n.sorted = this.sorted;
    if (this.dirty) n.kids = new Map(Array.from(this.kids!, ([name, k]) => [name, k.copy()]));
    return n;
  }
}

/** The files of a branch as they will be in its next commit. */
export class WorkingTree {
  root: TreeNode;
  /** Starts empty without `root`. */
  constructor(
    private readonly sink: ObjectSink,
    private readonly algo: HashAlgo,
    root: Oid | null,
  ) {
    this.root = root === null ? this.fresh() : this.directory(root);
  }

  private fresh(): TreeNode {
    const dir = this.directory("");
    dir.kids = new Map();
    dir.touch();
    return dir;
  }

  private directory(oid: Oid): TreeNode {
    return new TreeNode(S_IFDIR, oid);
  }

  kidsOf(dir: TreeNode): Map<BStr, TreeNode> {
    if (dir.kids) return dir.kids;
    const data = this.data(dir);
    dir.sorted = true;
    return (dir.kids = new Map(parseTree(data, this.algo).map((e) => [e.name, new TreeNode(e.mode, e.oid)])));
  }

  private data(dir: TreeNode): Uint8Array {
    if (dir.last?.oid === dir.oid) return dir.last.data;
    const o = this.sink.read(dir.oid);
    if (o?.type !== "tree") throw fatal(`can't load tree ${dir.oid}`);
    dir.last = { oid: dir.oid, data: o.data };
    return o.data;
  }

  /** What is at a path; "" is the root. */
  get(path: BStr): TreeNode | null {
    if (path === "" || path.startsWith("/")) return this.root;
    let at = this.root;
    const parts = path.split("/");
    for (const [i, part] of parts.entries()) {
      if (part === "") throw fatal("empty path component found in input");
      const next = this.kidsOf(at).get(part);
      if (!next) return null;
      if (i < parts.length - 1 && !isDir(next.mode)) return null;
      at = next;
    }
    return at;
  }

  set(path: BStr, node: TreeNode): void {
    if (path === "") {
      if (!isDir(node.mode)) throw fatal("root cannot be a non-directory");
      this.root = node;
      return;
    }
    const parts = path.split("/");
    const name = parts.pop()!;
    let at = this.root;
    for (const part of parts) {
      const kids = this.kidsOf(at);
      let next = kids.get(part);
      if (!next || !isDir(next.mode)) {
        next = this.fresh();
        this.place(at, part, next);
      }
      at.touch();
      at = next;
    }
    this.place(at, name, node);
  }

  private place(dir: TreeNode, name: BStr, node: TreeNode): void {
    const kids = this.kidsOf(dir);
    const old = kids.get(name);
    if (!old || isDir(old.mode) !== isDir(node.mode)) dir.sorted = false;
    if (old && isDir(node.mode) && isDir(old.mode)) node.last ??= old.last;
    kids.set(name, node);
    dir.touch();
  }

  /** Take something away together with the directories that become empty by that. */
  remove(path: BStr): TreeNode | null {
    if (path === "") {
      const old = this.root;
      this.clear();
      return old;
    }
    const way: { dir: TreeNode; name: BStr }[] = [];
    let at: TreeNode | undefined = this.root;
    for (const name of path.split("/")) {
      if (!isDir(at.mode)) return null;
      way.push({ dir: at, name });
      at = this.kidsOf(at).get(name);
      if (!at) return null;
    }
    for (let gone = true; way.length > 0; ) {
      const { dir, name } = way.pop()!;
      if (gone) dir.kids!.delete(name);
      dir.touch();
      gone = gone && dir.kids!.size === 0;
    }
    return at;
  }

  clear(): void {
    const { last } = this.root;
    this.root = this.fresh();
    this.root.last = last;
  }

  /** Write a directory with everything new below it. */
  store(dir: TreeNode = this.root): Oid {
    if (!dir.dirty) return dir.oid;
    const kids = dir.kids!;
    for (const k of kids.values()) if (k.dirty) this.store(k);
    const entries = Array.from(kids, ([name, k]) => ({ name, mode: k.mode, oid: k.oid }));
    if (!dir.sorted) {
      entries.sort(compareTreeEntries);
      dir.kids = new Map(entries.map((e) => [e.name, kids.get(e.name)!]));
      dir.sorted = true;
    }
    const data = encodeTree(entries);
    dir.oid = this.sink.put("tree", data, dir.last);
    dir.last = { oid: dir.oid, data };
    dir.dirty = false;
    return dir.oid;
  }
}
