import type { Context } from "../context.js";
import { parseTag } from "../objects/commit.js";
import { Fsck } from "../objects/fsck.js";
import type { Oid } from "../objects/hash.js";
import type { ReceivedPack, ReceivePackOptions } from "../packs/receive.js";
import type { ByteSource } from "../platform/types.js";
import { alternateTips } from "../refs/alternates.js";
import type { Repository } from "../repository.js";
import { CommitQueue } from "../revision/graph.js";
import { EMPTY, type BStr } from "../util/bytes.js";
import { approxidate } from "../util/date.js";
import { fatal, type GitError } from "../util/errors.js";
import type { Channel } from "./channel.js";
import { createNegotiator, negotiationAlgorithm, type Negotiator } from "./negotiate.js";
import type { Greeting, RemoteRef } from "./remote-refs.js";
import { extendedShallow, type ShallowChange } from "./shallow.js";
import type { Masked, RemoteText } from "./sideband.js";
import { asChild, readFsckSettings, readPackHead, takePack, type FsckSettings, type PackDisplay, UNPACKING } from "./take-pack.js";

/** What both generations of the protocol need for fetching. */

export interface FetchPackOptions {
  /** Name in packet traces and complaints. */
  who: string;
  quiet?: boolean;
  /** Ask the server for progress reports, and show our own. */
  progress?: boolean;
  verbose?: boolean;
  /** Never store the objects loose. */
  keep?: boolean;
  /** Protect a new pack from being repacked until its objects are in use. */
  lock?: boolean;
  thin?: boolean;
  includeTag?: boolean;
  depth?: number | undefined;
  deepenRelative?: boolean;
  /** A date in any form that people write. */
  since?: BStr | undefined;
  not?: readonly BStr[];
  filter?: BStr | undefined;
  /** Get everything as if nothing were here. */
  refetch?: boolean;
  /** The server promises to have whatever the objects refer to. */
  promisor?: boolean;
  /** Find out whether the pack holds everything its objects need. */
  selfContained?: boolean;
  cloning?: boolean;
  /** Take new ends of history from a shallow server. */
  updateShallow?: boolean;
  rejectShallow?: boolean;
  serverOptions?: readonly BStr[];
  /** Start the negotiation from these commits instead of all refs. */
  tips?: readonly Oid[] | null;
  /** Mention these commits in any case. */
  include?: readonly Oid[];
  masked?: Masked | undefined;
}

/** A ref or object that somebody asked for. */
export interface Sought {
  name: BStr;
  oid: Oid;
  /** Asked for by its id rather than by name. */
  exact: boolean;
  status: "missing" | "found" | "unadvertised" | "shallow";
}

export interface FetchedPack {
  base: BStr;
  checksum: Oid;
  kept: boolean;
}

export interface FetchPackResult {
  refs: RemoteRef[];
  packs: FetchedPack[];
  /** Everything that the objects need came with them. */
  connected: boolean;
  /** The server left something out, which has been reported, or its program failed in the end. */
  failed?: "objects" | "status";
}

/** How many commits deep the history should go, as --depth has it. */
export function parseDepth(text: BStr): number {
  const m = /^\s*\+?(\d+)([^]*)$/.exec(text);
  if (!m || Number(m[1]) < 1) throw fatal(`depth ${text} is not a positive number`, "INVALID_ARGUMENT");
  if (m[2] !== "") throw fatal(`transport: invalid depth option '${text}'`, "INVALID_ARGUMENT");
  return Number(m[1]);
}

export function isDeepening(o: Pick<FetchPackOptions, "depth" | "since" | "not">): boolean {
  return (o.depth ?? 0) > 0 || o.since !== undefined || !!o.not?.length;
}

/** The state of one fetch. */
export class FetchSession {
  readonly fsck: FsckSettings;
  readonly packs: FetchedPack[] = [];
  readonly deepen: boolean;
  readonly since: number | null;
  connected = true;
  /** How the ends of our history move with this fetch. */
  shallow: ShallowChange | null = null;
  /** What to leave out. */
  filter: BStr | undefined;
  /** The refs to be fetched. */
  chosen: readonly RemoteRef[] = [];
  /** Says what the server has to say, when it does so from the start. */
  voice: RemoteText | null = null;
  /** Not everything comes in one pack. */
  scattered = false;
  /** Files that trees name and that nobody has checked yet. */
  private readonly modules = new Set<Oid>();
  /** The server's own ends of history. */
  serverShallow: Oid[] = [];
  /** Objects that our refs reach, as far as we looked. */
  private readonly complete = new Set<Oid>();

