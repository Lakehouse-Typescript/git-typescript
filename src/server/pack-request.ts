import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { filterText, parseFilter, type FilterSpec } from "../revision/filter.js";
import { CommitQueue } from "../revision/graph.js";
import { listObjects } from "../revision/objects.js";
import { protectedConfig } from "../setup.js";
import { runPackObjects } from "../transport/pack-io.js";
import { PacketTrace, PacketWriter, pkt, sideband } from "../transport/pktline.js";
import { ExitError, fatal } from "../util/errors.js";
import { bin, EMPTY, isHex, unbin, type BStr } from "../util/bytes.js";
import { cutAtDepth, cutByRule, depthOf, INFINITE_DEPTH, type Boundary } from "./boundary.js";
import type { RefView } from "./ref-view.js";
import type { Wire } from "./wire.js";

const DAMAGED = "aborting due to possible repository corruption on the remote side.";

export class UploadSettings {
  readonly allowTip: boolean;
  readonly allowReachable: boolean;
  readonly allowAny: boolean;
  readonly allowFilter: boolean;
  readonly allowRefInWant: boolean;
  readonly allowSidebandAll: boolean;
  readonly packUris: boolean;
  /** Seconds between signs of life while the pack is prepared. */
  readonly keepAlive: number;
  readonly packHook: BStr | null;
  private readonly maxTreeDepth: number | null;
  constructor(readonly repo: Repository) {
    const { config } = repo;
    const any = config.bool("uploadpack.allowanysha1inwant");
    this.allowAny = any === true;
    this.allowTip = any ?? config.bool("uploadpack.allowtipsha1inwant") ?? false;
    this.allowReachable = any ?? config.bool("uploadpack.allowreachablesha1inwant") ?? false;
    this.allowFilter = config.bool("uploadpack.allowfilter") ?? false;
    this.allowRefInWant = config.bool("uploadpack.allowrefinwant") ?? false;
    this.allowSidebandAll = repo.ctx.envBool("GIT_TEST_SIDEBAND_ALL", false) || (config.bool("uploadpack.allowsidebandall") ?? false);
    this.packUris = config.get("uploadpack.blobpackfileuri") !== null;
    const alive = config.int("uploadpack.keepalive");
    this.keepAlive = alive === null ? 5 : alive === 0 ? 0 : alive;
    this.maxTreeDepth = config.get("uploadpackfilter.tree.maxdepth") === null ? null : config.int("uploadpackfilter.tree.maxdepth");
    this.packHook = protectedConfig(repo.ctx).get("uploadpack.packobjectshook");
  }

  private filterAllowed(name: BStr): boolean {
    const { config } = this.repo;
    const own = config.bool(`uploadpackfilter.${name}.allow`);
    if (own !== null) return own;
    if (name === "tree" && this.maxTreeDepth !== null) return true;
    return config.bool("uploadpackfilter.allow") ?? true;
  }
  /** Why a filter is refused, or null. */
  refusal(f: FilterSpec): BStr | null {
    const name = f.kind === "sparse" ? "sparse:oid" : f.kind === "type" ? "object:type" : f.kind;
    if (!this.filterAllowed(name)) return `filter '${name}' not supported`;
    if (f.kind === "tree") {
      const max = this.maxTreeDepth;
      if (max !== null && f.depth > max) return `tree filter allows max depth ${max}, but got ${f.depth}`;
    }
    for (const p of f.kind === "combine" ? f.parts : []) {
      const r = this.refusal(p);
      if (r) return r;
    }
    return null;
  }
}

/** What a client asks for in one fetch, gathered from protocol lines of any version. */
export class PackRequest {
  readonly wants = new Set<Oid>();
  readonly wantedRefs = new Map<BStr, Oid>();
  /** Objects both sides have, in the order they were named. */
  readonly common = new Set<Oid>();
  /** Those of them that did not follow from one before. */
  readonly news: Oid[] = [];
  /** Every `have` line, known here or not. */
  haves = 0;
  readonly clientShallow = new Set<Oid>();
  depth = 0;
  relative = false;
  private since: number | null = null;
  private readonly not: Oid[] = [];
  filter: FilterSpec | null = null;
  thin = false;
  ofsDelta = false;
  includeTag = false;
  noProgress = false;
  /** Largest sideband packet; 0 without sidebands. */
  band = 0;
  /** Everything after the acknowledgments travels in band 1. */
  sidebandAll = false;
  uriProtocols: BStr[] = [];
  /** Remotes the client gets missing objects from. */
  promisors = false;

