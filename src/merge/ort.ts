import type { Oid } from "../objects/hash.js";
import { compareTreeEntries, encodeTree, type TreeEntry } from "../objects/tree.js";
import { S_IFDIR, S_IFGITLINK, S_IFLNK, S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { mergeBasesMany } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { bytesEqual, cmp, EMPTY, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { Attributes } from "../worktree/attributes.js";
import { blobToMerge, FileMerger, MergeFailure, type FileMergeOptions } from "./driver.js";
import type { Merge3Options } from "./merge3.js";
import { dirOf, DirectoryRenames, RenameFinder, type FileVersion, type MovedFile, type Need, type KnownRenames } from "./renames.js";
import { mergeSubmodule, type SubmoduleConflict } from "./submodule.js";
import { shiftTree } from "./subtree.js";

/** The "ort" merge strategy, working on objects only: files and the index are the caller's business. */

export interface TreeMergeOptions {
  labels: { ours: BStr; theirs: BStr; base?: BStr };
  favor?: Merge3Options["favor"];
  xdiff?: FileMergeOptions["xdiff"];
  style?: Merge3Options["style"];
  renormalize?: boolean;
  detectRenames?: boolean;
  /** Least similarity out of 60000. */
  renameScore?: number;
  renameLimit?: number;
  directoryRenames?: "none" | "conflict" | "apply";
  /** -Xsubtree: null for off, "" to guess where the other tree belongs. */
  subtree?: BStr | null;
  /** Keep new objects in memory only. */
  dryRun?: boolean;
}
export interface ConflictStage {
  path: BStr;
  stage: 1 | 2 | 3;
  mode: number;
  oid: Oid;
}
export interface MergeMessage {
  type: BStr;
  paths: BStr[];
  text: BStr;
}
export interface TreeMergeResult {
  clean: boolean;
  /** Result tree; conflicted files hold markers. */
  tree: Oid;
  conflicts: ConflictStage[];
  messages: MergeMessage[];
  /** Setting for merge.renameLimit that would have allowed a full search for renames, or 0. */
  limitNeeded: number;
  /** Submodules left in conflict, for `adviseSubmodules`. */
  submodules: SubmoduleConflict[];
}

type Side = 1 | 2;
const other = (s: Side): Side => (s === 1 ? 2 : 1);

type Version = FileVersion;
const NONE: Version = { mode: 0, oid: "" };
const present = (v: Version): boolean => v.mode !== 0;
const same = (a: Version, b: Version): boolean => a.mode === b.mode && a.oid === b.oid;
const kind = (v: Version): number => v.mode & S_IFMT;
const isTree = (v: Version): boolean => kind(v) === S_IFDIR;

/** What is known about one path. Sides count as 0 for the base, 1 for ours and 2 for theirs. */
interface Entry {
  path: BStr;
  v: [Version, Version, Version];
  /** Name of the file on each side, which renames make different from `path`. */
  names: [BStr, BStr, BStr];
  /** Sides that have a directory here, as bits. */
  dirs: number;
  /** Final content; NONE when nothing stays here. */
  result: Version | null;
  /** Something about the path itself is in conflict, whatever its content. */
  conflict: boolean;
  /** Both sides added the same file. */
  agreed: boolean;
  /** Not to be dropped or replaced just because it did not change here: the other side knows it under another name or type. */
  moved: boolean;
}

interface Pair {
  side: Side;
  /** Null for a new file. */
  from: BStr | null;
  to: BStr;
}

interface ContentResult {
  clean: boolean;
  version: Version;
  binary?: boolean;
}

type Wanted = [Set<BStr>, Set<BStr>, Set<BStr>];

const RENAME_LIMIT = 7000;
const DEFAULT_SCORE = 30000;

class TreeMerge {
  private readonly entries = new Map<BStr, Entry>();
  private readonly dirs = new Map<BStr, number>();
  /** Directories that only one side changed. Nobody has to look inside unless files moved between directories. */
  private readonly closed = new Map<BStr, readonly Version[]>();
  private deep = false;
  /** Sides that lost a file which the other side changed or needs: their new directories are gone through file by file. */
  private readonly opened = new Set<Side>();
  private readonly log = new Map<BStr, MergeMessage[]>();
  /** Entries for the second half of paths with a different type on each side. */
  private readonly split: Entry[] = [];
  private readonly submodules: SubmoduleConflict[] = [];
  private clean = true;
  private limitNeeded = 0;
  private trees: readonly Oid[] = [];
  private readonly branch: [BStr, BStr, BStr];
  private readonly files: FileMerger;
  /** What this merge found out about the renames of each side; null when it would mislead a later merge. */
  learned: [KnownRenames, KnownRenames] | null = [
    { side: 1, to: new Map(), placed: new Set() },
    { side: 2, to: new Map(), placed: new Set() },
  ];

  constructor(
    private readonly repo: Repository,
    private readonly o: TreeMergeOptions,
    private readonly depth: number,
    files: FileMerger,
    private readonly finder: RenameFinder,
    private readonly before: KnownRenames | null,
  ) {
    this.branch = [o.labels.base ?? "", o.labels.ours, o.labels.theirs];
    this.files = o.renormalize ? files.with(new Attributes(repo, "checkout", () => ({ peek: (p) => this.attributesFile(p), get: () => null }))) : files;
  }

  private say(type: BStr, text: BStr, ...paths: BStr[]): void {
    const m = { type, paths, text };
    const l = this.log.get(paths[0]!);
    if (l) l.push(m);
    else this.log.set(paths[0]!, [m]);
  }
  private write(type: "blob" | "tree", data: Uint8Array): Oid {
    return this.o.dryRun ? this.repo.odb.addVirtual(type, data) : this.repo.odb.write(type, data);
  }

  run(trees: readonly [Oid, Oid, Oid]): TreeMergeResult {
    this.trees = trees;
    const lost = trees.find((t) => !this.known(t));
    if (lost !== undefined) this.giveUp(`Could not read ${lost}`);
    const { trace } = this.repo.ctx;
    trace.region("merge", "collect_merge_info", () => this.collect("", trees));
    for (const e of this.entries.values()) {
      if (e.result || !present(e.v[0])) continue;
      for (const side of [1, 2] as const) if (!present(e.v[side]) && !same(e.v[0], e.v[other(side)])) this.opened.add(side);
    }
    if (this.o.detectRenames ?? true) {
      const wanted = this.wantedDirectories();
      if (this.opened.size || wanted[1].size || wanted[2].size) {
        if (this.closed.size) trace.region("merge", "collect_merge_info", () => this.openAll());
        this.renames(wanted);
      } else if (this.before && this.learned) this.learned[this.before.side - 1] = this.before;
    }
    const stages: ConflictStage[] = [];
    const tree = trace.region("merge", "process_entries", () => {
      this.settle(stages);
      return this.build();
    });
    const messages = [...this.log].sort((a, b) => cmp(a[0], b[0])).flatMap(([, l]) => l);
    return { clean: this.clean, tree, conflicts: stages, messages, limitNeeded: this.limitNeeded, submodules: this.submodules };
  }

  // ---- reading the trees

  private entry(path: BStr): Entry {
    let e = this.entries.get(path);
    if (!e) {
      this.unfold(path);
      e = this.entries.get(path);
    }
    if (!e) this.entries.set(path, (e = { path, v: [NONE, NONE, NONE], names: [path, path, path], dirs: this.dirs.get(path) ?? 0, result: null, conflict: false, agreed: false, moved: false }));
    return e;
  }

  private giveUp(why: BStr): never {
    const { ctx } = this.repo;
    ctx.error(why);
    ctx.error(`collecting merge info failed for trees ${this.trees.join(", ")}`);
    throw new MergeFailure(null);
  }

  private known(tree: Oid): boolean {
    return tree === this.repo.algo.emptyTree || this.repo.odb.has(tree);
  }

  private collect(prefix: BStr, trees: readonly (Oid | null)[]): void {
    const names = new Map<BStr, Version[]>();
    trees.forEach((t, side) => {
      if (t === null) return;
      if (!this.known(t)) throw fatal(`unable to read tree (${t})`, "OBJECT_NOT_FOUND");
      for (const x of this.repo.tree(t)) {
        let l = names.get(x.name);
        if (!l) names.set(x.name, (l = [NONE, NONE, NONE]));
        if (present(l[side]!)) this.giveUp(`tree has duplicate entries for '${prefix}${x.name}'`);
        l[side] = x;
      }
    });
    for (const [name, v] of names) {
      const path = prefix + name;
      const [b, x, y] = v as [Version, Version, Version];
      const dirs = v.reduce((m, e, i) => (isTree(e) ? m | (1 << i) : m), 0);
      const e: Entry = { path, v: [b, x, y], names: [path, path, path], dirs, result: null, conflict: false, agreed: false, moved: false };
      if (same(b, x) && same(b, y)) {
        e.result = b;
        this.entries.set(path, e);
        continue;
      }
      if (dirs) {
        this.dirs.set(path, dirs);
        const change = same(b, x) ? y : same(b, y) ? x : null;
        if (change && !this.deep && v.every((s) => isTree(s) || !present(s))) {
          this.closed.set(path, v);
          e.result = change;
          this.entries.set(path, e);
          continue;
        }
        e.v = [b, x, y].map((s) => (isTree(s) ? NONE : s)) as Entry["v"];
        this.collect(path + "/", v.map((s) => (isTree(s) ? s.oid : null)));
      } else if (present(b) && present(x) && same(x, y)) e.result = x;
      e.agreed = !dirs && !present(b) && same(x, y);
      if (dirs !== 7) this.entries.set(path, e);
    }
  }

  private openAll(): void {
    this.deep = true;
    for (const [path, v] of this.closed) {
      const e = this.entries.get(path)!;
      this.entries.delete(path);
      if (e.dirs !== 7) this.entries.set(path, { ...e, v: [NONE, NONE, NONE], result: null });
      this.collect(path + "/", v.map((s) => (isTree(s) ? s.oid : null)));
    }
  }

  /** Replace a directory taken over as a whole by its content, when something has to go into it. */
  private unfold(path: BStr): void {
    for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
      const dir = path.slice(0, at);
      const e = this.entries.get(dir);
      if (!e?.result || !isTree(e.result)) continue;
      this.entries.delete(dir);
      this.dirs.set(dir, 7);
      this.collect(dir + "/", [e.result.oid, e.result.oid, e.result.oid]);
    }
  }

  /** Whether the base has a file, or a side a file or directory, at a path. */
  private occupied(path: BStr, side: Side): boolean {
    this.unfold(path);
    const e = this.entries.get(path);
    if (e && (present(e.v[0]) || present(e.v[side]))) return true;
    return this.holds(path, side);
  }

  private holds(path: BStr, side: Side): boolean {
    return ((this.dirs.get(path) ?? 0) & (1 << side)) !== 0;
  }

  // ---- renames

  private gone(side: Side): (dir: BStr) => boolean {
    return (dir) => {
      const m = this.dirs.get(dir) ?? 0;
      return (m & 1) !== 0 && (m & (1 << side)) === 0;
    };
  }

  /** For each side, the directories it removed that got new files on the other side. */
  private wantedDirectories(): Wanted {
    const wanted: Wanted = [new Set(), new Set(), new Set()];
    if (this.depth > 0 || (this.o.directoryRenames ?? "conflict") === "none") return wanted;
    for (const side of [1, 2] as const) {
      const gone = this.gone(side);
      for (const e of this.entries.values()) {
        if (present(e.v[0]) || !present(e.v[other(side)]) || this.closed.has(e.path)) continue;
        const d = dirOf(e.path);
        if (d !== "" && gone(d)) wanted[side].add(d);
      }
    }
    return wanted;
  }

  private renames(wanted: Wanted): void {
    const mode = this.o.directoryRenames ?? "conflict";
    const pairs: Pair[][] = [[], [], []];
    for (const side of [1, 2] as const) pairs[side] = this.find(side, wanted[side]);
    if (mode !== "none" && (wanted[1].size || wanted[2].size)) this.moveWithDirectories(pairs, wanted, mode);
    const all = [...pairs[1]!, ...pairs[2]!].filter((p) => p.from !== null);
    for (const p of all) this.learned?.[p.side - 1]!.to.set(p.from!, p.to);
    this.apply(all);
  }

  private find(side: Side, wanted: ReadonlySet<BStr>): Pair[] {
    let sources: MovedFile[] = [];
    const targets: MovedFile[] = [];
    for (const e of [...this.entries.values()].sort((a, b) => cmp(a.path, b.path))) {
      if (e.result) continue;
      const [b] = e.v;
      const s = e.v[side];
      // Empty files are all alike, which says nothing about where one went.
      if (present(b) && !present(s) && b.oid !== this.repo.algo.emptyBlob) sources.push({ path: e.path, ...b });
      else if (!present(b) && present(s)) targets.push({ path: e.path, ...s });
    }
    const o = other(side);
    // Directories that only this side has come last.
    const own = (path: BStr): BStr => {
      for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) if (this.dirs.get(path.slice(0, at)) === 1 << side) return path.slice(0, at);
      return "";
    };
    const late = new Map(targets.map((t) => [t, own(t.path)]));
    targets.sort((a, b) => cmp(late.get(b)!, late.get(a)!) * (late.get(a) && late.get(b) ? 1 : -1) || cmp(a.path, b.path));
    const before = this.before?.side === side ? this.before : null;
    const need = (path: BStr): Need => {
      const e = this.entries.get(path)!;
      if (!same(e.v[0], e.v[o])) return "content";
      if (wanted.size) for (let d = dirOf(path); d !== ""; d = dirOf(d)) if (wanted.has(d) && !before?.placed.has(d)) return "location";
      return "none";
    };
    if (sources.some((f) => need(f.path) !== "none")) this.opened.add(side);
    const known = new Map<BStr, BStr>();
    const fresh = new Set(before ? targets.map((t) => t.path) : []);
    const learned = this.learned?.[side - 1];
    if (before) {
      sources = sources.filter((f) => {
        const to = before.to.get(f.path);
        if (to === null) learned?.to.set(f.path, null);
        else if (to !== undefined && fresh.has(to)) known.set(to, f.path);
        else return true;
        return false;
      });
    }
    const r = this.finder.search({ sources, targets, need, wanted, known, score: this.o.renameScore ?? DEFAULT_SCORE, limit: this.o.renameLimit ?? RENAME_LIMIT });
    for (const f of r.unmatched) learned?.to.set(f, null);
    for (const d of [...(before?.placed ?? []), ...wanted]) learned?.placed.add(d);
    if (r.limitNeeded) this.learned = null;
    this.limitNeeded = Math.max(this.limitNeeded, r.limitNeeded);
    return targets.map((t) => ({ side, from: r.found.get(t.path) ?? null, to: t.path }));
  }

  /** New files follow the directory they were put into when the other side renamed it. */
  private moveWithDirectories(pairs: Pair[][], wanted: Wanted, mode: "conflict" | "apply"): void {
    const moved = ([1, 2] as const).map((side) => {
      const gone = this.gone(side);
      const need = wanted[side];
      const inside = (dir: BStr): boolean => {
        for (let d = dir; d !== ""; d = dirOf(d)) if (need.has(d)) return true;
        return false;
      };
      const list = pairs[side]!.filter((p) => p.from !== null).map((p) => [p.from!, p.to] as const);
      return new DirectoryRenames(need.size ? list : [], (d) => gone(d) && inside(d));
    });
    for (const d of [...moved[0]!.to.keys()]) {
      if (!moved[1]!.to.has(d)) continue;
      moved[0]!.to.delete(d);
      moved[1]!.to.delete(d);
    }
    for (const side of [1, 2] as const) {
      const mine = moved[side - 1]!;
      for (const d of mine.split) {
        this.say("CONFLICT(directory rename unclear split)", `CONFLICT (directory rename split): Unclear where to rename ${d} to; it was renamed to multiple other directories, with no destination getting a majority of the files.`, d);
        this.clean = false;
      }
    }
    const destinations = ([1, 2] as const).map((side) => {
      const theirs = moved[other(side) - 1]!;
      const all = new Set<BStr>();
      if (theirs.to.size === 0) return all;
      for (const p of pairs[side]!) {
        const dir = theirs.covering(p.to);
        if (dir !== null) all.add(theirs.apply(p.to, dir));
      }
      return all;
    });
    for (const side of [1, 2] as const) {
      const theirs = moved[other(side) - 1]!;
      if (theirs.to.size === 0) continue;
      const mine = moved[side - 1]!;
      const plan = new Map<Pair, { dir: BStr; to: BStr }>();
      const into = new Map<BStr, BStr[]>();
      for (const p of pairs[side]!) {
        const dir = theirs.covering(p.to);
        if (dir === null || destinations[other(side) - 1]!.has(p.to)) continue;
        const to = theirs.apply(p.to, dir);
        plan.set(p, { dir, to });
        into.set(to, [...(into.get(to) ?? []), p.to]);
      }
      const refused = new Set<BStr>();
      for (const [p, { dir, to }] of plan) {
        if (mine.to.has(theirs.to.get(dir)!)) {
          const target = theirs.to.get(dir)!;
          this.say("Directory rename skipped since directory was renamed on both sides", `WARNING: Avoiding applying ${dir} -> ${target} rename to ${p.to}, because ${target} itself was renamed.`, dir, p.to, target);
          continue;
        }
        if (refused.has(to)) continue;
        const sources = into.get(to)!;
        if (p.from === to ? this.holds(to, side) : this.occupied(to, side)) {
          refused.add(to);
          this.clean = false;
          this.say("CONFLICT (file in way of directory rename)", `CONFLICT (implicit dir rename): Existing file/dir at ${to} in the way of implicit directory rename(s) putting the following path(s) there: ${sources.join(", ")}.`, to, ...sources);
        } else if (sources.length > 1) {
          refused.add(to);
          this.clean = false;
          this.say("CONFLICT(directory rename collision)", `CONFLICT (implicit dir rename): Cannot map more than one path to ${to}; implicit directory renames tried to put these paths there: ${sources.join(", ")}`, to, ...sources);
        } else this.relocate(p, to, mode);
      }
    }
  }

  private relocate(p: Pair, to: BStr, mode: "conflict" | "apply"): void {
    const { side } = p;
    const src = this.entry(p.to);
    const dst = this.entry(to);
    dst.v[side] = src.v[side];
    dst.names[side] = p.to;
    src.v[side] = NONE;
    const here = this.branch[side]!;
    const there = this.branch[other(side)]!;
    if (mode === "conflict") {
      dst.conflict = true;
      const text = p.from === null
        ? `CONFLICT (file location): ${p.to} added in ${here} inside a directory that was renamed in ${there}, suggesting it should perhaps be moved to ${to}.`
        : `CONFLICT (file location): ${p.from} renamed to ${p.to} in ${here}, inside a directory that was renamed in ${there}, suggesting it should perhaps be moved to ${to}.`;
      this.say("CONFLICT (directory rename suggested)", text, to, p.to);
    } else {
      const text = p.from === null
        ? `Path updated: ${p.to} added in ${here} inside a directory that was renamed in ${there}; moving it to ${to}.`
        : `Path updated: ${p.from} renamed to ${p.to} in ${here}, inside a directory that was renamed in ${there}; moving it to ${to}.`;
      this.say("Path updated due to directory rename", text, to, p.to);
    }
    this.learned?.[other(side) - 1]!.to.set(p.to, to);
    p.to = to;
  }

  private apply(list: Pair[]): void {
    list.sort((a, b) => cmp(a.from!, b.from!));
    for (let i = 0; i < list.length; i++) {
      const p = list[i]!;
      const q = list[i + 1];
      // A directory rename can bring a file back to where it was.
      if (p.from === p.to) {
        this.entry(p.to).moved = true;
        continue;
      }
      if (q?.from === p.from) {
        i++;
        this.bothRenamed(p.from!, p.to, q.to);
      } else this.oneRenamed(p);
    }
  }

  private bothRenamed(from: BStr, to1: BStr, to2: BStr): void {
    const src = this.entry(from);
    const a = this.entry(to1);
    if (to1 === to2) {
      a.v[0] = src.v[0];
      src.v[0] = NONE;
      this.learned = null;
      return;
    }
    const b = this.entry(to2);
    const names: Entry["names"] = [from, to1, to2];
    const r = this.content(from, names, [src.v[0], a.v[1], b.v[2]], 1);
    if (!r.clean && r.binary) {
      // Every side keeps its own version under its own name.
    } else {
      a.v[1] = r.version;
      b.v[2] = r.version;
    }
    src.conflict = a.conflict = b.conflict = true;
    this.say("CONFLICT (rename/rename)", `CONFLICT (rename/rename): ${from} renamed to ${to1} in ${this.branch[1]} and to ${to2} in ${this.branch[2]}.`, from, to1, to2);
  }

  private oneRenamed(p: Pair): void {
    const { side, to } = p;
    const from = p.from!;
    const o = other(side);
    const src = this.entry(from);
    const dst = this.entry(to);
    const left = src.v[o];
    if (present(left) && (kind(left) === S_IFREG) !== (kind(src.v[0]) === S_IFREG)) {
      dst.v[0] = src.v[0];
      dst.names[0] = from;
      dst.moved = true;
      src.v[0] = NONE;
      return;
    }
    const deleted = !present(left);
    const collides = present(dst.v[o]);
    if (deleted) {
      this.say("CONFLICT (rename/delete)", `CONFLICT (rename/delete): ${from} renamed to ${to} in ${this.branch[side]}, but deleted in ${this.branch[o]}.`, to, from);
      dst.conflict = true;
      if (!collides) {
        dst.v[0] = src.v[0];
        dst.names[0] = from;
      }
      src.v[0] = NONE;
      return;
    }
    if (collides) {
      const v: Entry["v"] = [src.v[0], NONE, NONE];
      v[side] = dst.v[side];
      v[o] = left;
      const names: Entry["names"] = [from, from, from];
      names[side] = to;
      const r = this.content(from, names, v, 1);
      dst.v[side] = r.version;
      if (!r.clean) {
        this.say("CONFLICT (rename involved in collision)", `CONFLICT (rename involved in collision): rename of ${from} -> ${to} has content conflicts AND collides with another path; this may result in nested conflict markers.`, to, from);
      }
    } else {
      dst.v[0] = src.v[0];
      dst.v[o] = left;
      dst.names[0] = from;
      dst.names[o] = from;
      dst.moved = kind(left) !== kind(src.v[0]);
    }
    src.v[0] = NONE;
    src.v[o] = NONE;
  }

  // ---- deciding each path

  private settle(stages: ConflictStage[]): void {
    const order = [...this.entries.keys()].sort(cmp);
    const full = new Set<BStr>();
    const occupy = (path: BStr): void => {
      for (let d = dirOf(path); d !== "" && !full.has(d); d = dirOf(d)) full.add(d);
    };
    const conflicted: Entry[] = [];
    if (this.repo.partial) this.repo.prefetch([...this.entries.values()].flatMap((e) => this.wantedBlobs(e)));
    for (let i = order.length - 1; i >= 0; i--) {
      const e = this.entries.get(order[i]!)!;
      const at = e.path;
      this.decide(e, full.has(e.path));
      if (e.path !== at) {
        this.entries.delete(at);
        this.entries.set(e.path, e);
      }
      if (e.conflict) conflicted.push(e);
      if (present(e.result!)) occupy(e.path);
    }
    conflicted.push(...this.split);
    conflicted.sort((a, b) => cmp(a.path, b.path));
    for (const e of conflicted) {
      this.clean = false;
      e.v.forEach((v, i) => {
        if (present(v)) stages.push({ path: e.path, stage: (i + 1) as 1 | 2 | 3, mode: v.mode, oid: v.oid });
      });
    }
  }

  /** A free name for a file that cannot stay where it is. */
  private aside(path: BStr, side: Side): BStr {
    const base = `${path}~${this.branch[side]!.replace(/\//g, "_")}`;
    let name = base;
    for (let n = 0; this.entries.has(name) || this.dirs.has(name); n++) name = `${base}_${n}`;
    return name;
  }

  /** Contents that settling an entry will need. */
  private wantedBlobs({ v, result }: Entry): Oid[] {
    const [b, x, y] = v;
    if (result || kind(x) !== S_IFREG || kind(y) !== S_IFREG || x.oid === y.oid || x.oid === b.oid || y.oid === b.oid) return [];
    return (kind(b) === S_IFREG ? [b, x, y] : [x, y]).map((s) => s.oid);
  }

  private decide(e: Entry, dirInWay: boolean): void {
    if (e.result) return;
    const [b, x, y] = e.v;
    if (!present(x) && !present(y) && (dirInWay || !present(b))) {
      e.conflict = false;
      e.result = NONE;
      return;
    }
    if (!e.conflict && !(e.moved && kind(x) !== kind(y))) {
      const r = same(b, x) ? y : same(b, y) ? x : same(x, y) || e.agreed ? x : null;
      if (r && (!dirInWay || (!present(r) && !this.opened.has(e.dirs === 2 ? 1 : 2)))) {
        e.result = r;
        return;
      }
    }
    // Both sides had added the same file here before a rename brought in something else.
    if (e.agreed && !dirInWay && present(x)) {
      e.result = x;
      return;
    }
    const side: Side = e.dirs & 2 ? 2 : e.dirs & 4 ? 1 : present(x) ? 1 : 2;
    const replaced = !e.conflict && !e.moved && same(b, e.v[side]) && !present(e.v[other(side)]);
    if (dirInWay && (present(x) || present(y))) {
      const old = e.path;
      e.path = this.aside(old, side);
      this.say("CONFLICT (file/directory)", `CONFLICT (file/directory): directory in the way of ${old} from ${this.branch[side]}; moving it to ${e.path} instead.`, e.path, old);
      if (replaced) {
        e.result = NONE;
        return;
      }
      e.conflict = true;
    }
    if (present(x) && present(y)) {
      const merged = this.decideBoth(e);
      if (merged && dirInWay) {
        // What is left to settle is only where the merged file goes.
        e.v = [NONE, NONE, NONE];
        e.v[side] = e.result!;
      }
    } else if (present(b) && (present(x) || present(y))) {
      const has: Side = present(x) ? 1 : 2;
      const v = e.v[has];
      if (e.moved || !this.alike(e.path, b, v) || (!e.conflict && b.mode !== v.mode)) {
        const [here, there] = [this.branch[has]!, this.branch[other(has)]!];
        this.say("CONFLICT (modify/delete)", `CONFLICT (modify/delete): ${e.path} deleted in ${there} and modified in ${here}.  Version ${here} of ${e.path} left in tree.`, e.path);
        e.conflict = true;
      }
      e.result = !e.conflict ? NONE : this.depth > 0 ? b : v;
    } else e.result = present(x) ? x : y;
  }

  /** Returns whether the versions could be merged. */
  private decideBoth(e: Entry): boolean {
    const [b, x, y] = e.v;
    if (kind(x) !== kind(y)) {
      this.decideTypes(e);
      return false;
    }
    const r = this.content(e.path, e.names, [b, x, y], 0);
    e.result = r.version;
    if (r.clean) return true;
    e.conflict = true;
    const why = kind(x) === S_IFGITLINK ? "submodule" : !present(b) ? "add/add" : "content";
    this.say("CONFLICT (contents)", `CONFLICT (${why}): Merge conflict in ${e.path}`, e.path);
    return false;
  }

  /** A path that is a file on one side and something else on the other: each kind gets its own name. */
  private decideTypes(e: Entry): void {
    const { path } = e;
    const [b, x, y] = e.v;
    const moveX = kind(x) === S_IFREG || kind(y) !== S_IFREG;
    const moveY = kind(y) === S_IFREG || kind(x) !== S_IFREG;
    const split = (side: Side, name: BStr): void => {
      const v: Entry["v"] = [kind(b) === kind(e.v[side]) ? b : NONE, NONE, NONE];
      v[side] = e.v[side];
      this.entries.set(name, { ...e, path: name, v, result: this.depth > 0 ? NONE : v[side], conflict: true });
      this.split.push(this.entries.get(name)!);
    };
    const nameX = moveX ? this.aside(path, 1) : path;
    if (moveX) split(1, nameX);
    const nameY = moveY ? this.aside(path, 2) : path;
    if (moveY) split(2, nameY);
    const both = moveX && moveY;
    this.say("CONFLICT (distinct modes)", `CONFLICT (distinct types): ${path} had different types on each side; renamed ${both ? "both" : "one"} of them so each can be recorded somewhere.`, path, ...[nameX, nameY].filter((n) => n !== path));
    e.conflict = true;
    const stay = moveX ? y : x;
    e.v = [!both && kind(b) === kind(stay) ? b : NONE, moveX ? NONE : x, moveY ? NONE : y];
    e.result = this.depth > 0 ? b : both ? NONE : stay;
  }

  /** Three-way merge of one file, link or submodule. `path` is used for messages and attributes. */
  private content(path: BStr, names: Entry["names"], v: Entry["v"], extra: number): ContentResult {
    const [b, x, y] = v;
    let clean = true;
    let mode: number;
    if (x.mode === y.mode || x.mode === b.mode) mode = y.mode;
    else {
      mode = x.mode;
      clean = y.mode === b.mode;
    }
    const base = present(b) && kind(b) === kind(x) ? b : NONE;
    if (x.oid === y.oid || x.oid === base.oid) return { clean, version: { mode, oid: y.oid } };
    if (y.oid === base.oid) return { clean, version: { mode, oid: x.oid } };
    const take = (s: Version, ok: boolean): ContentResult => ({ clean: ok, version: { mode, oid: s.oid } });
    if (kind(x) === S_IFLNK) {
      if (this.depth > 0) return { clean: false, version: base };
      if (this.o.favor === "ours") return take(x, clean);
      if (this.o.favor === "theirs") return take(y, clean);
      return take(x, false);
    }
    if (kind(x) === S_IFGITLINK) {
      const r = mergeSubmodule(this.repo, path, base.oid, x.oid, y.oid);
      if (r.oid !== null) return take({ mode, oid: r.oid }, clean);
      this.say(r.type!, r.text!, path);
      this.submodules.push(r.conflict!);
      return this.depth > 0 ? { clean: false, version: base } : take(x, false);
    }
    const plain = names[1] === names[2] && (!present(b) || names[0] === names[1]);
    const label = (i: number): BStr => (plain ? this.branch[i]! : `${this.branch[i]}:${names[i]}`);
    const r = this.files.merge(present(base) ? blobToMerge(this.repo, base.oid) : EMPTY, blobToMerge(this.repo, x.oid), blobToMerge(this.repo, y.oid), {
      path,
      labels: { base: label(0), ours: label(1), theirs: label(2) },
      style: this.o.style,
      favor: this.depth > 0 ? null : this.o.favor,
      xdiff: this.o.xdiff,
      extraMarkers: extra + 2 * this.depth,
      virtual: this.depth > 0,
      renormalize: this.o.renormalize,
    });
    if (r.status === "binary") this.say("CONFLICT (binary)", `warning: Cannot merge binary files: ${path} (${label(1)} vs. ${label(2)})`, path);
    this.say("Auto-merging", `Auto-merging ${path}`, path);
    return { clean: clean && r.status === "clean", version: { mode, oid: this.write("blob", r.text) }, binary: r.status === "binary" };
  }

  /** The version of a .gitattributes file that decides how the others are normalized. */
  private attributesFile(path: BStr): Version | null {
    for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
      const r = this.entries.get(path.slice(0, at))?.result;
      if (r && isTree(r)) return this.repo.treeEntry(r.oid, path.slice(at + 1));
    }
    const e = this.entries.get(path);
    if (!e) return null;
    const [b, x, y] = e.v;
    if (!present(b)) return present(y) && !present(x) ? y : null;
    const v = same(b, x) ? y : same(b, y) || same(x, y) ? x : b;
    return present(v) ? v : b;
  }

  /** Whether two versions of a file only differ in ways that go away when they are normalized. */
  private alike(path: BStr, a: Version, b: Version): boolean {
    if (a.oid === b.oid) return true;
    if (!this.o.renormalize || kind(a) !== S_IFREG || kind(b) !== S_IFREG) return false;
    const [x, y] = [a, b].map((v) => this.files.canonical(path, blobToMerge(this.repo, v.oid)));
    return bytesEqual(x!, y!);
  }

  // ---- result

  private build(): Oid {
    interface Dir {
      files: TreeEntry[];
      dirs: Map<BStr, Dir>;
    }
    const root: Dir = { files: [], dirs: new Map() };
    const cache = new Map<BStr, Dir>([["", root]]);
    const at = (path: BStr): Dir => {
      let d = cache.get(path);
      if (!d) {
        const up = at(dirOf(path));
        d = { files: [], dirs: new Map() };
        up.dirs.set(path.slice(path.lastIndexOf("/") + 1), d);
        cache.set(path, d);
      }
      return d;
    };
    for (const e of this.entries.values()) if (e.result && present(e.result)) at(dirOf(e.path)).files.push({ name: e.path.slice(e.path.lastIndexOf("/") + 1), mode: e.result.mode, oid: e.result.oid });
    const store = (d: Dir): Oid => {
      const l = [...d.files];
      for (const [name, sub] of d.dirs) l.push({ name, mode: S_IFDIR, oid: store(sub) });
      return this.write("tree", encodeTree(l.sort(compareTreeEntries)));
    };
    return store(root);
  }
}

