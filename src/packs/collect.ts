import type { Oid } from "../objects/hash.js";
import type { Pack } from "../objects/pack.js";
import type { ObjectType } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { eachTreeEntry } from "../objects/tree.js";
import { bin } from "../util/bytes.js";
import type { Chooser } from "./choose.js";
import type { PackPlan } from "./plan.js";
import { Reach } from "./reach.js";
import { anyOld, objectTimes, recentObjects } from "./stray.js";

/** Ways to fill a pack other than walking from revisions. */

export interface PackLists {
  /** Take everything in these. */
  include: Pack[];
  /** Take nothing that is in these. */
  exclude: Pack[];
  /** Like `exclude`, but they may refer to objects that are not in any excluded pack. */
  open: Pack[];
}

/** Find packs by names such as "pack-1234.pack"; a leading "^" or "!" excludes one. */
export function readPackNames(repo: Repository, names: Iterable<BStr>, marks: string): Map<string, Pack[]> {
  const byName = new Map(repo.odb.packs().map((p) => [p.name + ".pack", p]));
  const out = new Map<string, Pack[]>([["", []]]);
  for (const m of marks) out.set(m, []);
  const lines = [...new Set(names)].filter((l) => l !== "");
  const split = lines.map((l) => (marks.includes(l[0]!) ? { mark: l[0]!, name: l.slice(1) } : { mark: "", name: l }));
  split.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const { mark, name } of split) {
    const p = byName.get(name);
    if (!p) throw fatal(`could not find pack '${name}'`);
    out.get(mark)!.push(p);
  }
  return out;
}

const holds = (packs: readonly Pack[], oid: Oid): boolean => packs.some((p) => p.index.find(oid) >= 0);

export interface FromPacksOptions extends PackLists {
  /** Add loose objects that no pack has. */
  unpacked?: boolean;
  /** Add what included objects lead to, too. */
  follow?: boolean;
  /** Leave out objects from promisor packs. */
  excludePromisor?: boolean;
  count?: (n: number) => void;
}

/** Fill the plan with the contents of whole packs. Returns how many objects got a path. */
export function addFromPacks(plan: PackPlan, o: FromPacksOptions): number {
  const { repo } = plan;
  const { odb } = repo;
  const excluded = [...o.exclude, ...o.open];
  let n = 0;
  const add = (oid: Oid, type: ObjectType | null, path: BStr): void => {
    o.count?.(++n);
    plan.add(oid, type, path);
  };
  const starts: { oid: Oid; type: ObjectType }[] = [];
  const oldFirst = (a: Pack, b: Pack): number => a.mtime - b.mtime;
  for (const p of [...o.include].sort(oldFirst)) {
    if (o.excludePromisor && p.has("promisor")) throw fatal(`packfile ${p.name}.pack is a promisor but --exclude-promisor-objects was given`);
    const { offsets, positions } = p.order();
    for (let i = 0; i < offsets.length; i++) {
      const oid = p.index.oidAt(positions[i]!);
      if (holds(excluded, oid)) continue;
      const type = p.typeOf(offsets[i]!);
      const it = plan.byOid.has(oid) ? null : plan.add(oid, type);
      o.count?.(++n);
      if (it) {
        it.pack = p;
        it.offset = offsets[i]!;
      }
      if (type !== "blob") starts.push({ oid, type });
    }
  }
  if (o.unpacked) {
    for (const { oid } of odb.looseObjects()) {
      // Objects in a cruft pack may have come into use again since.
      if ([...odb.packedCopies(oid)].some((c) => !c.pack.has("mtimes"))) continue;
      const type = odb.tryInfo(oid, false)?.type;
      if (!type) continue;
      add(oid, type, "");
      if (type !== "blob") starts.push({ oid, type });
    }
  }
  if (!o.follow) return nameByTrees(plan, starts);
  for (const p of o.open) {
    const { offsets, positions } = p.order();
    for (let i = 0; i < offsets.length; i++) {
      const type = p.typeOf(offsets[i]!);
      if (type !== "blob") starts.push({ oid: p.index.oidAt(positions[i]!), type });
    }
  }
  const closed = o.open.length > 0 ? o.exclude : [];
  const promised = o.excludePromisor ? odb.packs().filter((p) => p.has("promisor")) : [];
  const leave = [...closed, ...promised];
  let named = 0;
  const reach = new Reach(repo, {
    skip: (oid) => leave.length > 0 && holds(leave, oid),
    visit: (oid, type, path) => {
      const had = plan.byOid.get(oid);
      if (had) {
        if (path === "" || had.hash !== 0) return;
        plan.name(had, path);
        named++;
        return;
      }
      if (holds(excluded, oid) || !odb.has(oid, true)) return;
      add(oid, type, path);
    },
  });
  // Commits first, so that trees get their full paths.
  for (const s of starts) if (s.type === "commit") reach.add(s.oid, s.type);
  for (const s of starts) reach.add(s.oid, s.type);
  return named;
}

