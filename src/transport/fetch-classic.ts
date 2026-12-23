import type { Oid } from "../objects/hash.js";
import { bin, concat, EMPTY, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { ByteSource } from "../platform/types.js";
import { introduce } from "./capability.js";
import type { FetchSession } from "./fetch-common.js";
import type { Negotiator } from "./negotiate.js";
import { hungUp, PacketWriter } from "./pktline.js";
import type { RemoteRef } from "./remote-refs.js";
import { readShallowLines, ShallowChange } from "./shallow.js";
import { demultiplex, RemoteText } from "./sideband.js";

/** Fetching with protocol versions 0 and 1. */

/** Give up after this many commits in a row that the server does not have. */
export const MAX_IN_VAIN = 256;
export const FIRST_WINDOW = 16;
/** Requests that repeat everything grow slower from here on. */
const LARGE = 16384;

/** How many commits a window holds that started after `count` of them. */
export function growWindow(count: number, stateless: boolean): number {
  if (stateless) return count < LARGE ? count * 2 : Math.floor((count * 11) / 10);
  return count < 2 * FIRST_WINDOW ? count * 2 : count + 2 * FIRST_WINDOW;
}

/** What the server can do, as far as it matters here. */
interface Abilities {
  /** Words of the first `want` line. */
  words: BStr[];
  /** Kind of acknowledgements. */
  acks: "single" | "multi" | "detailed";
  noDone: boolean;
  sideband: boolean;
  filter: boolean;
}

export function agreeOnAbilities(s: FetchSession): Abilities {
  const { o, channel, repo } = s;
  const { caps, algo } = s.greeting;
  const sayHas = (name: BStr): boolean => {
    if (!caps.has(name)) return false;
    s.say(`Server supports ${name}`);
    return true;
  };
  const lacks = (what: string): Error => fatal(`Server does not support ${what}`, "UNSUPPORTED");
  const agent = caps.get("agent");
  if (agent !== null) s.say(`Server version is ${agent}`);
  const words: BStr[] = [];
  if (!sayHas("shallow") && (repo.shallow.size || s.deepen)) throw lacks("shallow clients");
  let acks: Abilities["acks"] = "single";
  let noDone = false;
  if (sayHas("multi_ack_detailed")) {
    acks = "detailed";
    words.push("multi_ack_detailed");
    if (sayHas("no-done") && channel.stateless) {
      noDone = true;
      words.push("no-done");
    }
  } else if (sayHas("multi_ack")) {
    acks = "multi";
    words.push("multi_ack");
  }
  const band = sayHas("side-band-64k") ? "side-band-64k" : sayHas("side-band") ? "side-band" : null;
  if (band !== null) words.push(band);
  sayHas("allow-tip-sha1-in-want");
  sayHas("allow-reachable-sha1-in-want");
  if (o.deepenRelative) words.push("deepen-relative");
  if (sayHas("thin-pack") && o.thin) words.push("thin-pack");
  if (sayHas("no-progress") && !o.progress && !repo.ctx.onProgress) words.push("no-progress");
  if (sayHas("include-tag") && o.includeTag) words.push("include-tag");
  const deltas = repo.config.bool("repack.usedeltabaseoffset", true);
  if (sayHas("ofs-delta") && deltas) words.push("ofs-delta");
  let filter = sayHas("filter");
  if (o.filter !== undefined && !filter) repo.ctx.warning("filtering not recognized by server, ignoring");
  if (o.filter === undefined) filter = false;
  if (sayHas("deepen-since")) words.push("deepen-since");
  else if (o.since !== undefined) throw lacks("--shallow-since");
  if (sayHas("deepen-not")) words.push("deepen-not");
  else if (o.not?.length) throw lacks("--shallow-exclude");
  if (!sayHas("deepen-relative") && o.deepenRelative) throw lacks("--deepen");
  if (algo !== repo.algo) throw fatal(`mismatched algorithms: client ${repo.algo.name}; server ${algo.name}`, "PROTOCOL_ERROR");
  words.push(...introduce(repo, s.greeting));
  if (filter) words.push("filter");
  return { words, acks, noDone, sideband: band !== null, filter };
}

type Ack = { oid: Oid; kind: "final" | "continue" | "common" | "ready" };
/** Numbers that verbose output has for the kinds of acknowledgements. */
const ACK_CODE = { final: 1, continue: 2, common: 3, ready: 4 };

export async function fetchClassic(s: FetchSession, wants: readonly RemoteRef[], can: Abilities): Promise<void> {
  const talk = new Conversation(s, wants, can);
  await talk.open();
  const negotiator = s.negotiator(s.view, s.advertised);
  const common = await talk.negotiate(negotiator);
  if (!common && !s.o.keep) s.repo.ctx.warning("no common commits");
  const { reader } = s.channel;
  if (!can.sideband) {
    await s.receive(reader.rest(), () => false);
    return;
  }
  const { repo, o } = s;
  const show = new RemoteText(repo.ctx, repo.config, o.masked, o.progress);
  const bands = demultiplex(repo.ctx, reader, show, "fetch-pack");
  await s.receive(bands, () => bands.failed);
  await skipRest(bands);
}

export async function skipRest(source: ByteSource): Promise<void> {
  while ((await source.read()) !== null);
}

/** Works out with the server which commits both sides have. */
class Conversation {
  private readonly w: PacketWriter;
  /** What every request of a stateless conversation starts with. */
  private preamble: Uint8Array = EMPTY;
  private readonly stateless: boolean;
  /** Windows whose answer has not been read. */
  private waiting = 0;
  private known: boolean;
  private inVain = 0;
  private ready = false;
  /** The server has said its last word before the pack. */
  private settled = false;
  /** A server without multi_ack names one common commit and then falls silent. */
  private readonly terse: boolean;

  constructor(
    private readonly s: FetchSession,
    private readonly wants: readonly RemoteRef[],
    private readonly can: Abilities,
  ) {
    this.stateless = s.channel.stateless;
    this.w = new PacketWriter(s.channel.reader.trace);
    this.terse = can.acks === "single";
    this.known = false;
    if (this.stateless && can.acks !== "detailed") throw fatal("--stateless-rpc requires multi_ack_detailed", "UNSUPPORTED");
  }

  private async send(): Promise<void> {
    const data = this.w.take();
    await this.s.channel.send(this.stateless ? concat([this.preamble, data]) : data);
  }

  /** Say what we want, and hear where our history will end from now on. */
  async open(): Promise<void> {
    const { s, w, can } = this;
    const { o, repo } = s;
    const said = new Set<Oid>();
    for (const r of this.wants) {
      if (this.stateless && said.has(r.oid)) continue;
      s.say(`want ${r.oid} (${r.name})`);
      w.line(said.size === 0 ? `want ${r.oid} ${can.words.join(" ")}\n` : `want ${r.oid}\n`);
      said.add(r.oid);
    }
    for (const c of repo.shallow) w.line(`shallow ${c}`);
    if (o.depth) w.line(`deepen ${o.depth}`);
    if (s.since !== null) w.line(`deepen-since ${s.since}`);
    for (const n of o.not ?? []) w.line(`deepen-not ${n}`);
    if (can.filter) w.line(`filter ${o.filter}`);
    repo.ctx.trace.data("fetch", can.filter ? "filter/effective" : "filter/none", can.filter ? o.filter! : "");
    w.flush();
    if (this.stateless) this.preamble = w.take();
    if (!s.deepen) {
      if (!this.stateless) await this.send();
      return;
    }
    await this.send();
    const lines = await readShallowLines(s.channel.reader);
    s.shallow = ShallowChange.begin(repo, lines);
  }

  /** Exchange commits until enough is known; whether anything is common. */
  async negotiate(n: Negotiator): Promise<boolean> {
    const { s, w } = this;
    const { trace } = s.repo.ctx;
    trace.enter("fetch-pack", "negotiation_v0_v1");
    let count = 0;
    let window = FIRST_WINDOW;
    let rounds = 0;
    let counted = 0;
    const included = new Set(s.o.include ?? []);
    s.includedCommits();
    for (const oid of included) {
      this.mention(oid);
      count++;
    }
    for (let oid = n.next(); oid !== null; oid = n.next()) {
      if (included.has(oid)) continue;
      this.mention(oid);
      this.inVain++;
      if (++count < window) continue;
      trace.enter("negotiation_v0_v1", "round", String(++rounds));
      trace.data("negotiation_v0_v1", "haves_added", count - counted);
      trace.data("negotiation_v0_v1", "in_vain", this.inVain);
      counted = count;
      w.flush();
      await this.send();
      this.waiting++;
      window = growWindow(count, this.stateless);
      // Stay one window ahead of the server where that is possible.
      if (!this.stateless && this.waiting === 1) continue;
      await this.readAnswer(n);
      trace.leave("negotiation_v0_v1", "round", String(rounds));
      if (this.settled || this.ready) break;
      if (this.known && this.inVain > MAX_IN_VAIN) {
        s.say("giving up");
        break;
      }
    }
    if (!this.ready || !this.can.noDone) {
      w.line("done\n");
      await this.send();
    }
    s.say("done");
    await this.readFinal();
    trace.leave("fetch-pack", "negotiation_v0_v1");
    trace.data("negotiation_v0_v1", "total_rounds", rounds);
    return this.known || count === 0;
  }

  private mention(oid: Oid): void {
    this.w.line(`have ${oid}\n`);
    this.s.say(`have ${oid}`);
  }

  private async ack(): Promise<Ack | null> {
    const l = await this.s.channel.reader.line();
    if (l.mark === "eof") throw hungUp();
    if (l.text === null) throw fatal("git fetch-pack: expected ACK/NAK, got a flush packet", "PROTOCOL_ERROR");
    if (l.text === "NAK") return null;
    const m = /^ACK ([0-9a-f]+)(?: (continue|common|ready))?$/.exec(l.text);
    if (!m || m[1]!.length !== this.s.repo.algo.hexsz) throw fatal(`git fetch-pack: expected ACK/NAK, got '${l.text}'`, "PROTOCOL_ERROR");
    return { oid: m[1]!, kind: (m[2] as Ack["kind"] | undefined) ?? "final" };
  }

  /** The answer to one window. */
  private async readAnswer(n: Negotiator): Promise<void> {
    const { s } = this;
    if (this.stateless && s.deepen) await readShallowLines(s.channel.reader);
    this.waiting--;
    for (let a = await this.ack(); a; a = await this.ack()) {
      s.say(`got ack ${ACK_CODE[a.kind]} ${a.oid}`);
      this.known = true;
      if (a.kind === "final") {
        this.settled = true;
        return;
      }
      const c = s.view.tryNode(a.oid);
      if (!c) throw fatal(`invalid commit ${a.oid}`, "PROTOCOL_ERROR");
      const old = n.acknowledged(c);
      if (!this.stateless) this.inVain = 0;
      else if (a.kind === "common" && !old) {
        // A server without a memory has to be told again.
        this.w.line(`have ${a.oid}\n`);
        this.preamble = concat([this.preamble, this.w.take()]);
        this.inVain = 0;
      }
      if (a.kind === "ready") this.ready = true;
    }
  }

  /** What comes between "done" and the pack. */
  private async readFinal(): Promise<void> {
    const { s, terse } = this;
    if (this.stateless && s.deepen && !(this.ready && this.can.noDone)) await readShallowLines(s.channel.reader);
    if (this.settled && terse) return this.skipAcks();
    let naks = this.waiting + 1;
    while (naks > 0 || (this.known && !terse)) {
      const a = await this.ack();
      if (!a) {
        naks--;
        continue;
      }
      s.say(`got ack (${ACK_CODE[a.kind]}) ${a.oid}`);
      this.known = true;
      if (a.kind === "final") return terse ? this.skipAcks() : undefined;
    }
  }

  /** Some servers repeat themselves. The pack cannot start like this, because its packets begin with a band number. */
  private async skipAcks(): Promise<void> {
    if (!this.can.sideband) return;
    const { reader } = this.s.channel;
    for (let p = await reader.peek(); p !== null && typeof p !== "string" && /^(ACK |NAK)/.test(bin(p, 0, 4)); p = await reader.peek()) await reader.read();
  }
}