/** Merge trees without touching the index or files. `base` null merges unrelated histories. */
export function mergeTrees(repo: Repository, base: Oid | null, ours: Oid, theirs: Oid, o: TreeMergeOptions): TreeMergeResult {
  return new Merger(repo, o).trees(base ?? repo.algo.emptyTree, ours, theirs, o.labels, 0);
}

/** Merges that go on from each other, like picking one commit after the other: renames found once are remembered. */
export function mergeSeries(repo: Repository, o: TreeMergeOptions): (base: Oid, ours: Oid, theirs: Oid) => TreeMergeResult {
  const m = new Merger(repo, o);
  return (base, ours, theirs) => m.trees(base, ours, theirs, o.labels, 0);
}

/** Merge commits, combining several merge bases into one first. */
export function mergeCommits(repo: Repository, bases: readonly Oid[], ours: Oid, theirs: Oid, o: TreeMergeOptions): TreeMergeResult {
  return new Merger(repo, o).commits(bases, ours, theirs, o.labels, 0);
}

/** Keeps what neighbouring merges can share. */
class Merger {
  private readonly files: FileMerger;
  private readonly finder: RenameFinder;
  /** The merge before, when it was clean. */
  private last: { ours: Oid; theirs: Oid; tree: Oid; learned: [KnownRenames, KnownRenames] } | null = null;
  constructor(
    private readonly repo: Repository,
    private readonly o: TreeMergeOptions,
  ) {
    this.files = new FileMerger(repo);
    this.finder = new RenameFinder(repo);
  }

