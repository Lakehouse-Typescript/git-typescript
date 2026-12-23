import { parseTag } from "../objects/commit.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { listObjects } from "../revision/objects.js";
import { isAncestor } from "../revision/graph.js";
import { findSources, matchPush, type PushUpdate } from "../transport/push-match.js";
import { parseRefspecs } from "../transport/refspec.js";
import type { RemoteRef } from "../transport/remote-refs.js";
import { bin, concat, unbin, type BStr } from "../util/bytes.js";
import { HttpFailure, type HttpClient } from "./client.js";
import { ObjectWalker } from "./walker.js";
import { WebDav, type Lock } from "./webdav.js";

const NON_FAST_FORWARD = 254;
const NOT_REMOVED = 252;
const NO_MATCH = 255;

export interface DavPushOptions {
  verbose?: boolean;
  force?: boolean;
  dryRun?: boolean;
  /** Push all branches, and do not trust that the server has everything that its refs need. */
  all?: boolean;
  /** Take one branch away: "merged" only when nothing is lost. */
  remove?: "merged" | "any" | null;
  /** Hears what became of each ref. */
  tell?: (name: BStr, result: "ok" | "error", why?: string) => void;
}

/** Push to a server that gives access to the files of a repository. `url` ends in a slash. Returns an exit status. */
export async function davPush(repo: Repository, client: HttpClient, url: BStr, specs: readonly BStr[], o: DavPushOptions): Promise<number> {
  const { ctx } = repo;
  const dav = new WebDav(ctx, client, url);
  try {
    if (!(await dav.canLock())) {
      ctx.error(`no DAV locking support on ${url}`);
      return 1;
    }
  } catch (e) {
    if (!(e instanceof HttpFailure)) throw e;
    ctx.error(`Cannot access URL ${url}, return code ${e.code}`);
    return 1;
  }
  return new DavPush(repo, client, dav, o).run(specs);
}

class DavPush {
  private info: Lock | null = null;
  /** Something is different on the server. */
  private moved = false;
  private readonly walker: ObjectWalker;
  private readonly directories = new Map<BStr, Promise<Set<BStr> | null>>();

  constructor(
    private readonly repo: Repository,
    private readonly client: HttpClient,
    private readonly dav: WebDav,
    private readonly o: DavPushOptions,
  ) {
    this.walker = new ObjectWalker(repo, client, dav.base);
  }

  async run(specs: readonly BStr[]): Promise<number> {
    const { repo, dav, o } = this;
    const { ctx } = repo;
    const listed = await dav.exists("info/refs");
    const packed = await dav.exists("objects/info/packs");
    if (listed) {
      this.info = await this.lock("info/refs");
      if (!this.info) {
        ctx.error("cannot lock existing info/refs");
        return 1;
      }
    }
    try {
      if (packed) {
        if (o.verbose) ctx.err("Getting pack list\n");
        await this.walker.loadPacks();
      }
      ctx.err("Fetching remote heads...\n");
      const theirs = await this.refs(true);
      return o.remove ? await this.removeBranch(theirs, specs[0]!) : await this.update(theirs, specs);
    } finally {
      this.walker.end();
      if (this.info) await this.unlock(this.info);
    }
  }

