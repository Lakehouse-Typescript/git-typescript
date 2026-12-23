import { badVariable, missingValue } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { alloc, putU32, putU64, type BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { posixRegExp, regexProblem, usesUtf8 } from "../util/regex.js";
import type { BitmapIndex } from "./open.js";
import { Bits } from "./bits.js";
import { ewahSize, packBits, writeEwah } from "./ewah.js";
import type { ReachBuilder } from "./reach.js";
import type { BitSource } from "./source.js";

const SECTION = "bitmappseudomerge";
/** Groups of recent commits that would get smaller than this are not made. */
const MIN_GROUP = 8;

export interface MergeSettings {
  name: BStr;
  pattern: RegExp | null;
  decay: number;
  sampleRate: number;
  threshold: number;
  maxMerges: number;
  stableThreshold: number;
  stableSize: number;
}

/** A group of commits at refs, with everything they lead to together. */
export interface NewMerge {
  /** Its commits, once for every ref. */
  members: readonly number[];
  commits: Bits;
  objects: Bits;
}

/** The groups that are configured. */
export function mergeSettings(repo: Repository): MergeSettings[] {
  const { ctx, config } = repo;
  const { clock } = ctx;
  const ago = (text: BStr): number => parseExpiry(text, clock)!;
  const groups = new Map<BStr, MergeSettings>();
  for (const e of config.entries) {
    if (!e.key.startsWith(SECTION + ".")) continue;
    const dot = e.key.lastIndexOf(".");
    if (dot < SECTION.length + 1) continue;
    const name = e.key.slice(SECTION.length + 1, dot);
    let g = groups.get(name);
    if (!g) {
      g = { name, pattern: null, decay: 1, sampleRate: 1, threshold: ago("1.week.ago"), maxMerges: 64, stableThreshold: ago("1.month.ago"), stableSize: 512 };
      groups.set(name, g);
    }
    const text = (): BStr => {
      if (e.value === null) throw missingValue(e);
      return e.value;
    };
    const number = (): number => {
      const v = text();
      const n = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(v) ? Number(v) : NaN;
      if (Number.isNaN(n)) throw fatal(`bad numeric config value '${v}' for '${e.key}': invalid unit`, "CONFIG_INVALID");
      return n;
    };
    const time = (): number => {
      const t = parseExpiry(text(), clock);
      if (t === null) throw badVariable(e, `'${e.value}' for '${e.key}' is not a valid timestamp`);
      return t;
    };
    const within = (n: number, ok: boolean, rule: string, fallback: number): number => {
      if (ok) return n;
      ctx.warning(`${e.key} must be ${rule}, using default`);
      return fallback;
    };
    switch (e.key.slice(dot + 1)) {
      case "pattern": {
        const p = "^" + text();
        const o = { extended: true, utf8: usesUtf8(ctx.env) };
        if (regexProblem(p, o)) throw fatal(`failed to load pseudo-merge regex for ${name}: '${p}'`, "CONFIG_INVALID");
        g.pattern = posixRegExp(p, o);
        break;
      }
      case "decay":
        g.decay = Math.trunc(number());
        g.decay = within(g.decay, g.decay >= 0, "non-negative", 1);
        break;
      case "samplerate":
        g.sampleRate = number();
        g.sampleRate = within(g.sampleRate, g.sampleRate > 0 && g.sampleRate <= 1, "between 0 (exclusive) and 1", 1);
        break;
      case "threshold":
        g.threshold = time();
        break;
      case "maxmerges":
        g.maxMerges = Math.trunc(number());
        g.maxMerges = within(g.maxMerges, g.maxMerges >= 0, "non-negative", 64);
        break;
      case "stablethreshold":
        g.stableThreshold = time();
        break;
      case "stablesize":
        g.stableSize = Math.trunc(number());
        g.stableSize = within(g.stableSize, g.stableSize > 0, "positive", 512);
        break;
    }
  }
  const list = [...groups.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const g of list) {
    if (!g.pattern) throw fatal(`pseudo-merge group '${g.name}' missing required pattern`, "CONFIG_INVALID");
    if (g.threshold < g.stableThreshold) throw fatal(`pseudo-merge group '${g.name}' has unstable threshold before stable one`, "CONFIG_INVALID");
  }
  return list;
}

/** Share `total` commits out among groups that get smaller by a power law. */
function groupSizes(total: number, max: number, decay: number): number[] {
  let sum = 0;
  for (let n = 1; n <= max; n++) sum += n ** -decay;
  const out: number[] = [];
  let left = total;
  for (let n = 1; n <= max && left > 0; n++) {
    let size = Math.round((total / sum) * n ** -decay);
    if (size < MIN_GROUP || size > left) size = left;
    out.push(size);
    left -= size;
  }
  return out;
}

export class PseudoMergePlan {
  private constructor(
    private readonly repo: Repository,
    private readonly source: BitSource,
    private readonly groups: readonly CommitNode[][],
  ) {}

  /** `hasBitmap` tells which commits have one of their own. Null when nothing is configured or found. */
  static make(repo: Repository, settings: readonly MergeSettings[], source: BitSource, hasBitmap: (oid: Oid) => boolean): PseudoMergePlan | null {
    if (settings.length === 0) return null;
    const refs = repo.refs.list();
    const groups: CommitNode[][] = [];
    const nodes = new Map<Oid, CommitNode | null>();
    const commitOf = (oid: Oid): CommitNode | null => {
      let n = nodes.get(oid);
      if (n === undefined) {
        const commit = source.find(oid) >= 0 ? repo.peelTo(oid, "commit") : null;
        nodes.set(oid, (n = commit && source.find(commit) >= 0 ? repo.tryNode(commit) : null));
      }
      return n;
    };
    for (const g of settings) {
      const parts = new Map<BStr, { stable: CommitNode[]; recent: CommitNode[] }>();
      for (const r of refs) {
        const m = g.pattern!.exec(r.name);
        const c = m && r.oid && commitOf(r.oid);
        if (!m || !c) continue;
        const key = m.length === 1 ? m[0] : m.slice(1).filter((x) => x !== undefined).join("-");
        let part = parts.get(key);
        if (!part) parts.set(key, (part = { stable: [], recent: [] }));
        if (c.date <= g.stableThreshold) part.stable.push(c);
        else if (c.date <= g.threshold && !hasBitmap(c.oid)) part.recent.push(c);
      }
      const byAge = (list: readonly CommitNode[]): CommitNode[] => [...list].sort((a, b) => a.date - b.date);
      for (const { stable, recent } of parts.values()) {
        const old = byAge(stable);
        for (let i = 0; i < old.length; i += g.stableSize) groups.push(old.slice(i, i + g.stableSize));
        const list = byAge(recent);
        const step = Math.max(1, Math.floor(1 / g.sampleRate));
        let at = 0;
        for (const size of groupSizes(list.length, g.maxMerges, g.decay)) {
          const some = list.slice(at, at + size).filter((_, i) => (at + i) % step === 0);
          at += size;
          if (some.length > 0) groups.push(some);
        }
      }
    }
    return groups.length === 0 ? null : new PseudoMergePlan(repo, source, groups);
  }

  get count(): number {
    return this.groups.length;
  }

  /** Work out what each group leads to. Returns the number of groups taken over from `old`. */
  build(reach: ReachBuilder, old: BitmapIndex | null, moved: (bits: Bits) => Bits | null, onBuilt: () => void): { merges: NewMerge[]; reused: number } {
    const { source } = this;
    let reused = 0;
    const before = new Map<string, Bits>();
    for (const m of old?.merges ?? []) {
      const commits = moved(m.commits);
      if (commits) before.set([...commits].join(), m.objects);
    }
    const merges = this.groups.map((g) => {
      const members = g.map((c) => source.find(c.oid));
      const commits = new Bits(source.count);
      for (const bit of members) commits.set(bit);
      const had = before.get([...commits].join());
      const objects = had ? moved(had) : null;
      if (objects) reused++;
      onBuilt();
      return { members, commits, objects: objects ?? reach.union(g) };
    });
    return { merges, reused };
  }
}

/** The part of the file with the pseudo-merges, which starts at `start`. */
export function encodeMerges(merges: readonly NewMerge[], start: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let at = start;
  const add = (b: Uint8Array): void => {
    parts.push(b);
    at += b.length;
  };
  const offsets: number[] = [];
  const holders = new Map<number, number[]>();
  for (const m of merges) {
    offsets.push(at);
    for (const bit of m.members) {
      const list = holders.get(bit);
      if (list) list.push(at);
      else holders.set(bit, [at]);
    }
    for (const bits of [m.commits, m.objects]) {
      const e = packBits(bits);
      const b = alloc(ewahSize(e));
      writeEwah(e, b, 0);
      add(b);
    }
  }
  const lookup = at - start;
  const table = alloc(holders.size * 12);
  const shared: Uint8Array[] = [];
  let next = at + table.length;
  [...holders].sort((a, b) => a[0] - b[0]).forEach(([bit, list], i) => {
    putU32(table, i * 12, bit);
    if (list.length === 1) {
      putU64(table, i * 12 + 4, list[0]!);
      return;
    }
    putU64(table, i * 12 + 4, next);
    table[i * 12 + 4]! |= 0x80;
    const b = alloc(4 + list.length * 8);
    putU32(b, 0, list.length);
    list.forEach((o, k) => putU64(b, 4 + k * 8, o));
    shared.push(b);
    next += b.length;
  });
  add(table);
  for (const b of shared) add(b);
  const tail = alloc(merges.length * 8 + 24);
  offsets.forEach((o, i) => putU64(tail, i * 8, o));
  const end = merges.length * 8;
  putU32(tail, end, merges.length);
  putU32(tail, end + 4, holders.size);
  putU64(tail, end + 8, lookup);
  putU64(tail, end + 16, at + tail.length - start);
  add(tail);
  return parts;
}
