import type { Oid } from "../objects/hash.js";
import { isAncestor } from "../revision/graph.js";
import { filterText } from "../revision/filter.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { introduce } from "./capability.js";
import { FIRST_WINDOW, growWindow, MAX_IN_VAIN, skipRest } from "./fetch-classic.js";
import type { FetchSession } from "./fetch-common.js";
import type { Negotiator } from "./negotiate.js";
import type { PackAddress } from "./pack-uris.js";
import { hungUp, PacketWriter, type PacketReader } from "./pktline.js";
import { acceptPromisors, automaticFilter } from "./promisor-accept.js";
import type { RemoteRef } from "./remote-refs.js";
import { readShallowLines, refuseShallow, ShallowChange } from "./shallow.js";
import { demultiplex, RemoteText } from "./sideband.js";

/** Fetching with protocol version 2: every request stands alone. */

export async function fetchV2(s: FetchSession, wants: readonly RemoteRef[]): Promise<void> {
  const { repo } = s;
  const { trace } = repo.ctx;
  const { caps } = s.greeting;
  if (!caps.has("fetch")) throw fatal("server doesn't support 'fetch'", "UNSUPPORTED");
  const promisors = caps.get("promisor-remote");
  const accepted = promisors === null ? [] : acceptPromisors(repo, promisors, s.advertised.length > 0);
  if (s.filter === "auto") {
    const all = automaticFilter(repo.ctx, accepted);
    s.filter = all ? filterText(all) : undefined;
  }
  const n = s.negotiator(repo, s.advertised);
  const common = new Set<Oid>();
  const talk = new Requests(s, wants, n, common);
  trace.enter("fetch-pack", "negotiation_v2");
  let round = 0;
  for (let ready = false; !ready; ) {
    trace.enter("negotiation_v2", "round", String(++round));
    ready = await talk.send();
    if (!ready) ready = await readAcknowledgements(s, n, common, talk);
    trace.leave("negotiation_v2", "round", String(round));
  }
  trace.leave("fetch-pack", "negotiation_v2");
  trace.data("negotiation_v2", "total_rounds", round);
  await readAnswer(s, wants);
}

class Requests {
  private window = FIRST_WINDOW;
  inVain = 0;
  private readonly included: readonly Oid[];

  constructor(
    private readonly s: FetchSession,
    private readonly wants: readonly RemoteRef[],
    private readonly n: Negotiator,
    private readonly common: ReadonlySet<Oid>,
  ) {
    this.included = s.includedCommits();
  }

  /** One request; whether it asks for the pack without further ado. */
  async send(): Promise<boolean> {
    const { s } = this;
    const { o, repo, greeting, channel } = s;
    const { caps } = greeting;
    const { config } = repo;
    const w = new PacketWriter(channel.reader.trace);
    writeCommand(s, w);
    if (o.thin) w.line("thin-pack");
    if (!o.progress && !repo.ctx.onProgress) w.line("no-progress");
    if (o.includeTag) w.line("include-tag");
    if (config.bool("repack.usedeltabaseoffset", true)) w.line("ofs-delta");
    if (caps.lists("fetch", "sideband-all")) {
      w.line("sideband-all");
      s.voice ??= new RemoteText(repo.ctx, config, o.masked, o.progress);
    }
    const shallow = caps.lists("fetch", "shallow");
    if (shallow) {
      for (const c of repo.shallow) w.line(`shallow ${c}`);
      if (o.depth) w.line(`deepen ${o.depth}`);
      if (s.since !== null) w.line(`deepen-since ${s.since}`);
      for (const x of o.not ?? []) w.line(`deepen-not ${x}`);
      if (o.deepenRelative) w.line("deepen-relative\n");
    } else if (repo.shallow.size || s.deepen) throw fatal("Server does not support shallow requests", "UNSUPPORTED");
    const filter = s.filter !== undefined && caps.lists("fetch", "filter");
    if (filter) w.line(`filter ${s.filter}`);
    else if (s.filter !== undefined) repo.ctx.warning("filtering not recognized by server, ignoring");
    repo.ctx.trace.data("fetch", filter ? "filter/effective" : "filter/none", filter ? s.filter! : "");
    const protocols = (config.get("fetch.uriprotocols") ?? "").split(",").filter((p) => p === "http" || p === "https").join(",");
    if (protocols !== "" && caps.lists("fetch", "packfile-uris")) w.line(`packfile-uris ${protocols}`);
    const byName = caps.lists("fetch", "ref-in-want");
    for (const r of this.wants) {
      const name = byName && !/^[0-9a-f]{40,64}$/.test(r.name) ? r.name : null;
      if (this.window === FIRST_WINDOW) s.say(`want ${name ?? r.oid} (${r.name})`);
      w.line(name === null ? `want ${r.oid}\n` : `want-ref ${name}\n`);
    }
    const done = this.haves(w);
    await channel.send(w.flush().take());
    channel.reader.voice = s.voice;
    return done;
  }