  private async update(theirs: readonly RemoteRef[], specs: readonly BStr[]): Promise<number> {
    const { repo, o } = this;
    const { ctx } = repo;
    const wanted = parseRefspecs(specs.length ? specs : [o.all ? "refs/heads/*:refs/heads/*" : ":"], "push");
    const sources = findSources(repo, wanted);
    const updates = sources && matchPush(repo, [...theirs].reverse(), wanted, sources, { force: !!o.force });
    if (!updates) return NO_MATCH;
    if (!updates.length) {
      ctx.err("No refs in common and none specified; doing nothing.\n");
      return 0;
    }
    let status = 0;
    let changed = false;
    for (const u of updates) {
      if (isNullOid(u.new)) {
        changed = true;
        const ok = await this.remove(theirs, u.name, false);
        if (!ok) {
          ctx.error(`Could not remove ${u.name}`);
          status = NOT_REMOVED;
        }
        this.tell(u.name, ok ? null : "cannot remove");
        continue;
      }
      if (u.old === u.new) {
        if (o.verbose) ctx.err(`'${u.name}': up-to-date\n`);
        o.tell?.(u.name, "ok", "up to date");
        continue;
      }
      if (!isNullOid(u.old) && !u.force && !o.force && !this.contains(u)) {
        ctx.error(`remote '${u.name}' is not an ancestor of\nlocal '${u.from}'.\nMaybe you are not up-to-date and need to pull first?`);
        this.tell(u.name, "non-fast forward");
        status = NON_FAST_FORWARD;
        continue;
      }
      changed = true;
      ctx.err(`updating '${u.name}'${u.from !== u.name ? ` using '${u.from}'` : ""}\n  from ${u.old}\n  to   ${u.new}\n`);
      const problem = o.dryRun ? null : await this.push(theirs, u);
      this.tell(u.name, problem);
      if (problem !== null) status = 1;
    }
    if (changed) await this.updateInfo();
    return status;
  }

  private tell(name: BStr, problem: string | null): void {
    if (problem === null) this.o.tell?.(name, "ok");
    else if (problem === "") this.o.tell?.(name, "error");
    else this.o.tell?.(name, "error", problem);
  }

  private contains(u: PushUpdate): boolean {
    const { repo } = this;
    const [old, now] = [u.old, u.new].map((x) => (repo.odb.has(x) ? (repo.peelTag(x) ?? x) : null));
    if (!old || !now || repo.odb.typeOf(old) !== "commit" || repo.odb.typeOf(now) !== "commit") return false;
    return isAncestor(repo, old, now);
  }

  /** Bring the objects and move the ref; returns what went wrong, "" when that has been told. */
  private async push(theirs: readonly RemoteRef[], u: PushUpdate): Promise<string | null> {
    const { repo, dav, o } = this;
    const { ctx } = repo;
    const lock = await this.lock(u.name);
    if (!lock) {
      ctx.err(`Unable to lock remote branch ${u.name}\n`);
      return "lock error";
    }
    try {
      const known = o.all ? [] : theirs.map((r) => r.oid).filter((oid) => repo.odb.has(oid));
      const todo: Oid[] = [];
      for (const { oid } of listObjects(repo, { include: [u.new], exclude: known })) if (!this.walker.packed(oid)) todo.push(oid);
      // What an object refers to goes first, so that nothing is ever incomplete.
      const missing = await this.missing(todo.reverse());
      if (missing.length) ctx.err(`    sending ${missing.length} objects\n`);
      if (!(await this.send(missing, lock))) return "";
      try {
        await dav.put(u.name, unbin(`${u.new}\n`), lock);
      } catch (e) {
        if (!(e instanceof HttpFailure)) throw e;
        ctx.err(`PUT error: curl result=${e.code}, HTTP code=${e.status}\n`);
        return "";
      }
      ctx.err("    done\n");
      this.moved = true;
      return null;
    } finally {
      await this.unlock(lock);
    }
  }

  /** What the server has in one of the directories for loose objects; null when there is no such directory. */
  private files(two: BStr): Promise<Set<BStr> | null> {
    let d = this.directories.get(two);
    if (!d) this.directories.set(two, (d = this.readDirectory(two)));
    return d;
  }
  private async readDirectory(two: BStr): Promise<Set<BStr> | null> {
    const dir = `objects/${two}/`;
    try {
      return new Set((await this.dav.list(dir)).map((p) => two + p.slice(dir.length)));
    } catch (e) {
      if (!(e instanceof HttpFailure)) throw e;
      return null;
    }
  }
  private async missing(oids: readonly Oid[]): Promise<Oid[]> {
    await this.each([...new Set(oids.map((x) => x.slice(0, 2)))], async (two) => void (await this.files(two)));
    const out: Oid[] = [];
    for (const oid of oids) if (!(await this.files(oid.slice(0, 2)))?.has(oid)) out.push(oid);
    return out;
  }

