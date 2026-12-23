import { parseTag } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import { eachTreeEntry } from "../objects/tree.js";
import type { Repository } from "../repository.js";

/** Objects of a partial clone that its remote has promised to deliver: all in promisor packs and all they name. */
export function promisedObjects(repo: Repository): Set<Oid> {
  const out = new Set<Oid>();
  const { odb } = repo;
  for (const p of odb.packs()) {
    if (!p.has("promisor")) continue;
    const { offsets, positions } = p.order();
    for (let i = 0; i < offsets.length; i++) {
      const oid = p.index.oidAt(positions[i]!);
      out.add(oid);
      const type = p.typeOf(offsets[i]!);
      if (type === "blob") continue;
      const { data } = p.read(offsets[i]!);
      if (type === "tree") eachTreeEntry(data, repo.algo, oid, (kind, child) => void (kind !== "commit" && out.add(child)));
      else if (type === "tag") out.add(parseTag(data, oid).object);
      else {
        const n = repo.tryNode(oid);
        if (!n) continue;
        out.add(n.tree);
        for (const c of n.parents) out.add(c);
      }
    }
  }
  return out;
}