/** Objects found without a path get one from the trees in the plan. */
function nameByTrees(plan: PackPlan, starts: readonly { oid: Oid; type: ObjectType }[]): number {
  const { repo } = plan;
  let named = 0;
  const seen = new Set<Oid>();
  const visit = (root: Oid): void => {
    const todo: { oid: Oid; path: BStr }[] = [{ oid: root, path: "" }];
    while (todo.length) {
      const { oid, path } = todo.pop()!;
      if (seen.has(oid) || !plan.byOid.has(oid)) continue;
      seen.add(oid);
      const { data } = repo.odb.read(oid, "tree");
      const lead = path === "" ? "" : path + "/";
      eachTreeEntry(data, repo.algo, (kind, child, from, to) => {
        const it = kind === "commit" ? undefined : plan.byOid.get(child);
        if (!it) return;
        const name = lead + bin(data, from, to);
        if (it.hash === 0) {
          plan.name(it, name);
          named++;
        }
        if (kind === "tree") todo.push({ oid: child, path: name });
      });
    }
  };
  for (const s of starts) {
    if (s.type !== "commit") continue;
    const n = repo.tryNode(s.oid);
    if (n) visit(n.tree);
  }
  return named;
}

export interface CruftOptions {
  /** Packs that stay. Those that go away, or are not named at all, are told apart by `drop`. */
  keep: readonly Pack[];
  drop: readonly Pack[];
  /** Forget objects last used before this time, unless newer ones need them. */
  cutoff: number | null;
  chooser: Chooser;
  count?: (stage: "Enumerating" | "Traversing", n: number) => void;
}

/** Fill the plan with the objects that no remaining pack has. Returns when each was last used. */
export function addCruft(plan: PackPlan, o: CruftOptions): Map<Oid, number> {
  const { repo } = plan;
  const { odb } = repo;
  const drop = new Set(o.drop);
  // A pack nobody told us about may be brand-new: leave it alone, too.
  const stay = odb.packs().filter((p) => p.local && !drop.has(p));
  const staying = (oid: Oid): boolean => holds(stay, oid);
  const times = objectTimes(repo, (p) => !drop.has(p));
  for (const oid of times.keys()) if (staying(oid)) times.delete(oid);
  const starts: { oid: Oid; type: ObjectType }[] = [];
  let n = 0;
  const add = (oid: Oid): void => {
    if (!o.chooser.wants(oid)) return;
    const type = odb.tryInfo(oid, false)?.type;
    if (!type) return;
    plan.add(oid, type);
    if (type === "commit") starts.push({ oid, type });
  };
  if (o.cutoff === null || o.cutoff === 0 || !anyOld(times, o.cutoff)) {
    for (const oid of times.keys()) {
      o.count?.("Enumerating", ++n);
      add(oid);
    }
  } else {
    for (const t of times.values()) if (t > o.cutoff) o.count?.("Enumerating", ++n);
    n = 0;
    for (const oid of recentObjects(repo, times, o.cutoff, staying)) {
      if (!times.has(oid)) continue;
      o.count?.("Traversing", ++n);
      add(oid);
    }
  }
  // Nobody has to store the empty tree, but in a pack it goes along with what names it.
  const { emptyTree } = repo.algo;
  if (o.cutoff && !times.has(emptyTree) && !staying(emptyTree) && starts.some((c) => repo.tryNode(c.oid)?.tree === emptyTree)) add(emptyTree);
  nameByTrees(plan, starts);
  return times;
}
