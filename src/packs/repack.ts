import { runGit } from "../cli/nested.js";
import { layerFile, MIDX_CHAIN, openMidx, type MultiPackIndex } from "../objects/midx.js";
import type { Pack } from "../objects/pack.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { filterText, type FilterSpec } from "../revision/filter.js";
import { preferredTips } from "../bitmap/build.js";
import { trimBytes, type BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { exists, mkdirs, readDirOrEmpty, removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { TempFile } from "../util/tempfile.js";
import { joinCount, planLayers, type Layer, type LayerPlan } from "./geometry.js";
import { commitChain, dropMidx } from "./midx-chain.js";
import { unlinkPack } from "./midx-maintain.js";
import { prunePackedObjects, pruneShallow } from "./prune.js";
import { updateServerInfo } from "./server-info.js";

/** Writing new packs in place of old ones. */

/** Settings for the search for deltas, handed on as they were given. */
export interface Tuning {
  window: BStr | null;
  windowMemory: BStr | null;
  depth: BStr | null;
  threads: BStr | null;
  /** 0 for no limit. */
  maxSize: number;
}

export interface CruftRules {
  tuning: Tuning;
  /** Forget what is older than this. */
  expiration: BStr | null;
  /** Leave packs of this size and more alone; 0 for none. */
  combineBelow: number;
  /** Where to put what is forgotten. */
  expireTo: BStr | null;
}

export interface RepackOptions {
  /** One pack for all that is reachable, instead of one for what is loose. */
  everything: boolean;
  /** What becomes of the other objects in packs that go away. */
  unreachable: "drop" | "loosen" | "keep" | "cruft";
  /** With "loosen": drop those that are older than this instead. */
  looseSince: BStr | null;
  /** Remove packs and loose objects that are not needed afterwards. */
  remove: boolean;
  quiet: boolean;
  /** Leave out what alternates have. */
  local: boolean;
  tuning: Tuning;
  cruft: CruftRules;
  reuseDeltas: boolean;
  reuseObjects: boolean;
  offsetDeltas: boolean;
  islands: boolean;
  pathWalk: boolean;
  nameHash: number;
  /** Names of packs to leave alone. */
  keep: BStr[];
  /** Copy objects from kept packs too; null when it was not said. */
  packKept: boolean | null;
  /** Null when it was not said. */
  bitmap: boolean | null;
  filter: FilterSpec | null;
  filterTo: BStr | null;
  /** Forget what the filter leaves out; these are those objects. */
  dropped: ReadonlySet<Oid> | null;
  /** Join packs so that each is at least this many times as large as the next; 0 for not at all. */
  geometric: number;
  midx: "flat" | "layers" | null;
  midxFactor: number;
  /** Packs of the topmost layer are only looked at when it has as many as this. */
  layerThreshold: number;
  midxHasCruft: boolean;
  serverInfo: boolean;
}

interface Old {
  pack: Pack;
  /** Name without extension. */
  name: BStr;
  kept: boolean;
  cruft: boolean;
  promisor: boolean;
}

interface New {
  /** Name without extension once it is in place. */
  name: BStr;
  hash: Oid;
  /** Bitmaps over many packs start with its objects, if need be. */
  main: boolean;
}

const EXTENSIONS = ["pack", "rev", "mtimes", "promisor", "bitmap", "idx"];

export class Repacker {
  private readonly packDir: BStr;
  private readonly temp: BStr;
  private old: Old[] = [];
  private readonly fresh: New[] = [];
  /** Old packs whose objects are all in new ones. */
  private readonly redundant = new Set<Old>();
  /** Packs of a geometric repack that stay, in ascending order of size. */
  private stay: Old[] = [];
  private bitmap: "yes" | "quiet" | "maybe" | "no";
  private readonly packKept: boolean;

  constructor(
    private readonly repo: Repository,
    private readonly o: RepackOptions,
  ) {
    this.packDir = `${repo.objectDir}/pack`;
    this.temp = `.tmp-${repo.ctx.platform.pid()}-pack`;
    const automatic = repo.bare && o.everything && !o.midx;
    this.bitmap = o.bitmap === null ? (automatic ? "quiet" : o.midx ? "maybe" : "no") : o.bitmap ? "yes" : "no";
    this.packKept = o.packKept ?? (this.bitmap === "yes" && !o.midx);
  }

  async run(): Promise<void> {
    const { repo, o } = this;
    const { ctx, odb } = repo;
    if (this.bitmap !== "no" && o.local && odb.directories().length > 1) {
      ctx.warning("disabling bitmap writing, as some objects are not being packed");
      this.bitmap = "no";
    }
    mkdirs(ctx.fs, this.packDir, (d) => repo.adjustShared(d, true));
    this.sweepTemp();
    const lock = o.midx === "layers" ? this.lockChain() : null;
    const forget = ctx.onExit(() => this.sweepTemp());
    try {
      this.old = odb.packs().filter((p) => p.local).map((p) => this.describe(p));
      await this.pack();
      this.install();
      if (o.midx) await this.index(lock);
      if (o.remove) this.remove();
      if (o.serverInfo) updateServerInfo(repo);
    } finally {
      lock?.rollback();
      this.sweepTemp();
      forget();
    }
  }

  private describe(pack: Pack): Old {
    const { name } = pack;
    return { pack, name, kept: pack.has("keep") || this.o.keep.includes(name + ".pack"), cruft: pack.has("mtimes"), promisor: pack.has("promisor") };
  }

  private lockChain(): LockFile {
    const { repo, packDir } = this;
    const path = `${packDir}/${MIDX_CHAIN}`;
    mkdirs(repo.ctx.fs, path.slice(0, path.lastIndexOf("/")), (d) => repo.adjustShared(d, true));
    return LockFile.take(repo.ctx, path, { shown: repo.odb.shown(path) });
  }

  // ---- running pack-objects

  /** Start `git <args>` where a hook would run, and give back what it prints. Its failure ends all. */
  private async child(args: BStr[], stdin: readonly BStr[]): Promise<BStr[]> {
    const { repo } = this;
    const r = await runGit(repo.ctx, args, { cwd: repo.top, stdin: stdin.map((l) => l + "\n").join("") });
    if (r.status !== 0) throw new ExitError(r.status);
    return r.stdout.split("\n").map(trimBytes).filter((l) => l !== "");
  }

  private common(base: BStr, t: Tuning): BStr[] {
    const { o } = this;
    const args: BStr[] = ["pack-objects"];
    const say = (name: string, v: BStr | null): void => void (v !== null && args.push(`--${name}=${v}`));
    say("window", t.window);
    say("window-memory", t.windowMemory);
    say("depth", t.depth);
    say("threads", t.threads);
    if (t.maxSize) say("max-pack-size", String(t.maxSize));
    const cruft = t === o.cruft.tuning;
    if (!cruft) {
      if (!o.reuseDeltas) args.push("--no-reuse-delta");
      if (!o.reuseObjects) args.push("--no-reuse-object");
      if (o.nameHash) say("name-hash-version", String(o.nameHash));
      if (o.pathWalk) args.push("--path-walk");
    }
    if (o.local) args.push("--local");
    if (o.quiet) args.push("--quiet");
    if (o.offsetDeltas) args.push("--delta-base-offset");
    if (cruft || !this.packKept) args.push("--honor-pack-keep");
    args.push(base);
    return args;
  }

  /** Have packs written; those in our own directory become new packs. */
  private async write(args: BStr[], stdin: readonly BStr[], o: { main?: boolean; promisor?: boolean; elsewhere?: boolean } = {}): Promise<void> {
    for (const hash of await this.child(args, stdin)) {
      if (o.elsewhere) continue;
      if (o.promisor) this.markPromisor(`${this.tempBase}-${hash}`);
      this.fresh.push({ name: `pack-${hash}`, hash, main: o.main ?? false });
    }
  }
  private get tempBase(): BStr {
    return `${this.packDir}/${this.temp}`;
  }
  private markPromisor(stem: BStr): void {
    const { ctx } = this.repo;
    ctx.fs.writeFile(`${stem}.promisor`, new Uint8Array(0), { mode: 0o444 });
    this.repo.adjustShared(`${stem}.promisor`, false);
  }

  private async pack(): Promise<void> {
    const { repo, o } = this;
    const args = [...this.common(this.tempBase, o.tuning), "--keep-true-parents", ...o.keep.map((k) => `--keep-pack=${k}`), "--non-empty"];
    const stdin: BStr[] = [];
    if (o.geometric) {
      await this.joinPromisors();
      if (repo.partial) args.push("--exclude-promisor-objects");
      args.push(o.midxHasCruft ? "--stdin-packs" : "--stdin-packs=follow", "--unpacked");
      stdin.push(...this.geometry());
    } else {
      args.push("--all", "--reflog", "--indexed-objects");
      if (o.everything) await this.repackPromisors();
      if (repo.partial) args.push("--exclude-promisor-objects");
      if (!o.midx && this.bitmap === "yes") args.push("--write-bitmap-index");
      if (!o.midx && this.bitmap === "quiet") args.push("--write-bitmap-index-quiet");
      if (o.islands) args.push("--delta-islands");
      if (!o.everything) args.push("--unpacked", "--incremental");
      else if (o.unreachable !== "cruft") {
        for (const n of this.fresh) args.push(`--keep-pack=${this.temp}-${n.hash}.pack`);
        if (o.remove) args.push(...this.unreachableArgs());
      }
    }
    if (o.filter) args.push(`--filter=${filterText(o.filter)}`);
    await this.write(args, stdin, { main: true });
    if (this.fresh.length === 0 && !o.quiet) repo.ctx.out("Nothing new to pack.\n");
    if (o.unreachable === "cruft") await this.packCruft();
    if (o.filter && !o.dropped) await this.packFiltered();
  }

  private unreachableArgs(): BStr[] {
    const { o } = this;
    if (o.unreachable === "drop") return [];
    if (!this.old.some((p) => !p.kept && !p.cruft)) return o.unreachable === "keep" ? ["--pack-loose-unreachable"] : [];
    if (o.unreachable === "keep") return ["--keep-unreachable", "--pack-loose-unreachable"];
    return [o.looseSince === null ? "--unpack-unreachable" : `--unpack-unreachable=${o.looseSince}`];
  }

  /** What came from a remote that promised the rest stays apart, in a pack of its own. */
  private async repackPromisors(): Promise<void> {
    const { repo, o } = this;
    const packs = repo.odb.packs().filter((p) => p.has("promisor"));
    const ids = new Set<Oid>();
    for (const p of packs) for (let i = 0; i < p.count; i++) ids.add(p.index.oidAt(i));
    for (const oid of o.dropped ?? []) ids.delete(oid);
    if (ids.size) await this.write(this.common(this.tempBase, o.tuning), [...ids], { promisor: true });
  }

  // ---- geometric progression

  /** Packs that take part in it. */
  private candidates(promisor: boolean): Old[] {
    const { o, repo } = this;
    const all = o.local ? this.old : repo.odb.packs().map((p) => this.old.find((x) => x.pack === p) ?? this.describe(p));
    const layered = o.midx === "layers" ? this.layers() : [];
    const top = layered.at(-1);
    const fixed = new Set(layered.flatMap((l) => (l === top && l.packs.length >= o.layerThreshold ? [] : l.packs)));
    const out = all.filter((p) => p.promisor === promisor && !p.cruft && (this.packKept || !p.kept) && !(p.pack.local && fixed.has(p.name + ".idx")));
    return out.sort((a, b) => a.pack.count - b.pack.count || (a.name < b.name ? -1 : 1));
  }

  /** Packs that were part of a progression. */
  private readonly weighed: Old[] = [];

  private split(all: Old[]): { join: Old[]; stay: Old[] } {
    this.weighed.push(...all);
    const n = joinCount(all.map(({ pack }) => ({ count: pack.count, path: this.repo.show(pack.packPath) })), this.o.geometric);
    const join = all.slice(0, n);
    for (const p of join) if (p.pack.local && !p.kept) this.redundant.add(p);
    return { join, stay: all.slice(n) };
  }

  private async joinPromisors(): Promise<void> {
    const { join, stay } = this.split(this.candidates(true));
    if (join.length === 0) return;
    const lines = [...join.map((p) => `${p.name}.pack`), ...stay.map((p) => `^${p.name}.pack`)];
    await this.write([...this.common(this.tempBase, this.o.tuning), "--stdin-packs"], lines, { promisor: true });
  }

  private geometry(): BStr[] {
    const { o, repo } = this;
    const { join, stay } = this.split(this.candidates(false));
    this.stay = stay;
    const lines = join.map((p) => `${p.name}.pack`);
    if (o.midxHasCruft) return [...lines, ...stay.map((p) => `^${p.name}.pack`)];
    // Objects that only a pack outside of the index refers to are to be found in it all the same.
    const midx = repo.odb.midx;
    const indexed = new Set(midx?.layers().flatMap((l) => l.packs));
    lines.push(...stay.map((p) => `${indexed.has(p.name + ".idx") ? "^" : "!"}${p.name}.pack`));
    if (!this.packKept) lines.push(...this.old.filter((p) => p.kept && !p.cruft).map((p) => `${indexed.has(p.name + ".idx") ? "^" : "!"}${p.name}.pack`));
    return lines;
  }

  // ---- further packs

  private async packCruft(): Promise<void> {
    const { o } = this;
    const { cruft } = o;
    const args = (base: BStr): BStr[] => [...this.common(base, cruft.tuning), "--cruft"];
    const large = (p: Old): boolean => p.cruft && cruft.expiration === null && cruft.combineBelow > 0 && p.pack.size >= cruft.combineBelow;
    const seen = (): BStr[] => [
      ...this.fresh.map((n) => `${this.temp}-${n.hash}.pack`),
      ...this.old.filter((p) => !p.kept && !p.cruft).map((p) => `-${p.name}.pack`),
      ...this.old.filter((p) => !p.kept && p.cruft).map((p) => `${this.retained.has(p) ? "" : "-"}${p.name}.pack`),
      ...this.old.filter((p) => p.kept).map((p) => `${p.name}.pack`),
    ];
    for (const p of this.old) if (!p.kept && large(p)) this.retained.add(p);
    const expire = cruft.expiration === null ? [] : [`--cruft-expiration=${cruft.expiration}`];
    await this.write([...args(this.tempBase), ...expire, "--non-empty"], seen());
    // Once more without a limit, for what has just been left out.
    if (o.remove && cruft.expireTo !== null) await this.write([...args(cruft.expireTo), "--non-empty"], seen(), { elsewhere: true });
  }
  /** Packs of unreachable objects that are large enough to be left as they are. */
  private readonly retained = new Set<Old>();

  private async packFiltered(): Promise<void> {
    const { o } = this;
    const kept = this.old.filter((p) => p.kept);
    const args = [...this.common(o.filterTo ?? this.tempBase, o.tuning), "--stdin-packs", ...kept.map((p) => `--keep-pack=${p.name}`)];
    const lines = [
      ...this.fresh.map((n) => `^${this.temp}-${n.hash}.pack`),
      ...this.old.filter((p) => !p.kept).map((p) => `${p.name}.pack`),
      ...kept.map((p) => `${this.packKept ? "" : "^"}${p.name}.pack`),
    ];
    await this.write(args, lines, { elsewhere: o.filterTo !== null });
  }

  // ---- putting it in place

  private install(): void {
    const { fs } = this.repo.ctx;
    for (const n of this.fresh) {
      for (const ext of EXTENSIONS) {
        const from = `${this.tempBase}-${n.hash}.${ext}`;
        const to = `${this.packDir}/${n.name}.${ext}`;
        if (exists(fs, from)) fs.rename(from, to);
        // Whatever is there belongs to an older pack of the same name.
        else if (ext !== "promisor") removeFile(fs, to);
      }
    }
    if (this.o.everything) for (const p of this.old) if (!p.kept && !this.retained.has(p)) this.redundant.add(p);
    const names = new Set(this.fresh.map((n) => n.name));
    for (const p of this.redundant) if (names.has(p.name)) this.redundant.delete(p);
    this.repo.odb.refresh();
  }

  private sweepTemp(): void {
    const { fs } = this.repo.ctx;
    for (const { name } of readDirOrEmpty(fs, this.packDir)) if (name.startsWith(this.temp + "-")) removeFile(fs, `${this.packDir}/${name}`);
  }

  private remove(): void {
    const { repo, o } = this;
    const { fs } = repo.ctx;
    const midx = repo.odb.midx;
    const gone = new Set([...this.redundant].map((p) => p.name + ".idx"));
    if (!o.midx && midx?.layers().some((l) => l.packs.some((p) => gone.has(p)))) {
      repo.odb.close();
      dropMidx(fs, this.packDir);
    }
    for (const p of this.redundant) {
      p.pack.close();
      unlinkPack(repo, `${this.packDir}/${p.name}`);
    }
    repo.odb.refresh();
    prunePackedObjects(repo, { quiet: o.quiet || !repo.ctx.stderr.isTTY });
    const mayLack = o.unreachable !== "keep" && (o.unreachable !== "loosen" || o.looseSince !== null);
    if (mayLack && repo.shallow.size) pruneShallow(repo, (oid) => repo.odb.has(oid));
  }

  // ---- the index over many packs

  private layers(): Layer[] {
    const midx = this.repo.odb.midx;
    return midx?.layers().map(({ checksum, packs, count }) => ({ checksum, packs, count })) ?? [];
  }

  /** Names of .idx files that are to be covered afterwards. */
  private covered(): BStr[] {
    const { o, repo } = this;
    const indexed = repo.odb.midx !== null;
    const withoutCruft = !o.midxHasCruft && (o.midx === "layers" || !indexed) && (o.geometric > 0 || (o.everything && !this.old.some((p) => p.kept)));
    const names = new Set(this.fresh.map((n) => n.name));
    for (const p of this.old) {
      if (this.redundant.has(p) && (o.remove || o.geometric)) continue;
      if (withoutCruft && p.cruft && !p.kept) continue;
      if (o.geometric && p.promisor && !p.kept) continue;
      names.add(p.name);
    }
    return [...names].sort().map((n) => n + ".idx");
  }

  private preferred(): BStr | null {
    const { o } = this;
    if (o.geometric) {
      const big = this.stay.filter((p) => p.pack.local).at(-1);
      return big?.name ?? this.fresh.find((n) => n.main)?.name ?? null;
    }
    return this.fresh.map((n) => n.name).sort()[0] ?? null;
  }

  private async index(lock: LockFile | null): Promise<void> {
    if (lock) return this.indexLayers(lock);
    const { repo } = this;
    const { ctx } = repo;
    const names = this.covered();
    if (names.length === 0) return;
    const args = this.midxArgs("write");
    const preferred = this.preferred();
    if (preferred !== null) args.push(`--preferred-pack=${preferred}.pack`);
    const snapshot = this.bitmap === "no" ? null : TempFile.create(ctx, "bitmap-ref-tips_", this.tips(), repo.objectDir);
    try {
      if (snapshot) args.push(`--refs-snapshot=${snapshot.path}`);
      await this.child([...args, "--stdin-packs"], names);
    } finally {
      snapshot?.remove();
    }
    if (this.bitmap === "yes") for (const n of names) removeFile(ctx.fs, `${this.packDir}/${n.slice(0, -4)}.bitmap`);
    repo.odb.reset();
  }

  private midxArgs(what: string): BStr[] {
    const { repo, o } = this;
    return ["multi-pack-index", what, !o.quiet && repo.ctx.stderr.isTTY ? "--progress" : "--no-progress", ...(this.bitmap === "yes" ? ["--bitmap"] : [])];
  }

  /** The commits that refs point at now, one per line; those whose bitmaps matter most start with "+". */
  private tips(): BStr {
    const { repo } = this;
    const wanted = preferredTips(repo);
    const seen = new Set<Oid>();
    let out = "";
    for (const r of repo.refs.list()) {
      const commit = r.oid && repo.peelTo(r.oid, "commit");
      if (!commit || seen.has(commit)) continue;
      seen.add(commit);
      out += `${wanted.has(commit) ? "+" : ""}${commit}\n`;
    }
    return out;
  }

  /** Write a layer for what is new and join layers that have become too small. */
  private async indexLayers(lock: LockFile): Promise<void> {
    const { repo, o, packDir } = this;
    const present = openMidx(repo.odb, packDir);
    try {
      const chain = this.layers();
      const inChain = new Set(chain.flatMap((l) => l.packs));
      const packs = this.covered().filter((n) => !inChain.has(n));
      const plan: LayerPlan = o.geometric ? this.planGeometric(chain, packs) : { packs, below: chain.map((l) => [l]), deepest: null };
      const result: Oid[] = [];
      const top = plan.packs.length ? await this.addLayer(plan, present) : null;
      for (const run of [...plan.below].reverse()) {
        const [first, last] = [run[0]!, run.at(-1)!];
        if (run.length === 1) result.unshift(first.checksum);
        else result.unshift(...(await this.child([...this.midxArgs("compact"), "--incremental", "--no-write-chain-file", first.checksum, last.checksum], [])));
      }
      if (top !== null) result.push(top);
      // Packs of layers that stay have to stay as well.
      const needed = new Set([...plan.packs, ...plan.below.flat().flatMap((l) => l.packs)]);
      for (const p of this.redundant) if (needed.has(p.name + ".idx")) this.redundant.delete(p);
      if (result.length) commitChain(repo, packDir, lock, result, present);
    } finally {
      present?.close();
      repo.odb.reset();
    }
  }

  private planGeometric(chain: Layer[], packs: BStr[]): LayerPlan {
    const { o } = this;
    const inChain = new Set(chain.flatMap((l) => l.packs));
    const outside = this.weighed.filter((p) => p.pack.local && !inChain.has(p.name + ".idx"));
    const size = outside.reduce((n, p) => n + p.pack.count, 0);
    return planLayers(chain, { packs, size, gone: new Set([...this.redundant].map((p) => p.name + ".idx")), factor: o.midxFactor });
  }

  private async addLayer(plan: LayerPlan, present: MultiPackIndex | null): Promise<Oid> {
    const { o } = this;
    const base = plan.below.at(-1)?.at(-1)?.checksum ?? "none";
    const args = [...this.midxArgs("write"), "--incremental", "--no-write-chain-file", `--base=${base}`];
    const deepest = present?.layers().find((l) => l.checksum === plan.deepest?.checksum);
    const first = deepest?.firstPack() ?? (o.geometric && this.stay.some((p) => p.pack.local) ? this.preferred() + ".pack" : null);
    if (first) args.push(`--preferred-pack=${first.replace(/\.idx$/, ".pack")}`);
    const [checksum] = await this.child([...args, "--stdin-packs"], [...plan.packs].sort());
    if (checksum === undefined || !exists(this.repo.ctx.fs, `${this.packDir}/${layerFile(checksum)}`)) throw new ExitError(1);
    return checksum;
  }
}