  trees(base: Oid, ours: Oid, theirs: Oid, labels: TreeMergeOptions["labels"], depth: number): TreeMergeResult {
    const { subtree } = this.o;
    if (subtree !== undefined && subtree !== null) {
      theirs = shiftTree(this.repo, ours, theirs, subtree);
      base = shiftTree(this.repo, ours, base, subtree);
    }
    const { last } = this;
    // One side of the merge before is now the base, and its outcome the other side.
    const side = last?.theirs === base && last.tree === ours ? 0 : last?.ours === base && last.tree === theirs ? 1 : null;
    const merge = new TreeMerge(this.repo, { ...this.o, labels }, depth, this.files, this.finder, side === null ? null : last!.learned[side]);
    const r = merge.run([base, ours, theirs]);
    const { learned } = merge;
    this.last = r.clean && learned && depth === 0 ? { ours, theirs, tree: r.tree, learned } : null;
    return r;
  }

  commits(bases: readonly Oid[], ours: Oid, theirs: Oid, labels: TreeMergeOptions["labels"], depth: number): TreeMergeResult {
    return this.heads(bases, this.head(ours), this.head(theirs), labels, depth);
  }

  private head(oid: Oid): Head {
    const { repo } = this;
    if (repo.odb.info(oid).type === "commit") return { tree: repo.node(oid).tree, tips: [oid] };
    const tree = repo.peelTo(oid, "tree");
    if (tree === null) throw fatal(`${oid} is not a tree`, "OBJECT_TYPE_MISMATCH");
    return { tree, tips: [] };
  }