  constructor(
    readonly repo: Repository,
    readonly channel: Channel,
    readonly greeting: Greeting,
    /** The server's refs, and what its tags point at. */
    readonly advertised: readonly RemoteRef[],
    readonly o: FetchPackOptions,
  ) {
    this.fsck = readFsckSettings(repo, "fetch");
    this.filter = o.filter;
    this.deepen = isDeepening(o);
    this.since = o.since === undefined ? null : approxidate(o.since, repo.ctx.clock).time;
  }

  say(text: BStr): void {
    if (this.o.verbose) this.repo.ctx.err(text + "\n");
  }

  isComplete(oid: Oid): boolean {
    return this.complete.has(oid);
  }

  /** Note what our refs reach, back to the newest commit that the server's refs share with us. */
  markComplete(refs: readonly RemoteRef[]): void {
    const { repo } = this;
    if (this.o.refetch) return;
    const { trace } = repo.ctx;
    let cutoff = 0;
    trace.enter("fetch-pack", "parse_remote_refs_and_find_cutoff");
    for (const r of refs) {
      const c = commitOf(repo, r.oid);
      if (c !== null) cutoff = Math.max(cutoff, repo.node(c).date);
    }
    trace.leave("fetch-pack", "parse_remote_refs_and_find_cutoff");
    trace.region("fetch-pack", "mark_complete_local_refs", () => this.markLocal(this.deepen ? 0 : cutoff));
    trace.region("fetch-pack", "mark_common_remote_refs", () => {});
  }

  private markLocal(cutoff: number): void {
    const { repo } = this;
    const queue = new CommitQueue();
    const add = (oid: Oid): void => {
      if (this.complete.has(oid)) return;
      if (!repo.odb.has(oid, true)) {
        if (repo.commitGraph?.get(oid)) throw onlyInGraph(oid);
        return;
      }
      this.complete.add(oid);
      const c = commitOf(repo, oid);
      if (c === null || (c !== oid && this.complete.has(c))) return;
      this.complete.add(c);
      queue.push(repo.node(c));
    };
    for (const oid of localTips(repo)) add(oid);
    if (!cutoff) return;
    for (let c = queue.peek(); c && c.date >= cutoff; c = queue.peek()) {
      queue.pop();
      this.say(`Marking ${c.oid} as complete`);
      for (const p of c.parents) {
        if (this.complete.has(p)) continue;
        this.complete.add(p);
        const n = repo.localNode(p);
        if (n) queue.push(n);
      }
    }
  }

  /** The refs to ask for, those among `refs` that were sought. */
  choose(refs: readonly RemoteRef[], sought: readonly Sought[], o: { all?: boolean; allowAny: boolean }): RemoteRef[] {
    const byName = new Map<BStr, Sought[]>();
    for (const s of sought) {
      const l = byName.get(s.name);
      if (l) l.push(s);
      else byName.set(s.name, [s]);
    }
    const out: RemoteRef[] = [];
    const offered = new Set<Oid>();
    for (const r of refs) {
      offered.add(r.oid);
      const asked = byName.get(r.name)?.filter((s) => !s.exact);
      for (const s of asked ?? []) {
        s.status = "found";
        s.oid = r.oid;
      }
      if (asked?.length || (o.all && !(this.deepen && r.name.startsWith("refs/tags/")))) out.push(r);
    }
    for (const s of sought) {
      if (!s.exact || s.status === "found") continue;
      if (o.allowAny || offered.has(s.oid)) {
        s.status = "found";
        out.push({ name: s.name, oid: s.oid });
      } else s.status = "unadvertised";
    }
    return out;
  }

