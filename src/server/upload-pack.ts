import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { PacketReader, PacketTrace, PacketWriter } from "../transport/pktline.js";
import type { BStr } from "../util/bytes.js";
import { hungUp } from "../transport/pktline.js";
import { PackRequest, UploadSettings } from "./pack-request.js";
import { identityCaps } from "./protocol.js";
import { RefView } from "./ref-view.js";
import { serve } from "./serve.js";
import type { Wire } from "./wire.js";

export interface ServeOptions {
  /** Protocol version, as agreed on by other means. */
  version?: 0 | 1 | 2;
  /** One request and its answer per connection, as over HTTP. */
  stateless?: boolean;
  /** Only announce refs and capabilities. */
  advertiseOnly?: boolean;
}

/** Serve one fetch: the far end of `git fetch` and `git clone`. */
export async function uploadPack(repo: Repository, wire: Wire, o: ServeOptions = {}): Promise<void> {
  const version = o.version ?? 0;
  repo.seeStored();
  repo.ctx.trace.data("transfer", "negotiated-version", version);
  try {
    if (version === 2) await serve(repo, wire, o);
    else await classic(repo, wire, version, o);
  } finally {
    await wire.flush();
  }
}

const FEATURES = "multi_ack thin-pack side-band side-band-64k ofs-delta shallow deepen-since deepen-not deepen-relative no-progress include-tag multi_ack_detailed";

async function classic(repo: Repository, wire: Wire, version: 0 | 1, o: ServeOptions): Promise<void> {
  const trace = new PacketTrace(repo.ctx, "upload-pack");
  const view = new RefView(repo, "uploadpack");
  const settings = new UploadSettings(repo);
  const refs = advertised(view);
  if (o.advertiseOnly || !o.stateless) {
    const w = new PacketWriter(trace);
    if (version === 1) w.line("version 1\n");
    announce(w, view, settings, refs, !!o.stateless || !!o.advertiseOnly);
    wire.write(w.take());
    await wire.flush();
  }
  if (o.advertiseOnly) return;

  const reader = new PacketReader(wire.source, trace);
  const req = new PackRequest(view, settings, wire, trace);
  const s = new Session(req, reader, !!o.stateless);
  if (!(await s.readWants())) return;
  req.checkWants(new Set(refs.map((r) => r.oid)), !!o.stateless);
  s.sendShallow();
  if (await s.negotiate()) await req.sendPack();
}

interface Advertised {
  name: BStr;
  oid: Oid;
  peeled: Oid | null;
}

function advertised(view: RefView): Advertised[] {
  const { repo } = view;
  const out: Advertised[] = [];
  const head = view.head();
  if (head.oid && !view.hidden("HEAD", view.base + "HEAD")) out.push({ name: "HEAD", oid: head.oid, peeled: null });
  for (const r of view.list()) out.push({ name: r.name, oid: r.oid, peeled: r.peeled === undefined ? repo.peelTag(r.oid) : r.peeled });
  return out;
}

function announce(w: PacketWriter, view: RefView, settings: UploadSettings, refs: Advertised[], stateless: boolean): void {
  const { repo } = view;
  const id = identityCaps(repo);
  const head = view.head();
  const caps = [
    FEATURES,
    settings.allowTip && "allow-tip-sha1-in-want",
    settings.allowReachable && "allow-reachable-sha1-in-want",
    stateless && "no-done",
    head.oid && head.target !== null && `symref=HEAD:${head.target}`,
    settings.allowFilter && "filter",
    id.session,
    `object-format=${repo.algo.name}`,
    id.agent,
  ].filter((c) => c);
  let extra = "\0" + caps.join(" ");
  for (const r of refs) {
    w.line(`${r.oid} ${r.name}${extra}\n`);
    extra = "";
    if (r.peeled) w.line(`${r.peeled} ${r.name}^{}\n`);
  }
  if (extra) w.line(`${repo.algo.nullOid} capabilities^{}${extra}\n`);
  for (const s of repo.shallow) w.line(`shallow ${s}\n`);
  w.flush();
}

/** One conversation in protocol 0 or 1. */
class Session {
  private ackMode: "single" | "continue" | "detailed" = "single";
  private noDone = false;
  constructor(
    private readonly req: PackRequest,
    private readonly reader: PacketReader,
    private readonly stateless: boolean,
  ) {}