  private boundary: Boundary | null = null;
  /** Haves and their parents, which the client must have too. */
  private readonly held = new Set<Oid>();
  private oldest = Infinity;

  constructor(
    readonly view: RefView,
    readonly settings: UploadSettings,
    readonly wire: Wire,
    readonly trace: PacketTrace,
  ) {}
  get repo(): Repository {
    return this.view.repo;
  }

  fail(msg: BStr): Error {
    return fatal(`git upload-pack: ${msg}`);
  }
  /** Tell the client too. */
  refuse(msg: BStr, shown = msg, code: "fatal" | "error" = "fatal"): Error {
    this.wire.write(unbin(pkt(`ERR ${msg}`)));
    if (code === "fatal") return fatal(shown);
    this.repo.ctx.error(shown);
    return new ExitError(128);
  }

  /** The object id `s` begins with. */
  oid(s: BStr): Oid | null {
    const n = this.repo.algo.hexsz;
    return s.length >= n && isHex(s.slice(0, n)) ? s.slice(0, n).toLowerCase() : null;
  }

  // ---- lines shared by all protocol versions

  take(line: BStr): boolean {
    let m: RegExpExecArray | null;
    if (line.startsWith("shallow ")) {
      const oid = this.oid(line.slice(8));
      if (!oid || line.length !== 8 + oid.length) throw fatal(`invalid shallow line: ${line}`);
      const type = this.repo.odb.typeOf(oid);
      if (type === null) return true;
      if (type !== "commit") throw fatal(`invalid shallow object ${oid}`);
      this.clientShallow.add(oid);
      return true;
    }
    if (line.startsWith("deepen ")) {
      const v = line.slice(7);
      const n = (m = /^\s*[+-]?\d+$/.exec(v)) ? Number(v) : NaN;
      if (!(n > 0)) throw fatal(`Invalid deepen: ${line}`);
      this.depth = Math.min(n, INFINITE_DEPTH);
      return true;
    }
    if (line.startsWith("deepen-since ")) {
      m = /^\s*(?:\+?|(-))(\d*)$/.exec(line.slice(13));
      const at = m ? Number(m[2]) : NaN;
      // A negative time counts from the far end, where the last one has a meaning of its own.
      if (!(at < 2 ** 64) || (m?.[1] && at === 1)) throw fatal(`Invalid deepen-since: ${line}`);
      this.since = m?.[1] && at ? 2 ** 64 - at : at;
      return true;
    }
    if (line.startsWith("deepen-not ")) {
      const name = line.slice(11);
      const at = this.expandRef(name);
      if (at === null) throw this.fail(`deepen-not is not a ref: ${line}`);
      this.not.push(at);
      return true;
    }
    return false;
  }
  private expandRef(name: BStr): Oid | null {
    const { refs } = this.repo;
    for (const f of ["", "refs/", "refs/tags/", "refs/heads/", "refs/remotes/"]) {
      const r = refs.exists(f + name) ? refs.resolve(f + name) : null;
      if (r?.oid) return this.repo.peelTo(r.oid, "commit") ?? r.oid;
    }
    return null;
  }

  setFilter(text: BStr): void {
    if (this.filter) throw fatal("multiple filter-specs cannot be combined");
    this.filter = parseFilter(text);
    const why = this.settings.refusal(this.filter);
    if (why) throw this.refuse(why);
  }

  want(oid: Oid): void {
    if (this.repo.odb.typeOf(oid) === null) throw this.refuse(`upload-pack: not our ref ${oid}`, `git upload-pack: not our ref ${oid}`);
    this.wants.add(oid);
  }

