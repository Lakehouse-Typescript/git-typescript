import type { ObjectType, Oid } from "../objects/hash.js";
import { parseTag } from "../objects/commit.js";
import { inflateProblem, parseLooseHeader } from "../objects/odb.js";
import { PackIndex } from "../objects/pack.js";
import { eachTreeEntry } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { CommitQueue } from "../revision/graph.js";
import { drain } from "../transport/pktline.js";
import { asChild, takePack } from "../transport/take-pack.js";
import { bin, EMPTY, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { HttpFailure, NO_CACHE, type Ask, type HttpClient } from "./client.js";
import { Download } from "./pack-download.js";

export interface WalkOptions {
  verbose?: boolean;
  /** Look at everything, even what our refs lead to. */
  recover?: boolean;
}

/** A directory with objects on a server. */
interface Store {
  /** Without a slash for the one we were told of, with one for alternates. */
  url: BStr;
  /** Its packs, once we have looked. */
  packs: { name: Oid; index: PackIndex }[] | null;
}

/** "missing" is what the server says, everything else a complaint, for the case that the object matters. */
type Outcome = "got" | "missing" | { wrong: string };

/** Fetches objects from a server that only hands out files, by following links from object to object. */
export class ObjectWalker {
  private readonly stores: Store[];
  private corrupt = false;
  private readonly waiting: { oid: Oid; settle: (r: Outcome) => void; fail: (e: unknown) => void }[] = [];
  private readonly asked = new Map<Oid, Promise<Outcome>>();
  private busy = 0;
  private others: Promise<void> | null = null;
  private readonly open: { index: PackIndex; temp: BStr | null }[] = [];

  constructor(
    private readonly repo: Repository,
    private readonly client: HttpClient,
    private readonly base: BStr,
    private readonly o: WalkOptions = {},
  ) {
    this.stores = [{ url: base.replace(/\/$/, ""), packs: null }];
  }

  private url(s: Store, path: BStr): BStr {
    return `${s.url}${s.url.endsWith("/") ? "" : "/"}objects/${path}`;
  }
  /** Whatever may change must not come from a cache. */
  private get(url: BStr, fresh = false): Promise<Uint8Array> {
    const ask: Ask = { url, ...(url.startsWith(this.base) ? { base: this.base.length } : {}), ...(fresh ? { headers: NO_CACHE } : {}) };
    return this.client.ask(ask).then((a) => drain(a.body));
  }
  private say(text: BStr): void {
    if (this.o.verbose) this.repo.ctx.err(text);
  }

  /** What a ref on the server says, null when it does not say anything sensible. */
  async readRef(name: BStr): Promise<Oid | null> {
    try {
      const text = bin(await this.get(`${this.base.replace(/\/$/, "")}/${name}`, true)).slice(0, this.repo.algo.hexsz);
      return text.length === this.repo.algo.hexsz && /^[0-9a-f]*$/.test(text) ? text : null;
    } catch (e) {
      if (e instanceof HttpFailure) return null;
      throw e;
    }
  }

  /** Get objects and everything they need. False after saying what could not be found. */
  async fetch(oids: readonly Oid[]): Promise<boolean> {
    try {
      return await this.walk(oids);
    } finally {
      this.end();
      if (this.corrupt) {
        this.repo.ctx.err("Some loose object were found to be corrupt, but they might be just\na false '404 Not Found' error message sent with incorrect HTTP\nstatus code.  Suggest running 'git fsck'.\n");
      }
    }
  }

  /** Put away the indexes that were downloaded. */
  end(): void {
    for (const { index, temp } of this.open.splice(0)) {
      index.close();
      if (temp !== null) this.repo.ctx.fs.unlink(temp);
    }
  }

  async loadPacks(): Promise<void> {
    const first = this.stores[0]!;
    first.packs ??= await this.listPacks(first);
  }
  /** Whether a pack on the server has an object, as far as they were looked at. */
  packed(oid: Oid): boolean {
    return this.stores.some((s) => s.packs?.some((p) => p.index.find(oid) >= 0));
  }
  /** Read an object on the server that is not in a pack. */
  async peek(oid: Oid): Promise<{ type: BStr; data: Uint8Array } | null> {
    try {
      return this.unpack(await this.get(this.url(this.stores[0]!, `${oid.slice(0, 2)}/${oid.slice(2)}`)));
    } catch (e) {
      if (e instanceof HttpFailure) return null;
      throw e;
    }
  }

  private async walk(oids: readonly Oid[]): Promise<boolean> {
    const { ctx, odb, algo } = this.repo;
    interface Wanted {
      oid: Oid;
      type: ObjectType | null;
    }
    const queue: Wanted[] = [];
    const waiting = new Map<Oid, Wanted | null>();
    const add = (oid: Oid, type: ObjectType | null): void => {
      const had = waiting.get(oid);
      if (had) had.type ??= type;
      if (had !== undefined) return;
      const w = { oid, type };
      waiting.set(oid, w);
      queue.push(w);
      if (!odb.has(oid, true)) void this.loose(oid).catch(() => {});
    };
    const done = this.o.recover ? null : new Finished(this.repo);
    let commit: Oid | null = null;
    for (const oid of oids) add(oid, null);
    for (let i = 0; i < queue.length; i++) {
      const { oid, type } = queue[i]!;
      queue[i] = null!;
      waiting.set(oid, null);
      if (!odb.has(oid, true) && !(await this.obtain(oid))) {
        ctx.error(`Unable to find ${oid} under ${this.stores[0]!.url}`);
        ctx.err(`Cannot obtain needed ${type ?? "object"} ${oid}\n`);
        if (commit !== null) ctx.err(`while processing commit ${commit}.\n`);
        return false;
      }
      switch (type ?? odb.typeOf(oid)) {
        case "commit": {
          const node = this.repo.node(oid);
          if (done?.has(oid, node.date)) break;
          commit = oid;
          this.say(`walk ${oid}\n`);
          add(node.tree, "tree");
          for (const p of node.parents) add(p, "commit");
          break;
        }
        case "tree":
          eachTreeEntry(odb.read(oid, "tree").data, algo, (kind, entry) => {
            if (kind !== "commit") add(entry, kind);
          });
          break;
        case "tag": {
          const tag = parseTag(odb.read(oid, "tag").data, oid);
          add(tag.object, tag.type);
          break;
        }
      }
    }
    return true;
  }

  private async obtain(oid: Oid): Promise<boolean> {
    const found = await this.loose(oid);
    if (found === "got") return true;
    if (found !== "missing") this.repo.ctx.error(found.wrong);
    for (let i = 0; i < this.stores.length; i++) {
      if (await this.fromPacks(this.stores[i]!, oid)) return true;
      if (i === this.stores.length - 1) await this.alternates();
    }
    return false;
  }

  /** Ask for an object of its own, not too many at a time. */
  private loose(oid: Oid): Promise<Outcome> {
    let p = this.asked.get(oid);
    if (!p) {
      this.asked.set(oid, (p = new Promise((settle, fail) => this.waiting.push({ oid, settle, fail }))));
      this.next();
    }
    return p;
  }
  private next(): void {
    while (this.busy < this.client.settings.maxRequests && this.waiting.length) {
      const { oid, settle, fail } = this.waiting.shift()!;
      if (this.repo.odb.has(oid, true)) {
        settle("got");
        continue;
      }
      this.busy++;
      void this.request(oid)
        .then(settle, fail)
        .finally(() => {
          this.busy--;
          this.next();
        });
    }
  }

  private async request(oid: Oid): Promise<Outcome> {
    const { odb } = this.repo;
    for (let i = 0; ; i++) {
      if (i === this.stores.length) {
        await this.alternates();
        if (i === this.stores.length) return "missing";
      }
      const url = this.url(this.stores[i]!, `${oid.slice(0, 2)}/${oid.slice(2)}`);
      let packed: Uint8Array;
      try {
        packed = await this.get(url);
      } catch (e) {
        if (!(e instanceof HttpFailure)) throw e;
        if (e.status === 404) continue;
        return { wrong: `${e.message} (curl_result = ${e.code}, http_code = ${e.status}, sha1 = ${oid})` };
      }
      if (odb.has(oid, true)) return "got";
      const object = this.unpack(packed);
      if (!object) {
        this.corrupt = true;
        return { wrong: `File ${oid} (${url}) corrupt` };
      }
      if (odb.hash(object.type, object.data) !== oid) {
        return { wrong: `File ${oid} has bad hash` };
      }
      odb.write(object.type, object.data);
      this.say(`got ${oid}\n`);
      return "got";
    }
  }

  private unpack(packed: Uint8Array): { type: BStr; data: Uint8Array } | null {
    if (!packed.length) return null;
    let full: Uint8Array;
    try {
      full = this.repo.ctx.platform.zlib.inflate(packed).data;
    } catch (e) {
      if ((e as { code?: string }).code !== "Z_BUF_ERROR") this.repo.ctx.error(inflateProblem(e));
      return null;
    }
    const h = parseLooseHeader(full);
    return h && full.length - h.at === h.size ? { type: h.type, data: full.subarray(h.at) } : null;
  }

  /** Find out, once, where else the server keeps objects. */
  private alternates(): Promise<void> {
    return (this.others ??= this.findAlternates());
  }
  private async findAlternates(): Promise<void> {
    const first = this.stores[0]!;
    this.say(`Getting alternates list for ${first.url}\n`);
    let list: BStr | null = null;
    for (const name of ["info/http-alternates", "info/alternates"]) {
      try {
        list = bin(await this.get(this.url(first, name), true));
        break;
      } catch (e) {
        if (!(e instanceof HttpFailure)) throw e;
      }
    }
    const { ctx } = this.repo;
    for (const line of (list ?? "").split("\n").slice(0, -1)) {
      const at = alternate(first.url, line);
      if (at === null) continue;
      if (this.client.settings.followRedirects !== true) {
        ctx.warning(`alternate disabled by http.followRedirects: ${at}`);
        continue;
      }
      if (this.client.o.allowed?.(at.slice(0, at.indexOf(":"))) === false) {
        ctx.warning(`ignoring alternate with restricted protocol: ${at}`);
        continue;
      }
      ctx.warning(`adding alternate object store: ${at}`);
      this.stores.push({ url: at, packs: null });
    }
  }

  private async fromPacks(store: Store, oid: Oid): Promise<boolean> {
    const { ctx, odb } = this.repo;
    store.packs ??= await this.listPacks(store);
    const pack = store.packs.find((p) => p.index.find(oid) >= 0);
    if (!pack) return false;
    store.packs.splice(store.packs.indexOf(pack), 1);
    this.say(`Getting pack ${pack.name}\n which contains ${oid}\n`);
    const url = this.url(store, `pack/pack-${pack.name}.pack`);
    let file: Download;
    try {
      file = await Download.start(ctx, this.client, url, `${odb.dir}/pack/pack-${pack.name}.pack.temp`);
    } catch (e) {
      if (!(e instanceof HttpFailure)) throw e;
      ctx.error(`Unable to get pack file ${url}`);
      ctx.err(`${e.message}\n`);
      return false;
    }
    try {
      const took = await asChild(ctx, ["git", "index-pack", "--stdin"], () => takePack(this.repo, EMPTY, file.source(), {}, { receiving: null, resolving: null }));
      return took !== null && odb.has(oid, true);
    } finally {
      file.discard();
    }
  }

  private async listPacks(store: Store): Promise<{ name: Oid; index: PackIndex }[]> {
    const { odb, ctx, algo } = this.repo;
    this.say(`Getting pack list for ${store.url}\n`);
    let list: BStr;
    try {
      list = bin(await this.get(this.url(store, "info/packs"), true));
    } catch (e) {
      if (e instanceof HttpFailure) return [];
      throw e;
    }
    const out: { name: Oid; index: PackIndex }[] = [];
    for (const [, name] of list.matchAll(/^P pack-([0-9a-f]{40}|[0-9a-f]{64})\.pack$/gm)) {
      const here = `${odb.dir}/pack/pack-${name}.idx`;
      const index = ctx.fs.stat(here) ? this.keepOpen(new PackIndex(ctx.fs, here, algo)) : await this.fetchIndex(store, name!);
      if (index) out.push({ name: name!, index });
    }
    return out;
  }

  private keepOpen(index: PackIndex, temp: BStr | null = null): PackIndex {
    this.open.push({ index, temp });
    return index;
  }
  private async fetchIndex(store: Store, name: Oid): Promise<PackIndex | null> {
    const { odb, ctx, algo } = this.repo;
    this.say(`Getting index for pack ${name}\n`);
    const url = this.url(store, `pack/pack-${name}.idx`);
    let data: Uint8Array;
    try {
      data = await this.get(url);
    } catch (e) {
      if (!(e instanceof HttpFailure)) throw e;
      ctx.error(`Unable to get pack index ${url}`);
      return null;
    }
    const path = odb.tmpName(`${odb.dir}/tmp_idx_`);
    ctx.fs.writeFile(path, data);
    try {
      const index = new PackIndex(ctx.fs, path, algo, odb.shown(`${odb.dir}/tmp_pack_${name}.idx`));
      return this.keepOpen(index, path);
    } catch (e) {
      ctx.fs.unlink(path);
      if (!(e instanceof GitError)) throw e;
      ctx.error(e.message);
      return null;
    }
  }
}

/** Commits that our refs lead to, found as far as dates make it necessary. */
class Finished {
  private readonly queue = new CommitQueue();
  private readonly marked = new Set<Oid>();
  constructor(private readonly repo: Repository) {
    for (const r of repo.refs.list()) {
      const oid = r.oid !== null && repo.odb.has(r.oid, true) ? (repo.peelTag(r.oid) ?? r.oid) : null;
      if (oid !== null && repo.odb.typeOf(oid) === "commit") this.mark(oid);
    }
  }
  private mark(oid: Oid): void {
    if (this.marked.has(oid)) return;
    this.marked.add(oid);
    const node = this.repo.tryNode(oid);
    if (node) this.queue.push(node);
  }
  has(oid: Oid, date: number): boolean {
    for (let top = this.queue.peek(); top && top.date >= date; top = this.queue.peek()) {
      this.queue.pop();
      for (const p of top.parents) this.mark(p);
    }
    return this.marked.has(oid);
  }
}

/** The address of an alternate as listed on a server, null when it makes no sense. */
function alternate(base: BStr, line: BStr): BStr | null {
  let at: BStr;
  if (line.startsWith("/")) {
    const root = /^[^:]*:\/\/[^/]*/.exec(base);
    if (!root) return null;
    at = root[0] + line;
  } else if (line.startsWith("../")) {
    // The first step leads out of "objects", which the address does not have.
    let from = base;
    let rest = line.slice(3);
    for (; rest.startsWith("../"); rest = rest.slice(3)) {
      from = from.replace(/[^/]*\/?$/, "");
      if (/^[^:]*:\/\/$/.test(from)) return null;
    }
    at = from + rest;
  } else if (/^[^:/]+:\/\/[^/]*\//.test(line)) at = line;
  else return null;
  return at.replace(/objects$/, "");
}