  /** Whether nothing has to be fetched. */
  allHere(refs: readonly RemoteRef[]): boolean {
    if (this.deepen || this.o.refetch) return false;
    let all = true;
    for (const r of refs) {
      if (this.complete.has(r.oid)) this.say(`already have ${r.oid} (${r.name})`);
      else all = false;
    }
    return all;
  }

  /** Lists of commits to mention, over the history as `view` sees it. */
  negotiator(view: Repository, refs: readonly RemoteRef[]): Negotiator {
    const { o } = this;
    const n = createNegotiator(view, o.refetch ? "noop" : negotiationAlgorithm(this.repo.config));
    if (o.refetch) return n;
    for (const r of this.deepen ? [] : refs) {
      if (!this.complete.has(r.oid)) continue;
      const c = commitOf(view, r.oid);
      if (c !== null) n.advertised(view.node(c));
    }
    for (const oid of o.tips ?? localTips(view)) {
      const c = commitOf(view, oid);
      if (c !== null) n.tip(view.node(c));
    }
    for (const oid of o.include ?? []) if (view.odb.typeOf(oid) === "commit") n.covered(view.node(oid));
    return n;
  }

  /** The objects to mention in any case that are commits; complains about the others. */
  includedCommits(): Oid[] {
    const { odb, ctx } = this.repo;
    return [...new Set(this.o.include)].filter((oid) => {
      const type = odb.typeOf(oid);
      if (type !== "commit") ctx.error(`object ${oid} is a ${type}, not a commit`);
      return type === "commit";
    });
  }

  /** The repository with the ends of history as they will be. */
  get view(): Repository {
    return this.shallow?.view ?? this.repo;
  }

  /** Store the pack that `source` brings. */
  async receive(source: ByteSource, ended: () => boolean): Promise<void> {
    const { repo, o } = this;
    const { ctx } = repo;
    await this.channel.finish();
    let start = await readPackHead(source);
    if (typeof start === "string") {
      if (!o.keep) throw fatal("protocol error: bad pack header", "PROTOCOL_ERROR");
      start = { head: EMPTY, version: 0, count: 0 };
    }
    // Without being asked to cut history, the server may still lack the parents of some commits.
    const ends = !this.shallow && this.serverShallow.length ? extendedShallow(repo, this.serverShallow) : null;
    const { argv, options, titles } = this.plan(start, this.shallow?.path ?? ends?.path);
    const view = ends ? repo.withEnv({ GIT_SHALLOW_FILE: ends.path }) : this.view;
    let got;
    try {
      got = await asChild(ctx, argv, () => takePack(view, start.head, source, options, { ...titles, toEnd: true }));
    } finally {
      if (ends) view.close();
      ends?.remove();
    }
    if (!got) throw fatal(argv.includes("index-pack") ? (o.lock ? "fetch-pack: invalid index-pack output" : "index-pack failed") : "unpack-objects failed", "PROTOCOL_ERROR");
    if (ended()) throw fatal("error in sideband demultiplexer", "PROTOCOL_ERROR");
    this.note(got);
  }

  private note(got: ReceivedPack): void {
    this.repo.odb.refresh();
    this.connected &&= got.connected;
    if (got.base !== null) this.packs.push({ base: got.base, checksum: got.pack!, kept: got.kept });
    for (const oid of got.modules) this.modules.add(oid);
  }

  /** Store one of the packs that come from elsewhere. */
  async receiveApart(source: ByteSource): Promise<ReceivedPack | null> {
    const { ctx } = this.repo;
    const start = await readPackHead(source);
    const { argv, options, titles } = this.plan(null, undefined);
    const got = await asChild(ctx, argv, () => {
      if (typeof start === "string") throw fatal(start.startsWith("eof") ? "early EOF" : "pack signature mismatch", "OBJECT_CORRUPT");
      return takePack(this.repo, start.head, source, options, titles);
    });
    if (got) this.note(got);
    return got;
  }

  /** Check files that the trees of one pack name and that came with another. */
  checkModules(): void {
    const { modules, repo, fsck, o } = this;
    if (!modules.size) return;
    const f = new Fsck(repo.algo, fsck.load(), ({ oid, severity, message }) => {
      if (severity === "warn") repo.ctx.warning(`object ${oid}: ${message}`);
      else repo.ctx.error(`object ${oid}: ${message}`);
      return severity === "error";
    });
    f.expectModules(modules);
    if (f.finish((oid) => repo.odb.tryRead(oid, false), () => !!o.promisor)) throw fatal("fsck failed", "OBJECT_CORRUPT");
  }