  /** Refuse wants that are neither advertised nor allowed some other way. */
  checkWants(tips: ReadonlySet<Oid>, stateless: boolean): void {
    if (this.settings.allowAny) return;
    let odd = [...this.wants].filter((w) => !tips.has(w));
    if (odd.length && this.settings.allowTip) {
      const all = new Set(this.repo.refs.list(this.view.base).map((r) => r.oid));
      odd = odd.filter((w) => !all.has(w));
    }
    if (odd.length && (this.settings.allowReachable || stateless)) {
      const left = new Set(odd);
      for (const o of listObjects(this.repo, { include: [...tips] })) {
        if (left.delete(o.oid) && !left.size) break;
      }
      odd = odd.filter((w) => left.has(w));
    }
    if (odd.length) throw this.refuse(`upload-pack: not our ref ${odd[0]}`, `git upload-pack: not our ref ${odd[0]}`, "error");
  }

  // ---- what the client has

  /** Whether we have the object too. */
  have(oid: Oid): boolean {
    this.haves++;
    const { odb } = this.repo;
    const type = odb.has(oid, true) ? odb.typeOf(oid) : null;
    if (type === null) return false;
    if (!this.heldAlready(oid)) this.news.push(oid);
    this.common.add(oid);
    if (type !== "commit") return true;
    const c = this.repo.node(oid);
    this.oldest = Math.min(this.oldest, c.date);
    this.held.add(oid);
    if (!this.clientShallow.has(oid) || !this.boundary) for (const p of c.parents) this.held.add(p);
    return true;
  }
  heldAlready(oid: Oid): boolean {
    return this.held.has(oid) || this.common.has(oid);
  }

  private readonly based = new Set<Oid>();
  /** Every want builds on something the client has, so more haves would gain little. */
  satisfied(): boolean {
    if (!this.common.size) return false;
    for (const w of [...this.wants, ...this.uncovered]) {
      if (this.based.has(w)) continue;
      const c = this.repo.peelTo(w, "commit");
      if (c !== null && !this.reachesHeld(c)) return false;
      this.based.add(w);
    }
    return true;
  }
  /** Does not look below commits that are older than all that the client named. */
  private reachesHeld(from: Oid): boolean {
    if (this.held.has(from)) return true;
    const seen = new Set<Oid>([from]);
    const q = new CommitQueue();
    q.push(this.repo.node(from));
    const ends = this.boundary ? new Set(this.boundary.cut) : this.clientShallow;
    for (let c = q.pop(); c; c = q.pop()) {
      if (ends.has(c.oid)) continue;
      for (const p of c.parents) {
        if (seen.has(p)) continue;
        if (this.held.has(p)) return true;
        seen.add(p);
        const n = this.repo.tryNode(p);
        if (n && n.date >= this.oldest) q.push(n);
      }
    }
    return false;
  }

  // ---- shallow history

  /** Shallow commits of the client that get their parents now, and those parents. */
  private opened: Oid[] = [];
  private uncovered: Oid[] = [];

  /** For the traces: by date, and by how many refs. */
  get limits(): { since: boolean; not: number } {
    return { since: this.since !== null, not: this.not.length };
  }
  get deepens(): boolean {
    return this.depth > 0 || this.since !== null || this.not.length > 0;
  }

  /** Lines that tell the client where its history will end. */
  shallowLines(always = false): BStr[] {
    const { repo } = this;
    if (this.deepens) {
      if (this.depth > 0 && (this.since !== null || this.not.length)) throw this.fail("deepen and deepen-since (or deepen-not) cannot be used together");
      const heads = [...this.wants].map((w) => repo.peelTo(w, "commit")).filter((c) => c !== null);
      if (!this.depth) this.boundary = cutByRule(repo, heads, this.since, this.not);
      else if (!this.relative) this.boundary = cutAtDepth(repo, heads, this.depth);
      else {
        const at = depthOf(repo, heads, this.clientShallow);
        this.boundary = at ? cutAtDepth(repo, heads, Math.min(at + this.depth, INFINITE_DEPTH)) : { cut: [], inside: new Set() };
      }
    } else if (always && repo.shallow.size) {
      const heads = [...this.wants].map((w) => repo.peelTo(w, "commit")).filter((c) => c !== null);
      this.boundary = { cut: cutAtDepth(repo, heads, INFINITE_DEPTH).cut, inside: new Set() };
    }
    if (!this.boundary) return [];
    const { cut, inside } = this.boundary;
    this.opened = [...this.clientShallow].filter((c) => inside.has(c));
    this.uncovered = this.opened.flatMap((c) => repo.commit(c).parents);
    return [...cut.filter((c) => !this.clientShallow.has(c)).map((c) => `shallow ${c}`), ...this.opened.map((c) => `unshallow ${c}`)];
  }

