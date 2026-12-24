import type { Repository } from "../repository.js";
import { runGit } from "../cli/nested.js";

import type { ObjectType, Oid, RawObject } from "../objects/hash.js";
import { isMissing } from "../util/errors.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { mkdirs, readDirOrEmpty } from "../util/fsutil.js";
import { Progress } from "../util/progress.js";
import { Fsck, FsckOptions } from "../objects/fsck.js";
import { fsckSettings } from "../objects/fsck-config.js";
import { promisedObjects } from "../objects/promised.js";
import { scanTree } from "../objects/tree.js";
import { midxSidecar } from "../bitmap/open.js";
import { headerLinks } from "../packs/links.js";
import { readLooseFile } from "./loose.js";
import { parentName } from "./names.js";
import { checkBitmap, checkPack, checkReverse } from "./packs.js";
import { indexHeads, namedHeads, reflogHeads, refHeads } from "./heads.js";
import { BAD_LINK, BAD_OBJECT, BAD_REF, type CheckOptions } from "./options.js";
import { KnownObjects, type Known } from "./table.js";

/** Entries of trees that are remembered at most, so that trees need not be read twice. */
const LINK_ROOM = 20_000_000;

type Visit = (child: Known | null, type: ObjectType) => void;

/** Looks through a whole repository for damage. */
export class Checker {
  status = 0;
  readonly known: KnownObjects;
  private readonly pending: Known[] = [];
  /** Everything there is, when only the connections are of interest. */
  private readonly stored: Known[] = [];
  /** Whether there was anything to start from. */
  private started = false;
  private unreachable: boolean;
  private readonly fsck: Fsck;
  private linkRoom = LINK_ROOM;
  private promised: ReadonlySet<Oid> | null = null;
  private readonly streamFrom: number;

  constructor(
    readonly repo: Repository,
    readonly o: CheckOptions,
  ) {
    const { ctx } = repo;
    this.unreachable = o.unreachable;
    this.known = new KnownObjects(repo.algo.rawsz);
    const options = new FsckOptions();
    options.strict = o.strict;
    fsckSettings(repo, options);
    this.fsck = new Fsck(
      repo.algo,
      options,
      (p) => {
        ctx.err(`${p.severity === "warn" ? "warning" : "error"} in ${p.type} ${p.oid}: ${p.message}\n`);
        return p.severity === "error";
      },
      (m) => ctx.error(m),
    );
    this.streamFrom = repo.config.int("core.bigfilethreshold", 512 << 20);
    // Looking for what is missing must not bring it here.
    repo.odb.options.fetchMissing = undefined;
  }

  async run(heads: readonly BStr[]): Promise<number> {
    const { repo, o } = this;
    if (o.references) await this.child(BAD_REF, ["refs", "verify", ...(o.verbose ? ["--verbose"] : []), ...(o.strict ? ["--strict"] : [])], "Checking ref database");
    if (heads.length > 0) namedHeads(this, heads);
    else refHeads(this);
    if (o.connectivityOnly) this.markAll();
    else await this.checkAll();
    if (heads.length === 0 && o.reflogs) reflogHeads(this);
    if (!this.started) {
      repo.ctx.err("notice: No default references\n");
      // Everything would be.
      this.unreachable = false;
    }
    if (heads.length === 0 || o.cache) indexHeads(this);
    this.connect();
    return this.status;
  }

  // ---- telling

  fail(bit: number, message: BStr): void {
    this.repo.ctx.error(message);
    this.status |= bit;
  }
  note(message: BStr): void {
    if (this.o.verbose) this.repo.ctx.err(message + "\n");
  }
  private show(k: Known): BStr {
    return k.name === null ? k.oid : `${k.oid} (${k.name})`;
  }

  private async child(bit: number, args: BStr[], title: string | null = null): Promise<void> {
    const { ctx } = this.repo;
    const bar = title !== null ? Progress.open(ctx, this.o.progress, title, 1) : null;
    if (title !== null) this.note(title);
    const { status } = await runGit(ctx, args, { stdout: "inherit" });
    if (status !== 0) this.status |= bit;
    bar?.update(1);
    bar?.stop();
  }

  // ---- objects and their links

