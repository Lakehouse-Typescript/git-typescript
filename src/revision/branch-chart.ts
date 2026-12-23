import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { CommitQueue, newestFirst, topoSort } from "./graph.js";

/** The table `git show-branch` draws: which commits several tips have, down to the first one they share. */

export interface ChartTip {
  name: BStr;
  oid: Oid;
}

export interface ChartOptions {
  /** Order of the rows: children first, or by date as far as that allows. */
  byDate: boolean;
  /** How many rows to show after the first shared commit. */
  more: number;
  /** Keep merges that only one tip has. */
  sparse: boolean;
  /** Leave out what the first tip has. */
  topics: boolean;
}

export interface ChartRow {
  commit: CommitNode;
  /** One bit for each tip that has it. */
  tips: number;
  /** Relative to a tip: "topic~2^2". */
  name: BStr;
}

interface Name {
  from: BStr;
  back: number;
}
const spell = (n: Name): BStr => (n.back === 0 ? n.from : n.from + (n.back === 1 ? "^" : `~${n.back}`));

export function chart(repo: Repository, tips: readonly ChartTip[], o: ChartOptions): ChartRow[] {
  const all = 2 ** tips.length - 1;
  const seen = collect(repo, tips, all, o.more);
  // Of commits as old as each other the one found last comes first.
  const list = topoSort([...seen.keys()].reverse().sort(newestFirst), false, o.byDate);
  const names = nameCommits(list, tips);
  const rows: ChartRow[] = [];
  const heads = new Set(tips.map((t) => t.oid));
  let { more } = o;
  let shared = false;
  for (const c of list) {
    const has = seen.get(c)!;
    if (has === all) shared = true;
    const lone = c.parents.length > 1 && (has & (has - 1)) === 0 && !heads.has(c.oid);
    if (has !== all && ((o.topics && has & 1) || (!o.sparse && lone))) continue;
    rows.push({ commit: c, tips: has, name: spell(names.get(c.oid)!) });
    if (shared && --more < 0) break;
  }
  return rows;
}

/** The history of the tips, newest first, until only what follows shared commits is left and `more` of that are found. */
function collect(repo: Repository, tips: readonly ChartTip[], all: number, more: number): Map<CommitNode, number> {
  const SHARED = all + 1;
  const flags = new Map<CommitNode, number>();
  const queue = new CommitQueue();
  const queued = new Set<CommitNode>();
  /** Those in the queue that are not known to be older than a shared commit. */
  const open = new Set<CommitNode>();
  const mark = (oid: Oid, bits: number): boolean => {
    const c = repo.node(oid);
    const had = flags.get(c) ?? 0;
    if ((had | bits) === had) return false;
    flags.set(c, had | bits);
    // With clocks that are off a commit can turn out to be shared after its parents were seen.
    if (!queued.has(c)) queue.push(c);
    queued.add(c);
    if (bits & SHARED) open.delete(c);
    else open.add(c);
    return had === 0;
  };
  tips.forEach((t, i) => {
    mark(t.oid, 1 << i);
  });
  for (let c = queue.pop(); c; c = queue.pop()) {
    const extra = !open.size;
    if (extra && more <= 0) break;
    queued.delete(c);
    open.delete(c);
    let bits = flags.get(c)!;
    if ((bits & all) === all) flags.set(c, (bits |= SHARED));
    for (const p of c.parents) if (mark(p, bits) && extra) more--;
  }
  for (const [c, bits] of flags) flags.set(c, bits & all);
  return flags;
}

/** Say how to get to each commit from a tip, along first parents where possible. */
function nameCommits(list: readonly CommitNode[], tips: readonly ChartTip[]): Map<Oid, Name> {
  const names = new Map<Oid, Name>();
  for (const t of tips) if (!names.has(t.oid)) names.set(t.oid, { from: t.name, back: 0 });
  const nodes = new Map(list.map((c) => [c.oid, c]));
  const follow = (start: CommitNode): void => {
    let n = names.get(start.oid)!;
    for (let c: CommitNode | undefined = start; c; c = nodes.get(c.parents[0]!)) {
      const p: Oid | undefined = c.parents[0];
      if (p === undefined || names.has(p)) return;
      n = { from: n.from, back: n.back + 1 };
      names.set(p, n);
    }
  };
  for (const c of list) if (names.has(c.oid)) follow(c);
  for (let changed = true; changed; ) {
    changed = false;
    for (const c of list) {
      const n = names.get(c.oid);
      if (!n) continue;
      c.parents.forEach((p, i) => {
        if (i === 0 || names.has(p)) return;
        names.set(p, { from: `${spell(n)}^${i + 1}`, back: 0 });
        changed = true;
        const node = nodes.get(p);
        if (node) follow(node);
      });
    }
  }
  return names;
}