  private haves(w: PacketWriter): boolean {
    const { common, s } = this;
    for (const oid of common) w.line(`have ${oid}\n`);
    const included = this.included.filter((x) => !common.has(x));
    for (const oid of included) w.line(`have ${oid}\n`);
    let added = 0;
    while (added < this.window) {
      const oid = this.n.next();
      if (oid === null) break;
      if (included.includes(oid) || common.has(oid)) continue;
      w.line(`have ${oid}\n`);
      added++;
    }
    this.window = growWindow(this.window, true);
    this.inVain += added;
    const { trace } = s.repo.ctx;
    trace.data("negotiation_v2", "haves_added", added);
    trace.data("negotiation_v2", "in_vain", this.inVain);
    const done = added === 0 || (common.size > 0 && this.inVain >= MAX_IN_VAIN);
    if (done) w.line("done\n");
    return done;
  }
}

/** The lines that every command starts with, up to the delimiter. */
export function writeCommand(s: FetchSession, w: PacketWriter): void {
  const { greeting, o } = s;
  w.line("command=fetch");
  for (const c of introduce(s.repo, greeting)) w.line(c);
  for (const x of o.serverOptions ?? []) w.line(`server-option=${x}`);
  const format = greeting.caps.get("object-format");
  if (greeting.algo !== s.repo.algo) throw fatal(`mismatched algorithms: client ${s.repo.algo.name}; server ${greeting.algo.name}`, "PROTOCOL_ERROR");
  if (format !== null) w.line(`object-format=${format}`);
  w.mark("delim");
}

/** The next line or marker of an answer that has not ended yet. */
async function nextLine(reader: PacketReader): Promise<{ text: BStr | null; mark: string | null }> {
  const l = await reader.line();
  if (l.mark === "eof" || l.mark === "end") throw hungUp();
  return l;
}

/** Read one answer to our commits; whether the pack comes with it. */
async function readAcknowledgements(s: FetchSession, n: Negotiator, common: Set<Oid>, talk: { inVain: number }): Promise<boolean> {
  const { reader } = s.channel;
  const head = await nextLine(reader);
  if (head.text !== "acknowledgments") throw fatal(head.text === null ? "expected 'acknowledgments'" : `expected 'acknowledgments', received '${head.text}'`, "PROTOCOL_ERROR");
  let ready = false;
  for (;;) {
    const l = await nextLine(reader);
    if (l.text === null) {
      if (l.mark !== "flush" && l.mark !== "delim") throw fatal("error processing acks: 4", "PROTOCOL_ERROR");
      if (ready && l.mark !== "delim") throw fatal("expected packfile to be sent after 'ready'", "PROTOCOL_ERROR");
      if (!ready && l.mark !== "flush") throw fatal("expected no other sections to be sent after no 'ready'", "PROTOCOL_ERROR");
      return ready;
    }
    const m = /^ACK ([0-9a-f]+)$/.exec(l.text);
    if (l.text === "ready") ready = true;
    else if (m && m[1]!.length === s.repo.algo.hexsz) {
      const c = s.repo.tryNode(m[1]!);
      if (c) n.acknowledged(c);
      common.add(m[1]!);
      talk.inVain = 0;
    } else if (l.text !== "NAK" && !m) throw fatal(`unexpected acknowledgment line: '${l.text}'`, "PROTOCOL_ERROR");
  }
}

