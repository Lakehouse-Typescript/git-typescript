import type { ObjectType, Oid } from "../objects/hash.js";
import { parseTag } from "../objects/commit.js";
import { EntrySet } from "../objects/entry-set.js";
import { eachTreeEntry } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

export interface ReachOptions {
  /** Called once for each object found, before looking into it. */
  visit?: (oid: Oid, type: ObjectType, path: BStr) => void;
  /** Called for objects that are not there or cannot be read. */
  missing?: (oid: Oid, type: ObjectType | null, from: Oid | null, problem?: GitError) => void;
  /** Leave these objects, and what only they lead to, alone. */
  skip?: (oid: Oid) => boolean;
  /** Check that blobs exist. */
  checkBlobs?: boolean;
}

/** Everything that can be reached from the starting points added so far. */
export class Reach {
  readonly seen = new Set<Oid>();
  private readonly settled: EntrySet;
  constructor(
    readonly repo: Repository,
    readonly o: ReachOptions = {},
  ) {
    this.settled = new EntrySet(repo.algo.rawsz);
  }

  /** Add a starting point and all it leads to. */
  add(oid: Oid, type: ObjectType | null = null, path: BStr = "", from: Oid | null = null): void {
    const { seen, o, repo } = this;
    const { odb } = repo;
    const todo: { oid: Oid; type: ObjectType | null; path: BStr; from: Oid | null }[] = [{ oid, type, path, from }];
    while (todo.length) {
      const it = todo.pop()!;
      if (seen.has(it.oid)) continue;
      if (o.skip?.(it.oid)) continue;
      const kind = it.type ?? odb.tryInfo(it.oid)?.type ?? null;
      if (kind === "blob") {
        seen.add(it.oid);
        if (o.checkBlobs && !odb.has(it.oid)) o.missing?.(it.oid, "blob", it.from);
        else o.visit?.(it.oid, "blob", it.path);
        continue;
      }
      seen.add(it.oid);
      try {
        if (kind === "commit") {
          const n = repo.tryNode(it.oid);
          if (!n) {
            o.missing?.(it.oid, kind, it.from);
            continue;
          }
          o.visit?.(it.oid, kind, "");
          for (const p of n.parents) todo.push({ oid: p, type: "commit", path: "", from: it.oid });
          todo.push({ oid: n.tree, type: "tree", path: "", from: it.oid });
        } else if (kind === "tree" || kind === "tag") {
          const data = odb.tryRead(it.oid);
          if (!data) {
            o.missing?.(it.oid, kind, it.from);
            continue;
          }
          o.visit?.(it.oid, kind, it.path);
          if (kind === "tag") {
            const t = parseTag(data.data, it.oid);
            todo.push({ oid: t.object, type: t.type, path: "", from: it.oid });
            continue;
          }
          const lead = it.path === "" ? "" : it.path + "/";
          eachTreeEntry(data.data, repo.algo, (type, child, from, to) => {
            if (type === "commit" || seen.has(child)) return true;
            todo.push({ oid: child, type, path: lead + bin(data.data, from, to), from: it.oid });
            return false;
          }, this.settled);
        } else {
          o.missing?.(it.oid, null, it.from);
        }
      } catch (e) {
        if (!(e instanceof GitError) || e.code === "FATAL") throw e;
        o.missing?.(it.oid, kind, it.from, e);
      }
    }
  }
}