  // ---- the pack

  /** Run pack-objects and pass on what it writes, in sidebands when the client knows them. */
  async sendPack(): Promise<void> {
    const { repo, wire, settings } = this;
    const { ctx } = repo;
    const args = this.packArguments();
    const uris = args.some((a) => a.startsWith("--uri-protocol="));
    const send = (band: number, data: Uint8Array): Promise<void> => {
      if (this.band) wire.write(sideband(band, data, this.band, this.trace));
      else if (band === 1) wire.write(data);
      else ctx.stderr.write(data);
      return wire.flush();
    };
    // A list of URIs comes before the pack itself, one per line.
    let head: BStr | null = uris ? "" : null;
    if (this.sections && !uris) this.section("packfile");
    const status = await runPackObjects(repo, args, this.packInput(), {
      hook: settings.packHook,
      keepAlive: this.band ? settings.keepAlive : 0,
      idle: () => send(1, EMPTY),
      stdout: (data) => {
        if (head !== null) {
          head += bin(data);
          const at = packStart(head);
          if (at < 0) return Promise.resolve();
          const list = head.slice(0, at).split("\n").slice(0, -1);
          if (list.length) {
            this.section("packfile-uris", list);
            this.delimit();
          }
          this.section("packfile");
          data = unbin(head.slice(at));
          head = null;
        }
        return send(1, data);
      },
      stderr: (data) => send(2, data),
    });
    if (status !== 0) {
      ctx.error("git upload-pack: git-pack-objects died with error.");
      await send(3, unbin(DAMAGED));
      throw this.fail(DAMAGED);
    }
    if (this.band) wire.write(new PacketWriter(this.trace).flush().take());
    await wire.flush();
  }

  private packArguments(): BStr[] {
    const args = this.shallowed().length ? ["--shallow-file", "", "pack-objects", "--revs", "--stdout"] : ["pack-objects", "--revs", "--stdout"];
    if (this.thin) args.push("--thin");
    if (args[0] !== "pack-objects") args.push("--shallow");
    if (this.ofsDelta) args.push("--delta-base-offset");
    if (this.includeTag) args.push("--include-tag");
    if (this.promisors) args.push("--missing=allow-promisor");
    args.push(this.noProgress ? "--quiet" : "--progress");
    if (this.filter) args.push(`--filter=${filterText(this.filter)}`);
    if (this.sidebandAll) for (const p of this.uriProtocols) args.push(`--uri-protocol=${p}`);
    return args;
  }
  private shallowed(): Oid[] {
    return [...new Set([...this.repo.shallow, ...(this.boundary?.cut ?? []), ...this.clientShallow])];
  }
  private packInput(): BStr {
    const lines = [...this.shallowed().map((s) => `--shallow ${s}`), ...this.wants, ...this.uncovered, "--not", ...this.common, ...this.opened];
    return lines.join("\n") + "\n\n";
  }

  // ---- sections of protocol 2

  sections = false;
  private put(f: (w: PacketWriter) => void): void {
    const w = new PacketWriter(this.trace);
    f(w);
    this.wire.write(w.take());
  }
  section(name: BStr, lines: readonly BStr[] = []): void {
    const lead = this.sidebandAll ? "\x01" : "";
    this.put((w) => {
      w.line(`${lead}${name}\n`);
      for (const l of lines) w.line(`${lead}${l}\n`);
    });
  }
  /** Lines of the open section that carry no newline. */
  bare(lines: readonly BStr[]): void {
    const lead = this.sidebandAll ? "\x01" : "";
    this.put((w) => {
      for (const l of lines) w.line(lead + l);
    });
  }
  delimit(): void {
    this.put((w) => w.mark("delim"));
  }
}

/** Where the pack begins after lines of `<hash> <uri>`; -1 while undecided. */
function packStart(s: BStr): number {
  for (let at = 0; ; ) {
    if (s.startsWith("PACK", at)) return at;
    at = s.indexOf("\n", at) + 1;
    if (at === 0) return -1;
  }
}