/** The sections from the end of the negotiation to the pack. */
async function readAnswer(s: FetchSession, wants: readonly RemoteRef[]): Promise<void> {
  const { reader } = s.channel;
  const { repo, o } = s;
  const elsewhere: PackAddress[] = [];
  const next = async (): Promise<BStr | null> => (await nextLine(reader)).text;
  const section = async (mark: string): Promise<BStr | null> => {
    if (mark !== "delim") throw fatal("expected DELIM", "PROTOCOL_ERROR");
    return next();
  };
  let title = s.channel.stateless && (await reader.peek()) === null ? null : await next();
  if (title === "shallow-info") {
    const lines = await readShallowLines(reader);
    if (s.deepen) s.shallow = ShallowChange.begin(repo, lines);
    else {
      s.serverShallow = lines.shallow;
      if (lines.shallow.length) refuseShallow(s.o);
    }
    title = await section(lines.mark);
  }
  if (title === "wanted-refs") {
    const byName = new Map(wants.map((r) => [r.name, r]));
    for (;;) {
      const l = await nextLine(reader);
      if (l.text === null) {
        title = await section(l.mark!);
        break;
      }
      const m = /^([0-9a-f]+) (.*)$/s.exec(l.text);
      if (!m || m[1]!.length !== repo.algo.hexsz) throw fatal(`expected wanted-ref, got '${l.text}'`, "PROTOCOL_ERROR");
      const r = byName.get(m[2]!);
      if (!r) throw fatal(`unexpected wanted-ref: '${l.text}'`, "PROTOCOL_ERROR");
      r.oid = m[1]!;
    }
  }
  if (title === "packfile-uris") {
    const { trace } = reader;
    reader.trace = trace?.redacting() ?? null;
    for (;;) {
      const l = await nextLine(reader);
      if (l.text === null) {
        reader.trace = trace;
        title = await section(l.mark!);
        break;
      }
      const m = /^([0-9a-f]+) (.*)$/s.exec(l.text);
      if (!m || m[1]!.length !== repo.algo.hexsz) throw fatal(`expected '<hash> <uri>', got: ${l.text}`, "PROTOCOL_ERROR");
      elsewhere.push({ checksum: m[1]!, url: m[2]! });
    }
  }
  if (title !== "packfile") throw fatal(title === null ? "expected 'packfile'" : `expected 'packfile', received '${title}'`, "PROTOCOL_ERROR");
  s.scattered = elsewhere.length > 0;
  const bands = demultiplex(repo.ctx, reader, s.voice ?? new RemoteText(repo.ctx, repo.config, o.masked, o.progress), "fetch-pack");
  await s.receive(bands, () => bands.failed);
  await skipRest(bands);
  if (elsewhere.length) await (await import("./pack-uris.js")).fetchPackUris(s, elsewhere);
  s.checkModules();
}

/** Only find out which of the commits below `tips` are at the other end as well. */
export async function findCommon(s: FetchSession, tips: readonly Oid[]): Promise<Oid[]> {
  const { repo, channel, o } = s;
  const { trace } = repo.ctx;
  const n = s.negotiator(repo, []);
  const common = new Set<Oid>();
  const talk = { inVain: 0 };
  let window = FIRST_WINDOW;
  let rounds = 0;
  trace.enter("fetch-pack", "negotiate_using_fetch");
  for (let last = false; !last; rounds++) {
    const w = new PacketWriter(channel.reader.trace);
    writeCommand(s, w);
    w.line("wait-for-done");
    if (rounds === 0) {
      for (const oid of o.include ?? []) {
        w.line(`have ${oid}\n`);
        if (repo.odb.typeOf(oid) !== "commit") repo.ctx.error(`Object ${oid} not a commit`);
      }
    }
    let added = 0;
    while (added < window) {
      const oid = n.next();
      if (oid === null) break;
      if (o.include?.includes(oid)) continue;
      w.line(`have ${oid}\n`);
      added++;
    }
    window = growWindow(window, true);
    talk.inVain += added;
    last = added === 0 || (common.size > 0 && talk.inVain >= MAX_IN_VAIN);
    await channel.send(w.flush().take());
    await readAcknowledgements(s, n, common, talk);
    last ||= common.size > 0 && tips.every((t) => [...common].some((c) => isAncestor(repo, c, t)));
  }
  trace.leave("fetch-pack", "negotiate_using_fetch");
  trace.data("negotiate_using_fetch", "total_rounds", rounds);
  return [...common].sort();
}