  /** The object as `type`; null, after saying so, when it is something else. */
  as(oid: Oid, type: ObjectType): Known | null {
    return this.used(this.known.get(oid), type);
  }
  private used(k: Known, type: ObjectType): Known | null {
    k.type ??= type;
    if (k.type === type) return k;
    this.repo.ctx.error(`object ${k.oid} is a ${k.type}, not a ${type}`);
    return null;
  }

  /** Take in what was read. Null, after saying why, when it cannot be parsed. */
  private accept(oid: Oid, { type, data }: RawObject): Known | null {
    const k = this.as(oid, type);
    if (!k || k.links || type === "blob" || type === "tree") return k;
    const { ctx, algo, grafts } = this.repo;
    const links = headerLinks(ctx, algo, type, oid, data, grafts.get(oid), (t, target) => this.as(target, t));
    if (!links) return null;
    k.links = links;
    return k;
  }

  /** Read an object that something points at. Null when it is not there or no good. */
  parse(oid: Oid): Known | null {
    const { odb, ctx } = this.repo;
    const k = this.known.peek(oid);
    if (k?.links) return k;
    // Looking at it first tells about a damaged header, and reading it tells once more.
    if (!k?.type) odb.tryInfo(oid, false);
    const raw = odb.tryRead(oid, false);
    if (!raw) return null;
    if (odb.hash(raw.type, raw.data) !== oid) {
      ctx.error(`hash mismatch ${oid}`);
      return null;
    }
    return this.accept(oid, raw);
  }

  /** Call `visit` for everything that an object links to, giving names. False when it is a tree with broken links. */
  private walk(k: Known, visit: Visit, data?: Uint8Array): boolean {
    const name = data ? null : k.name;
    if (!this.typed(k) || k.type === "blob") return true;
    if (k.type === "tree") {
      if (k.links) {
        for (const c of k.links) visit(c, c.type!);
        return true;
      }
      const body = data ?? this.bodyOf(k);
      return !body || this.walkTree(k, name, body, visit);
    }
    if (!k.links && !data && k.type === "commit") this.recorded(k);
    if (!k.links) {
      const body = data ?? this.bodyOf(k);
      if (!body) return true;
      if (!this.accept(k.oid, { type: k.type!, data: body })) return true;
    }
    k.links!.forEach((c, i) => {
      if (name !== null) c.name ??= k.type === "tag" ? name : i === 0 ? `${name}:` : parentName(name, i);
      visit(c, c.type!);
    });
    return true;
  }

  /** The links of a commit that the commit-graph has. */
  private recorded(k: Known): void {
    const c = this.repo.commitGraph?.get(k.oid);
    if (!c) return;
    const parents = c.parents.map((p) => this.as(p, "commit"));
    const links = [this.as(c.tree, "tree"), ...parents];
    if (links.every((l) => l !== null)) k.links = links;
  }

  /** Find out the type of an object of which only the place is known. */
  private typed(k: Known): boolean {
    if (k.type === null) this.parse(k.oid);
    if (k.type === null) this.repo.ctx.error(`Unknown object type for ${k.oid}`);
    return k.type !== null;
  }

  private bodyOf(k: Known): Uint8Array | null {
    const raw = this.repo.odb.tryRead(k.oid, false);
    if (!raw) return null;
    if (raw.type === k.type) return raw.data;
    this.repo.ctx.error(`Object ${k.oid} not a ${k.type}`);
    return null;
  }

  private walkTree(k: Known, name: BStr | null, data: Uint8Array, visit: Visit): boolean {
    const { algo, ctx } = this.repo;
    const links: Known[] = [];
    let ok = true;
    const problem = scanTree(data, algo, (kind, id, from, to) => {
      if (kind === "commit") return;
      const c = this.used(this.known.at(data, id), kind);
      if (!c) ok = false;
      else {
        links.push(c);
        if (name !== null) c.name ??= name + bin(data, from, to) + (kind === "tree" ? "/" : "");
      }
      visit(c, kind);
    });
    if (problem) {
      ctx.error(problem.message);
      return ok && !problem.atOnce;
    }
    if (ok && name === null && !this.o.names && links.length <= this.linkRoom) {
      this.linkRoom -= links.length;
      k.links = links;
    }
    return ok;
  }

  // ---- looking through the storage

  /** Note everything that is there without looking into it. */
  private markAll(): void {
    const { odb } = this.repo;
    const here = (oid: Oid): void => {
      const k = this.known.get(oid);
      k.present = true;
      this.stored.push(k);
    };
    for (const { oid } of odb.looseObjects(true)) here(oid);
    for (const pack of odb.packs()) {
      const { positions } = pack.order();
      for (const row of positions) here(pack.index.oidAt(row));
    }
  }

