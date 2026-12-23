import type { Repository } from "../repository.js";
import { bin } from "../util/bytes.js";
import type { Oid } from "./hash.js";
import { parseTree } from "./tree.js";

/**
 * What promisor remotes have promised: the objects in packs that came from
 * them, and everything those mention, whether it is here or not.
 */
export function promisedObjects(repo: Repository): ReadonlySet<Oid> {
  const { odb, algo } = repo;
  const out = new Set<Oid>();
  const inPacks = new Set<Oid>();
  for (const pack of odb.packs()) {
    if (!pack.has("promisor")) continue;
    const { index } = pack;
    for (let i = 0; i < index.count; i++) {
      const oid = index.oidAt(i);
      out.add(oid);
      if (inPacks.has(oid)) continue;
      inPacks.add(oid);
      const at = index.offsetAt(i);
      const { type } = pack.typeAndSize(at);
      if (type === "blob") continue;
      const { data } = pack.read(at);
      if (type === "tree") for (const e of parseTree(data, algo)) out.add(e.oid);
      else for (const m of head(bin(data)).matchAll(/^(?:tree|parent|object) ([0-9a-f]+)$/gm)) out.add(m[1]!);
    }
  }
  return out;
}

const head = (s: string): string => {
  const end = s.indexOf("\n\n");
  return end < 0 ? s : s.slice(0, end);
};
