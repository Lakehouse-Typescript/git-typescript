import type { Oid } from "../objects/hash.js";
import { eachTreeEntry, TOO_DEEP } from "../objects/tree.js";
import type { CommitNode, Repository } from "../repository.js";
import { fatal } from "../util/errors.js";
import { bin, type BStr } from "../util/bytes.js";

/** Trees at the same place in parent commits, by name. */
type Bases = Map<BStr, Set<Oid>>;

/**
 * Checks that commits have all their files by comparing each with its parents, whose
 * files are known to be there. Trust goes by object, so that what moved is not looked at.
 */
export class IncrementalCheck {
  private readonly trees = new Set<Oid>();
  private readonly blobs = new Set<Oid>();
  /** Trees whose entries are trusted by themselves as well. */
  private readonly expanded = new Set<Oid>();
  private loaded = 0;
  private checked = 0;

  constructor(
    private readonly repo: Repository,
    /** Objects that may be missing because somebody else has them. */
    private readonly promised: (oid: Oid) => boolean,
  ) {}

  /** Look at commits that are new here. False after a message when something is missing. */
  run(commits: readonly CommitNode[]): boolean {
    const { repo } = this;
    const ok = parentsFirst(commits).every((c) => {
      const bases = new Set<Oid>();
      for (const p of c.parents) {
        const tree = repo.tryNode(p)?.tree;
        if (tree === undefined) continue;
        this.trees.add(tree);
        bases.add(tree);
      }
      return this.tree(c.tree, bases, "");
    });
    const { trace } = repo.ctx;
    trace.data("connectivity", "trees_loaded", this.loaded);
    trace.data("connectivity", "blobs_checked", this.checked);
    return ok;
  }

  private tree(oid: Oid, bases: Iterable<Oid>, dir: BStr): boolean {
    const { trees, blobs, expanded, repo } = this;
    if (trees.has(oid)) return true;
    if (repo.tooDeep(dir)) throw fatal(TOO_DEEP);
    const have = this.present(oid, "tree");
    if (have !== "here") return have === "promised";
    const fresh: { oid: Oid; blob: boolean; name: BStr }[] = [];
    let below = false;
    const data = this.load(oid);
    eachTreeEntry(data, repo.algo, (kind, child, from, to) => {
      const blob = kind === "blob";
      if (kind === "commit" || (blob ? blobs : trees).has(child)) return;
      below ||= !blob;
      fresh.push({ oid: child, blob, name: blob ? "" : bin(data, from, to) });
    });
    if (fresh.length) {
      const next: Bases = new Map();
      for (const e of fresh) if (!e.blob) next.set(e.name, new Set());
      for (const base of bases) if (below || !expanded.has(base)) this.compare(base, next);
      for (const e of fresh) if (!(e.blob ? this.blob(e.oid) : this.tree(e.oid, next.get(e.name)!, `${dir}${e.name}/`))) return false;
    }
    trees.add(oid);
    expanded.add(oid);
    return true;
  }

  /** Trust what a base holds and note its trees that `next` asks for. */
  private compare(base: Oid, next: Bases): void {
    const { odb, algo } = this.repo;
    if (!odb.has(base, true) && this.promised(base)) return;
    const data = this.load(base);
    eachTreeEntry(data, algo, (kind, child, from, to) => {
      if (kind === "commit") return;
      (kind === "tree" ? this.trees : this.blobs).add(child);
      if (kind === "tree" && next.size) next.get(bin(data, from, to))?.add(child);
    });
    this.expanded.add(base);
  }

  private blob(oid: Oid): boolean {
    if (this.blobs.has(oid)) return true;
    this.checked++;
    const have = this.present(oid, "blob");
    if (have !== "no") this.blobs.add(oid);
    return have !== "no";
  }

  private load(oid: Oid): Uint8Array {
    this.loaded++;
    return this.repo.odb.read(oid, "tree").data;
  }

  private present(oid: Oid, want: "tree" | "blob"): "here" | "promised" | "no" {
    const { odb, ctx } = this.repo;
    const is = odb.tryInfo(oid)?.type;
    if (is === want) return "here";
    if (is) ctx.error(`object ${oid} is a ${is}, not a ${want}`);
    else if (odb.has(oid)) ctx.error(`unable to read ${want} object ${oid}`);
    else if (this.promised(oid)) return "promised";
    else ctx.error(`missing ${want} object ${oid}`);
    return "no";
  }
}

/** Put parents before their children. `list` starts with the latest. */
function parentsFirst(list: readonly CommitNode[]): CommitNode[] {
  const left = new Map(list.map((c) => [c.oid, c]));
  const out: CommitNode[] = [];
  for (let i = list.length; i-- > 0; ) {
    const todo = [list[i]!];
    while (todo.length) {
      const c = todo.at(-1)!;
      const before = c.parents.filter((p) => left.has(p) && p !== c.oid);
      if (left.has(c.oid) && before.length) {
        todo.push(...before.map((p) => left.get(p)!));
        continue;
      }
      todo.pop();
      if (left.delete(c.oid)) out.push(c);
    }
  }
  return out;
}