  private async checkAll(): Promise<void> {
    const { repo, o } = this;
    const { ctx, odb } = repo;
    const dirs = o.full ? odb.directories() : [odb.dir];
    for (const dir of dirs) this.checkLooseDir(dir);
    if (o.full) {
      const packs = odb.listedPacks();
      const total = o.progress ? odb.packs().reduce((n, p) => n + p.count, 0) : 0;
      const bar = total > 0 ? Progress.open(ctx, o.progress, "Checking objects", total) : null;
      let done = 0;
      for (const p of packs) {
        const visitor = {
          object: (oid: Oid, type: ObjectType, data: Uint8Array): void => this.checkObject(oid, { type, data }),
          step: (n: number): void => {
            done += n;
            if (n === 0 || done % 1024 === 0) bar?.update(done);
          },
        };
        if (!checkPack(repo, p, visitor)) this.status |= BAD_OBJECT;
      }
      bar?.stop();
    }
    const near = <T extends { local: boolean }>(list: T[]): T[] => (o.full ? list : list.filter((p) => p.local));
    const packs = near(odb.listedPacks());
    const midxes = near(odb.midxes().map((m) => ({ m, local: m.path.startsWith(odb.dir + "/") })));
    const bitmaps = [...midxes.flatMap(({ m }) => m.layers().map((l) => midxSidecar(l, "bitmap"))), ...packs.map((p) => p.sidecar("bitmap"))];
    for (const p of packs) if (!checkReverse(repo, p)) this.status |= BAD_OBJECT;
    const blob = (oid: Oid): RawObject | null => odb.tryRead(oid, false, true);
    if (this.fsck.finish(blob, (oid) => this.isPromised(oid))) this.status |= BAD_OBJECT;
    for (const path of bitmaps) if (!checkBitmap(repo, path)) this.status |= BAD_OBJECT;
    const quiet = o.progress ? "--progress" : "--no-progress";
    if (repo.config.bool("core.multipackindex", true)) {
      for (const dir of odb.directories()) await this.child(BAD_OBJECT, ["multi-pack-index", "verify", "--object-dir", repo.showFile(dir), quiet]);
    }
    if (repo.config.bool("core.commitgraph", true)) {
      for (const dir of odb.directories()) await this.child(BAD_OBJECT, ["commit-graph", "verify", "--object-dir", dir, quiet]);
    }
  }

  private checkLooseDir(dir: BStr): void {
    const { repo, o } = this;
    const { ctx, algo } = repo;
    this.note("Checking object directory");
    const bar = Progress.open(ctx, o.progress, "Checking object directories", 256);
    for (let i = 0; i < 256; i++) {
      const two = (i < 16 ? "0" : "") + i.toString(16);
      for (const e of readDirOrEmpty(ctx.fs, `${dir}/${two}`)) {
        const path = `${dir}/${two}/${e.name}`;
        const shown = repo.showFile(path);
        const oid = (two + e.name).toLowerCase();
        if (oid.length !== algo.hexsz || !/^[0-9a-f]+$/.test(oid)) {
          if (!e.name.startsWith("tmp_obj_")) ctx.err(`bad sha1 file: ${shown}\n`);
          continue;
        }
        const raw = readLooseFile(repo, path, shown, oid, this.streamFrom);
        if (raw) this.checkObject(oid, raw);
        else this.status |= BAD_OBJECT;
      }
      bar?.update(i + 1);
    }
    bar?.stop();
  }

  /** Look into an object that was found. */
  private checkObject(oid: Oid, raw: RawObject): void {
    const { ctx } = this.repo;
    const k = this.accept(oid, raw);
    if (!k) return this.fail(BAD_OBJECT, `${oid}: object corrupt or missing`);
    k.present = true;
    const { type, data } = raw;
    this.note(`Checking ${type} ${oid}`);
    const use: Visit = (c) => {
      if (c) c.used = true;
    };
    if (!this.walk(k, use, data)) {
      ctx.err(`error in tree ${oid}: broken links\n`);
      this.status |= BAD_OBJECT;
    }
    if (this.fsck.object(type, data, oid)) {
      this.status |= BAD_OBJECT;
      return;
    }
    if (type === "commit" && this.o.root && k.links!.length === 1) ctx.out(`root ${oid}\n`);
    if (type === "tag" && this.o.tags) {
      const target = k.links![0]!;
      const tag = /^tag ([^\n]*)$/m.exec(bin(data, 0, headEnd(data)))?.[1] ?? "";
      ctx.out(`tagged ${target.type} ${target.oid} (${tag}) in ${oid}\n`);
    }
  }

