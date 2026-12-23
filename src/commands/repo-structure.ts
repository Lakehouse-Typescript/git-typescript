import type { ObjectType, Oid } from "../objects/hash.js";
import { eachTreeEntry } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { PathWalk } from "../revision/path-walk.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { fatal } from "../util/errors.js";
import { humanBytes, humanCount } from "../util/human.js";
import { Progress } from "../util/progress.js";

export type StructureFormat = "table" | "lines" | "nul";

const TYPES = ["commit", "tree", "blob", "tag"] as const;
const NAMES = { commit: "Commits", tree: "Trees", blob: "Blobs", tag: "Tags" };

/** The largest number seen and the object it belongs to. */
class Largest {
  value = 0;
  oid: Oid | null = null;
  offer(value: number, oid: Oid): void {
    if (this.oid !== null && value <= this.value) return;
    this.value = value;
    this.oid = oid;
  }
}

class TypeStats {
  count = 0;
  inflated = 0;
  disk = 0;
  readonly size = new Largest();
}

interface Structure {
  readonly refs: { branches: number; tags: number; remotes: number; others: number };
  readonly types: Record<ObjectType, TypeStats>;
  readonly parents: Largest;
  readonly entries: Largest;
}

/** What `git repo structure` prints. */
export function structure(repo: Repository, format: StructureFormat, progress: boolean): void {
  const s = measure(repo, progress);
  if (format === "table") repo.ctx.out(table(s));
  else {
    const [between, after] = format === "nul" ? ["\n", "\0"] : ["=", "\n"];
    for (const [k, v] of facts(repo, s)) repo.ctx.out(`${k}${between}${v}${after}`);
  }
}

function measure(repo: Repository, progress: boolean): Structure {
  const { ctx, odb } = repo;
  const refs = { branches: 0, tags: 0, remotes: 0, others: 0 };
  const q = new RevisionQuery(repo);
  let bar = progress ? Progress.delayed(ctx, "Counting references", 0) : null;
  let n = 0;
  for (const r of repo.refs.list("refs/", { broken: true })) {
    if (r.broken && r.symref !== undefined) continue;
    const kind = r.name.startsWith("refs/heads/") ? "branches" : r.name.startsWith("refs/tags/") ? "tags" : r.name.startsWith("refs/remotes/") ? "remotes" : "others";
    refs[kind]++;
    if (r.oid === null || !odb.tryInfo(r.oid)) {
      // What is there but damaged says so itself.
      if (r.oid !== null && odb.has(r.oid)) odb.read(r.oid);
      throw fatal("bad object (null)", "OBJECT_NOT_FOUND");
    }
    q.addObject(r.oid, r.name);
    n++;
    bar?.update(n);
  }
  bar?.stop();

  const types = { commit: new TypeStats(), tree: new TypeStats(), blob: new TypeStats(), tag: new TypeStats() };
  const parents = new Largest();
  const entries = new Largest();
  bar = progress ? Progress.delayed(ctx, "Counting objects", 0) : null;
  n = 0;
  for (const { type, oids } of new PathWalk(q).run()) {
    const t = types[type];
    for (const oid of oids) {
      const i = odb.tryInfo(oid);
      if (!i) continue;
      t.count++;
      t.inflated += i.size;
      t.disk += i.diskSize;
      t.size.offer(i.size, oid);
      if (type === "commit") parents.offer(repo.node(oid).parents.length, oid);
      else if (type === "tree") entries.offer(entryCount(repo, oid), oid);
    }
    n += oids.length;
    bar?.update(n);
  }
  bar?.stop();
  return { refs, types, parents, entries };
}

function entryCount(repo: Repository, tree: Oid): number {
  let n = 0;
  eachTreeEntry(repo.odb.read(tree).data, repo.algo, () => void n++);
  return n;
}

