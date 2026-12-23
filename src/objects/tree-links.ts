import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import type { Oid } from "./hash.js";
import { canonMode, MODE_LINK, MODE_TREE } from "./tree.js";

/** Where a path in a tree leads when symbolic links in it are followed. */
export type Followed =
  | { kind: "found"; oid: Oid; mode: number }
  | { kind: "missing" | "dangling" | "loop" | "notdir" }
  /** Out of the tree: what is left to look up from there. */
  | { kind: "outside"; target: BStr };

const MAX_LINKS = 40;

export function followInTree(repo: Repository, root: Oid, path: BStr): Followed {
  const above: Oid[] = [root];
  let links = 0;
  let rest = path;
  for (;;) {
    rest = rest.replace(/^\/+/, "");
    if (rest === "") return { kind: "found", oid: above.at(-1)!, mode: MODE_TREE };
    const slash = rest.indexOf("/");
    const name = slash < 0 ? rest : rest.slice(0, slash);
    const after = slash < 0 ? "" : rest.slice(slash);
    if (name === "..") {
      if (above.length === 1) return { kind: "outside", target: rest };
      above.pop();
      rest = after;
      continue;
    }
    const lost: Followed = { kind: links ? "dangling" : "missing" };
    const e = repo.tree(above.at(-1)!).find((x) => x.name === name);
    if (!e) return lost;
    const mode = canonMode(e.mode);
    if (mode === MODE_TREE) {
      if (after === "") return { kind: "found", oid: e.oid, mode: e.mode };
      above.push(e.oid);
      rest = after;
    } else if (mode === MODE_LINK) {
      if (links++ === MAX_LINKS) return { kind: "loop" };
      const target = repo.odb.tryRead(e.oid);
      if (!target) return lost;
      const to = bin(target.data);
      if (to.startsWith("/")) return { kind: "outside", target: to };
      rest = to + after;
    } else {
      if (after !== "") return { kind: "notdir" };
      return repo.odb.has(e.oid) ? { kind: "found", oid: e.oid, mode: e.mode } : lost;
    }
  }
}