  // ---- connectivity

  /** Follow this object and all it leads to later on. */
  start(k: Known, name: BStr | null): void {
    if (this.o.names && k.name === null) k.name = name;
    if (k.reached) return;
    k.reached = true;
    this.pending.push(k);
  }
  /** There is something to start from. */
  foundHead(): void {
    this.started = true;
  }

  isPromised(oid: Oid): boolean {
    if (!this.repo.partial) return false;
    this.promised ??= promisedObjects(this.repo);
    return this.promised.has(oid);
  }

  private connect(): void {
    const { repo, o } = this;
    const { ctx } = repo;
    const bar = o.progress ? Progress.delayed(ctx, "Checking connectivity", 0) : null;
    let done = 0;
    for (let k = this.pending.pop(); k; k = this.pending.pop()) {
      // What was promised may well lead to things that are not here.
      if (k.present && !this.isPromised(k.oid)) this.follow(k);
      bar?.update(++done);
    }
    bar?.stop();
    // The links of unreachable objects tell which of them are at the top.
    if (o.dangling || o.lostFound) for (const k of this.stored) if (!k.reached) this.markUsed(k);
    const slots = this.known.slots();
    this.note(`Checking connectivity (${slots.length} objects)`);
    for (const k of slots) if (k) this.conclude(k);
  }

  private follow(k: Known): void {
    const { ctx, odb } = this.repo;
    this.walk(k, (c, type) => {
      if (!c) {
        ctx.out(`broken link from ${k.type!.padStart(7)} ${this.show(k)}\n`);
        ctx.out(`broken link from ${type.padStart(7)} unknown\n`);
        this.status |= BAD_LINK;
        return;
      }
      if (c.reached) return;
      c.reached = true;
      if (c.present) this.pending.push(c);
      if (c.present || odb.has(c.oid, true) || this.isPromised(c.oid)) return;
      ctx.out(`broken link from ${k.type!.padStart(7)} ${this.show(k)}\n`);
      ctx.out(`              to ${type.padStart(7)} ${this.show(c)}\n`);
      this.status |= BAD_LINK;
    });
  }

  private markUsed(k: Known): void {
    this.identify(k);
    this.walk(k, (c) => {
      if (c) c.used = true;
    });
  }

  private identify(k: Known): void {
    k.type ??= this.repo.odb.tryInfo(k.oid, false)?.type ?? null;
  }

  private conclude(k: Known): void {
    const { repo, o } = this;
    const { ctx } = repo;
    this.note(`Checking ${this.show(k)}`);
    if (k.reached) {
      if (k.present || repo.odb.findPacked(k.oid) || this.isPromised(k.oid)) return;
      ctx.out(`missing ${k.type ?? "unknown"} ${this.show(k)}\n`);
      this.status |= BAD_LINK;
      return;
    }
    if (!k.present) return;
    this.identify(k);
    const type = k.type ?? "unknown";
    if (this.unreachable) {
      ctx.out(`unreachable ${type} ${this.show(k)}\n`);
      return;
    }
    if (k.used) return;
    if (o.dangling) ctx.out(`dangling ${type} ${this.show(k)}\n`);
    if (o.lostFound) this.saveLost(k);
  }

  private saveLost(k: Known): void {
    const { ctx, odb, gitDir } = this.repo;
    const dir = `${gitDir}/lost-found/${k.type === "commit" ? "commit" : "other"}`;
    const path = `${dir}/${k.oid}`;
    try {
      mkdirs(ctx.fs, dir);
    } catch (e) {
      if (!isMissing(e)) this.fail(0, "could not create lost-found");
      return;
    }
    const raw = k.type === "blob" ? odb.tryRead(k.oid, false) : null;
    ctx.fs.writeFile(path, raw ? raw.data : unbin(k.oid + "\n"));
  }
}

/** Where the header of a tag or commit stops. */
function headEnd(b: Uint8Array): number {
  for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) if (b[i + 1] === 10) return i;
  return b.length;
}