function* facts(repo: Repository, s: Structure): Generator<[string, string | number]> {
  for (const [k, v] of Object.entries(s.refs)) yield [`references.${k}.count`, v];
  const each = function* (name: string, get: (t: TypeStats) => number): Generator<[string, number]> {
    for (const t of TYPES) yield [`objects.${t}s.${name}`, get(s.types[t])];
  };
  yield* each("count", (t) => t.count);
  yield* each("inflated_size", (t) => t.inflated);
  yield* each("disk_size", (t) => t.disk);
  const largest = function* (name: string, x: Largest): Generator<[string, string | number]> {
    yield [name, x.value];
    yield [`${name}_oid`, x.oid ?? repo.algo.nullOid];
  };
  for (const t of TYPES) yield* largest(`objects.${t}s.max_size`, s.types[t].size);
  yield* largest("objects.commits.max_parents", s.parents);
  yield* largest("objects.trees.max_entries", s.entries);
}

// ---- the table

interface Row {
  readonly depth: number;
  readonly name: string;
  readonly value?: readonly [number: string, unit: string];
  readonly note?: Oid | null;
}

const count = (n: number): [string, string] => humanCount(n);
const bytes = (n: number): [string, string] => {
  const [v, unit] = humanBytes(n).split(" ") as [string, string];
  return [v, unit.startsWith("byte") ? "B" : unit];
};
const sum = (list: Iterable<number>): number => [...list].reduce((a, b) => a + b, 0);

function rows(s: Structure): (Row | null)[] {
  const out: (Row | null)[] = [{ depth: 0, name: "References" }];
  const { branches, tags, remotes, others } = s.refs;
  out.push({ depth: 1, name: "Count", value: count(branches + tags + remotes + others) });
  for (const [name, n] of [["Branches", branches], ["Tags", tags], ["Remotes", remotes], ["Others", others]] as const) out.push({ depth: 2, name, value: count(n) });

  out.push(null, { depth: 0, name: "Reachable objects" });
  const each = (name: string, show: (n: number) => [string, string], get: (t: TypeStats) => number): void => {
    out.push({ depth: 1, name, value: show(sum(TYPES.map((t) => get(s.types[t])))) });
    for (const t of TYPES) out.push({ depth: 2, name: NAMES[t], value: show(get(s.types[t])) });
  };
  each("Count", count, (t) => t.count);
  each("Inflated size", bytes, (t) => t.inflated);
  each("Disk size", bytes, (t) => t.disk);

  out.push(null, { depth: 0, name: "Largest objects" });
  for (const t of TYPES) {
    const { size } = s.types[t];
    out.push({ depth: 1, name: NAMES[t] }, { depth: 2, name: "Maximum size", value: bytes(size.value), note: size.oid });
    if (t === "commit") out.push({ depth: 2, name: "Maximum parents", value: count(s.parents.value), note: s.parents.oid });
    if (t === "tree") out.push({ depth: 2, name: "Maximum entries", value: count(s.entries.value), note: s.entries.oid });
  }
  return out;
}

const TITLE = "Repository structure";
const VALUE = "Value";

function table(s: Structure): string {
  const list = rows(s);
  const noted = list.filter((r) => r?.note);
  const label = (r: Row | null): string => (r ? `${"  ".repeat(r.depth)}* ${r.name}` : "");
  // Notes stand at the right edge of the names.
  const mark = (r: Row | null): string => (r?.note ? ` [${noted.indexOf(r) + 1}]` : "");
  let left = TITLE.length;
  let number = 0;
  let unit = 0;
  for (const r of list) {
    left = Math.max(left, label(r).length + (r?.value ? " [1]".length : 0));
    if (!r?.value) continue;
    number = Math.max(number, r.value[0].length);
    unit = Math.max(unit, r.value[1].length);
  }
  if (number + 1 + unit < VALUE.length) number = VALUE.length - unit;
  const width = number + 1 + unit;
  const line = (a: string, b: string): string => `| ${a.padEnd(left)} | ${b.padEnd(width)} |\n`;
  let out = line(TITLE, VALUE) + line("-".repeat(left), "-".repeat(width));
  for (const r of list) {
    const m = mark(r);
    out += line(label(r).padEnd(left - m.length) + m, r?.value ? `${r.value[0].padStart(number)} ${r.value[1]}` : "");
  }
  if (noted.length) out += "\n" + noted.map((r, i) => `[${i + 1}] ${r!.note}\n`).join("");
  return out;
}