  /** False when the client wants nothing. */
  async readWants(): Promise<boolean> {
    const { req } = this;
    let filterCap = false;
    let any = false;
    for (;;) {
      const { text, mark } = await this.reader.line();
      if (mark === "eof") throw hungUp();
      if (text === null) break;
      if (req.take(text)) continue;
      if (text.startsWith("filter ")) {
        if (!filterCap) throw req.fail("filtering capability not negotiated");
        req.setFilter(text.slice(7));
        continue;
      }
      const oid = text.startsWith("want ") ? req.oid(text.slice(5)) : null;
      if (!oid) throw req.fail(`protocol error, expected to get object ID, not '${text}'`);
      const features = text.slice(5 + oid.length).split(" ");
      this.enable(features);
      if (features.includes("filter")) filterCap = req.settings.allowFilter;
      req.want(oid);
      any = true;
    }
    return any;
  }

  private enable(features: readonly BStr[]): void {
    const { req } = this;
    const on = (f: BStr): boolean => features.includes(f);
    if (on("deepen-relative")) req.relative = true;
    if (on("multi_ack_detailed")) this.ackMode = "detailed";
    else if (on("multi_ack")) this.ackMode = "continue";
    if (on("no-done")) this.noDone = true;
    if (on("thin-pack")) req.thin = true;
    if (on("ofs-delta")) req.ofsDelta = true;
    if (on("side-band-64k")) req.band = 65520;
    else if (on("side-band")) req.band = 1000;
    if (on("no-progress")) req.noProgress = true;
    if (on("include-tag")) req.includeTag = true;
    const sid = features.find((f) => f.startsWith("session-id="));
    if (sid) req.repo.ctx.trace.data("transfer", "client-sid", sid.slice(11));
  }

  private say(...lines: BStr[]): void {
    const w = new PacketWriter(this.req.trace);
    for (const l of lines) w.line(l);
    this.req.wire.write(w.take());
  }

  sendShallow(): void {
    const { req } = this;
    if (!req.deepens) return;
    const w = new PacketWriter(req.trace);
    for (const l of req.shallowLines()) w.line(l);
    w.flush();
    req.wire.write(w.take());
  }

  /** Whether to send the pack. */
  async negotiate(): Promise<boolean> {
    const { req } = this;
    let last: Oid | null = null;
    let fresh = 0;
    let hits = false;
    let misses = false;
    let ready = false;
    for (;;) {
      await req.wire.flush();
      const { text, mark } = await this.reader.line();
      if (mark === "eof") {
        if (this.stateless) return false;
        throw hungUp();
      }
      if (text === null) {
        if (this.ackMode === "detailed" && hits && !misses && req.satisfied()) {
          ready = true;
          this.say(`ACK ${last} ready\n`);
        }
        if (!req.common.size || this.ackMode !== "single") this.say("NAK\n");
        if (this.noDone && ready) {
          this.say(`ACK ${last}\n`);
          return true;
        }
        if (this.stateless) return false;
        hits = misses = false;
        continue;
      }
      if (text === "done") {
        if (!req.common.size) this.say("NAK\n");
        else if (this.ackMode !== "single") this.say(`ACK ${last}\n`);
        return true;
      }
      const oid = text.startsWith("have ") ? req.oid(text.slice(5)) : null;
      if (text.startsWith("have ") && !oid) throw req.fail(`expected SHA1 object, got '${text.slice(5)}'`);
      if (!oid) throw req.fail(`expected SHA1 list, got '${text}'`);
      const known = req.heldAlready(oid);
      if (req.have(oid)) {
        hits = true;
        last = oid;
        if (!known) fresh++;
        if (this.ackMode === "detailed") this.say(`ACK ${oid} common\n`);
        else if (this.ackMode === "continue") this.say(`ACK ${oid} continue\n`);
        else if (fresh === 1) this.say(`ACK ${oid}\n`);
        continue;
      }
      misses = true;
      if (this.ackMode === "single" || !req.satisfied()) continue;
      if (this.ackMode === "detailed") {
        ready = true;
        this.say(`ACK ${oid} ready\n`);
      } else this.say(`ACK ${oid} continue\n`);
    }
  }
}