  /** How to store a pack, given its header (null for one from elsewhere), and the program that does it in traces. */
  plan(start: { version: number; count: number } | null, shallowFile: BStr | undefined): { argv: BStr[]; options: ReceivePackOptions; titles: PackDisplay } {
    const { repo, o, fsck, scattered } = this;
    const { config, ctx } = repo;
    const strict = config.bool("fetch.fsckobjects") ?? config.bool("transfer.fsckobjects") ?? false;
    const limit = config.int("fetch.unpacklimit") ?? config.int("transfer.unpacklimit") ?? 100;
    const store = o.keep || scattered || !start || (limit > 0 && start.count >= limit);
    const index = store || o.promisor || strict;
    const keep = store && (o.lock || limit > 0) ? `fetch-pack ${ctx.platform.pid()} on ${ctx.platform.hostname()}` : null;
    const options: ReceivePackOptions = { fixThin: !!o.thin };
    const argv: BStr[] = shallowFile === undefined ? ["git"] : ["git", "--shallow-file", shallowFile];
    const bars = !o.quiet && !!o.progress;
    if (index) {
      argv.push("index-pack", "--stdin");
      if (bars) argv.push("-v");
      if (o.thin) argv.push("--fix-thin");
      if (keep !== null) argv.push(`--keep=${(options.keep = keep)}`);
      if (o.selfContained && !scattered) {
        argv.push("--check-self-contained-and-connected");
        options.links = true;
      }
      if (o.promisor) {
        argv.push("--promisor");
        options.promisor = keep === null ? "" : this.chosen.map((r) => `${r.oid} ${r.name}\n`).join("");
      }
    } else {
      argv.push("unpack-objects");
      if (o.quiet || !o.progress) argv.push("-q");
      options.unpackLimit = Infinity;
    }
    if (limit > 0 && !o.keep && !scattered && start) argv.push(`--pack_header=${start.version},${start.count}`);
    if (strict) {
      options.fsck = fsck.load();
      options.links = !o.promisor && !scattered;
      argv.push(!options.links ? `--fsck-objects${fsck.text}` : `--strict${fsck.text}`);
    }
    const titles = index ? { receiving: bars ? "Receiving objects" : null, resolving: bars ? "Resolving deltas" : null } : { receiving: bars && ctx.stderr.isTTY ? UNPACKING : null, resolving: null };
    return { argv, options, titles };
  }
}

/** Complain about what the server does not have or give. True when it had everything. */
export function reportUnfound(ctx: Context, asked: readonly Sought[]): boolean {
  for (const s of asked) {
    if (s.status === "missing") ctx.error(`no such remote ref ${s.name}`);
    if (s.status === "unadvertised") ctx.error(`Server does not allow request for unadvertised object ${s.name}`);
  }
  return asked.every((s) => s.status === "found");
}

/** The commit that an object is or that a tag leads to, when all of it is here. */
export function commitOf(repo: Repository, oid: Oid): Oid | null {
  const { odb } = repo;
  for (let cur = oid; ; ) {
    if (!odb.has(cur, true)) return null;
    const type = odb.typeOf(cur);
    if (type === "commit") return cur;
    if (type !== "tag") return null;
    cur = parseTag(odb.read(cur, "tag").data, cur).object;
  }
}

const onlyInGraph = (oid: Oid): GitError =>
  fatal(
    `You are attempting to fetch ${oid}, which is in the commit graph file but not in the object database.\n` +
      "This is probably due to repo corruption.\n" +
      "If you are attempting to repair this repo corruption by refetching the missing object, use 'git fetch --refetch' with the missing object.",
    "OBJECT_NOT_FOUND",
  );

/** What our refs, and those of repositories we borrow from, point at. */
function* localTips(repo: Repository): Generator<Oid> {
  for (const r of repo.refs.list()) if (r.oid !== null) yield r.oid;
  yield* alternateTips(repo);
}
