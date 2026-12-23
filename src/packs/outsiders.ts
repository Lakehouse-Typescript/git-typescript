import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { parseTree } from "../objects/tree.js";
import type { BStr } from "../util/bytes.js";
import type { PackPlan } from "./plan.js";

/** Trees of the receiver that are looked at; more would not help and cost time. */
const MOST = 20;

/** Offers versions of files that the receiver has as bases for the versions it lacks. */
export class Outsiders {
  private readonly roots: Oid[] = [];
  private readonly trees = new Map<Oid, Map<BStr, { oid: Oid; tree: boolean }> | null>();
  private readonly seen = new Set<BStr>();

  constructor(
    readonly repo: Repository,
    readonly plan: PackPlan,
  ) {}

  /** A commit or tree the receiver has. */
  root(oid: Oid): void {
    if (this.roots.length >= MOST) return;
    const { odb } = this.repo;
    const type = odb.tryInfo(oid)?.type;
    const tree = type === "commit" ? this.repo.tryNode(oid)?.tree : type === "tree" ? oid : null;
    if (tree && !this.roots.includes(tree)) this.roots.push(tree);
  }

  private entries(tree: Oid): Map<BStr, { oid: Oid; tree: boolean }> | null {
    let m = this.trees.get(tree);
    if (m === undefined) {
      const o = this.repo.odb.tryRead(tree);
      m = null;
      if (o?.type === "tree") {
        m = new Map();
        for (const e of parseTree(o.data, this.repo.algo)) {
          if (e.mode !== 0o160000) m.set(e.name, { oid: e.oid, tree: e.mode === 0o040000 });
        }
      }
      this.trees.set(tree, m);
    }
    return m;
  }

  /** Offer what the receiver has at this path. Returns the number of new bases. */
  near(path: BStr): number {
    let found = 0;
    if (this.seen.has(path)) return found;
    this.seen.add(path);
    const parts = path === "" ? [] : path.split("/");
    for (const root of this.roots) {
      let at: { oid: Oid; tree: boolean } | undefined = { oid: root, tree: true };
      for (const p of parts) {
        at = at.tree ? this.entries(at.oid)?.get(p) : undefined;
        if (!at) break;
      }
      if (at && this.plan.addOutside(at.oid, at.tree ? "tree" : "blob", path)) found++;
    }
    return found;
  }
}