  private heads(bases: readonly Oid[], ours: Head, theirs: Head, labels: TreeMergeOptions["labels"], depth: number): TreeMergeResult {
    const { repo } = this;
    // Oldest first; each step merges the next base into what the earlier ones gave.
    const [first, ...rest] = [...bases].reverse();
    if (first === undefined) return this.trees(repo.algo.emptyTree, ours.tree, theirs.tree, { base: baseName(repo, bases), ...labels }, depth);
    const name = baseName(repo, bases);
    let sum = this.head(first);
    for (const next of rest) {
      const inner = mergeBasesMany(repo, next, sum.tips);
      const r = this.heads(inner, sum, this.head(next), { ours: "Temporary merge branch 1", theirs: "Temporary merge branch 2" }, depth + 1);
      sum = { tree: r.tree, tips: [...sum.tips, next] };
    }
    return this.trees(sum.tree, ours.tree, theirs.tree, { base: name, ...labels }, depth);
  }
}

/** What conflicts call the common ancestor. */
export function baseName(repo: Repository, bases: readonly Oid[]): BStr {
  const [first] = bases;
  if (first === undefined) return "empty tree";
  if (bases.length > 1) return "merged common ancestors";
  return revisions(repo).abbrev(repo.odb.info(first).type === "commit" ? first : repo.algo.nullOid);
}

/** A commit, or the outcome of merging several. */
interface Head {
  tree: Oid;
  tips: Oid[];
}