  private async send(oids: readonly Oid[], lock: Lock): Promise<boolean> {
    const { repo, dav, o } = this;
    const { ctx, odb } = repo;
    const suffix = ctx.platform.hash(repo.algo.name, unbin(lock.token));
    let good = true;
    await this.each(oids, async (oid) => {
      if (!good) return;
      const object = odb.read(oid);
      const data = ctx.platform.zlib.deflate(concat([unbin(`${object.type} ${object.data.length}\0`), object.data]));
      const path = `objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
      let step = "MKCOL";
      try {
        for (const l of [lock, this.info]) if (l) await dav.keep(l);
        const two = oid.slice(0, 2);
        if (!(await this.files(two))) {
          await dav.mkdir(`objects/${two}/`);
          this.directories.set(two, Promise.resolve(new Set()));
        }
        step = "PUT";
        await dav.put(`${path}_${suffix}`, data);
        step = "MOVE";
        await dav.move(`${path}_${suffix}`, path);
      } catch (e) {
        if (!(e instanceof HttpFailure)) throw e;
        ctx.err(`${step} ${oid} failed, aborting (${e.code}/${e.status})\n`);
        good = false;
        return;
      }
      (await this.files(oid.slice(0, 2)))?.add(oid);
      if (o.verbose) ctx.err(`    sent ${oid}\n`);
    });
    return good;
  }

  /** Work on several things at once, as many as the settings allow. */
  private async each<T>(list: readonly T[], work: (x: T) => Promise<void>): Promise<void> {
    let at = 0;
    const worker = async (): Promise<void> => {
      while (at < list.length) await work(list[at++]!);
    };
    await Promise.all(Array.from({ length: Math.min(list.length, this.client.settings.maxRequests) }, worker));
  }

  private async lock(path: BStr): Promise<Lock | null> {
    const { ctx } = this.repo;
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = `${parts.slice(0, i).join("/")}/`;
      try {
        await this.dav.mkdir(dir);
      } catch (e) {
        if (!(e instanceof HttpFailure)) throw e;
        ctx.err(`Unable to create branch path ${this.dav.base}${dir}\n`);
        return null;
      }
    }
    try {
      return await this.dav.lock(path, this.repo.ident("committer").email);
    } catch (e) {
      if (!(e instanceof HttpFailure)) throw e;
      ctx.error(`curl result=${e.code}, HTTP code=${e.status}`);
      return null;
    }
  }
  private async unlock(lock: Lock): Promise<void> {
    try {
      await this.dav.unlock(lock);
    } catch (e) {
      if (!(e instanceof HttpFailure)) throw e;
      this.repo.ctx.err(`UNLOCK HTTP error ${e.status}\n`);
    }
  }

  /** The refs as they are now, not as a list says that may be old. */
  private async refs(show: boolean): Promise<RemoteRef[]> {
    const { ctx, algo } = this.repo;
    const out: RemoteRef[] = [];
    const visit = async (dir: BStr): Promise<void> => {
      let list: BStr[];
      try {
        list = await this.dav.list(dir);
      } catch (e) {
        if (!(e instanceof HttpFailure)) throw e;
        return;
      }
      if (show) ctx.err(`  ${dir}\n`);
      for (const path of list) {
        if (path.endsWith("/")) {
          await visit(path);
          continue;
        }
        const text = bin((await this.dav.get(path)) ?? new Uint8Array(0)).slice(0, algo.hexsz);
        if (text.length === algo.hexsz && /^[0-9a-f]*$/.test(text)) out.push({ name: path, oid: text });
      }
    };
    await visit("refs/");
    return out;
  }

  private async updateInfo(): Promise<void> {
    const { repo, dav, info, o } = this;
    const { ctx } = repo;
    if (!info) return;
    ctx.err("Updating remote server info\n");
    if (o.dryRun || !this.moved) return;
    const before = new Map(bin((await dav.get("info/refs")) ?? new Uint8Array(0)).split("\n").map((l) => [l.slice(l.indexOf("\t") + 1), l.slice(0, l.indexOf("\t"))]));
    let text = "";
    for (const { name, oid } of await this.refs(false)) {
      text += `${oid}\t${name}\n`;
      const peeled = repo.odb.has(oid) ? repo.peelTag(oid) : before.get(name) === oid ? before.get(`${name}^{}`) : await this.peel(oid);
      if (peeled && peeled !== oid) text += `${peeled}\t${name}^{}\n`;
    }
    try {
      await dav.put("info/refs", unbin(text), info);
    } catch (e) {
      if (!(e instanceof HttpFailure)) throw e;
      ctx.err(`PUT error: curl result=${e.code}, HTTP code=${e.status}\n`);
    }
  }
  /** Follow a tag that only the server has. */
  private async peel(oid: Oid): Promise<Oid | null> {
    for (let at: Oid | null = oid; ; ) {
      const object = await this.walker.peek(at);
      if (object?.type !== "tag") return object ? at : null;
      at = parseTag(object.data, at).object;
      if (this.repo.odb.has(at)) return this.repo.peelTag(at) ?? at;
    }
  }

  /** The branch that HEAD stands for on the server. */
  private async head(): Promise<BStr | null> {
    return /^ref: ([^\n]*)/.exec(bin((await this.dav.get("HEAD")) ?? new Uint8Array(0)))?.[1] ?? null;
  }

  private async remove(theirs: readonly RemoteRef[], name: BStr, merged: boolean): Promise<boolean> {
    const { repo, dav, o } = this;
    const { ctx } = repo;
    const head = await this.head();
    if (head === name) {
      ctx.error(`Remote branch ${name} is the current HEAD`);
      return false;
    }
    if (merged) {
      if (head === null) {
        ctx.error("Remote HEAD does not name a branch");
        return false;
      }
      const [top, branch] = [head, name].map((n) => theirs.find((r) => r.name === n)?.oid);
      for (const [what, oid] of [["Remote HEAD", top], [`Remote branch ${name}`, branch]] as const) {
        if (oid !== undefined && repo.odb.has(oid)) continue;
        ctx.error(oid === undefined ? `${what} does not exist` : `${what} is at ${oid}, which is not here; fetch it first`);
        return false;
      }
      if (!isAncestor(repo, branch!, top!)) {
        ctx.error(`Remote branch ${name} is not merged into the remote HEAD; use -D to delete it anyway`);
        return false;
      }
    }
    ctx.err(`Removing remote branch '${name}'\n`);
    if (o.dryRun) return true;
    try {
      await dav.remove(name);
      this.moved = true;
      return true;
    } catch (e) {
      if (!(e instanceof HttpFailure)) throw e;
      ctx.error(`DELETE request failed (${e.code}/${e.status})`);
      return false;
    }
  }

  private async removeBranch(theirs: readonly RemoteRef[], name: BStr): Promise<number> {
    const { ctx } = this.repo;
    const found = theirs.filter((r) => [name, `refs/${name}`, `refs/heads/${name}`].includes(r.name));
    if (found.length !== 1) {
      ctx.error(found.length ? `More than one remote branch matches '${name}'` : `No remote branch matches '${name}'`);
      return 1;
    }
    if (!(await this.remove(theirs, found[0]!.name, this.o.remove === "merged"))) {
      ctx.error(`Unable to delete remote branch ${name}`);
      return 1;
    }
    await this.updateInfo();
    return 0;
  }
}
