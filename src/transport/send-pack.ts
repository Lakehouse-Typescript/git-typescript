import { signBuffer, signingKeyId } from "../commit/signature.js";
import { isNullOid, isOid, type Oid } from "../objects/hash.js";
import type { ByteSink } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { formatTz } from "../util/date.js";
import { fatal } from "../util/errors.js";
import type { Channel } from "./channel.js";
import { introduce } from "./capability.js";
import { runPackObjects } from "./pack-io.js";
import { PacketReader, PacketWriter } from "./pktline.js";
import type { PushStatus, PushUpdate } from "./push-match.js";
import type { Greeting } from "./remote-refs.js";
import { demultiplex, RemoteText, type Masked } from "./sideband.js";
import { anonymizeUrl } from "./url.js";

export type SignPolicy = "no" | "if-asked" | "yes";

export interface SendPackOptions {
  who: string;
  url: BStr;
  masked?: Masked | undefined;
  quiet?: boolean;
  progress?: boolean;
  thin?: boolean;
  dryRun?: boolean;
  atomic?: boolean;
  /** Refs of the server that the user wants left out, as if they were not there. */
  unwanted?: (name: BStr) => boolean;
  signed?: SignPolicy;
  pushOptions?: readonly BStr[];
  /** What helper programs are told of the user's wishes. */
  force?: boolean;
  forceIfIncludes?: boolean;
  /** Find out what the server has on top of its refs. */
  negotiate?: (tips: Oid[]) => Promise<readonly Oid[]>;
  /** The server starts to tell what became of the push. */
  onReport?: () => void;
}

/** How the numbers in a complaint about an atomic push are assigned. */
const CODES: Partial<Record<PushStatus, number>> = {
  "non-fast-forward": 2,
  "already-exists": 3,
  "no-delete": 4,
  "fetch-first": 5,
  "needs-force": 6,
  stale: 7,
  shallow: 8,
  "updated-since": 9,
};

/** Send the updates that nothing speaks against, and find out what became of them. False when the exchange itself failed. */
export async function sendPack(repo: Repository, channel: Channel, greeting: Greeting, updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean> {
  return new PushSession(repo, channel, greeting, updates, o).run();
}

class PushSession {
  private readonly todo: PushUpdate[];
  private common: readonly Oid[] = [];

  constructor(
    private readonly repo: Repository,
    private readonly channel: Channel,
    private readonly greeting: Greeting,
    private readonly updates: readonly PushUpdate[],
    private readonly o: SendPackOptions,
  ) {
    this.todo = updates.filter((u) => u.status === "none");
  }

  async run(): Promise<boolean> {
    const { o, updates, channel, greeting } = this;
    const { caps } = greeting;
    const { ctx, config } = this.repo;
    if (!updates.length && greeting.refs.every((r) => o.unwanted?.(r.name))) {
      ctx.err("No refs in common and none specified; doing nothing.\nPerhaps you should specify a branch.\n");
      return false;
    }
    const pushed = updates.filter((u) => !isNullOid(u.new)).map((u) => u.new);
    if (o.negotiate && pushed.length) this.common = await o.negotiate(pushed);
    const nonce = this.wantsCertificate() ? caps.get("push-cert") : null;
    if (o.atomic && !caps.has("atomic")) throw fatal("the receiving end does not support --atomic push", "UNSUPPORTED");
    if (o.pushOptions?.length && !caps.has("push-options")) throw fatal("the receiving end does not support push options", "UNSUPPORTED");
    if (o.atomic) {
      const bad = updates.find((u) => u.status !== "none" && u.status !== "up-to-date");
      if (bad) {
        ctx.error(`atomic push failed for ref ${bad.name}. status: ${CODES[bad.status] ?? 0}`);
        for (const u of this.todo) u.status = "atomic";
        return true;
      }
    }
    const { todo } = this;
    const report = caps.has("report-status-v2") ? "report-status-v2" : caps.has("report-status") ? "report-status" : null;
    const bands = caps.has("side-band-64k");
    if (todo.length && !o.dryRun) {
      const w = new PacketWriter(channel.reader.trace);
      for (const s of this.repo.shallow) w.line(`shallow ${s}`);
      const words = [
        report,
        bands ? "side-band-64k" : null,
        (o.quiet || !o.progress) && caps.has("quiet") ? "quiet" : null,
        o.atomic ? "atomic" : null,
        o.pushOptions?.length ? "push-options" : null,
        caps.has("object-format") ? `object-format=${greeting.algo.name}` : null,
        ...introduce({ ctx, config }, greeting),
      ].filter((x) => x !== null);
      const abilities = words.map((x) => " " + x).join("");
      if (nonce !== null) this.certificate(w, nonce, abilities);
      else todo.forEach((u, i) => w.line(`${u.old} ${u.new} ${u.name}${i === 0 ? `\0${abilities}` : ""}`));
      w.flush();
      if (o.pushOptions?.length) {
        for (const p of o.pushOptions) w.line(p);
        w.flush();
      }
      for (const u of todo) u.status = report ? "waiting" : "ok";
      return this.exchange(w.take(), report !== null, bands);
    }
    if (o.dryRun) for (const u of todo) u.status = "ok";
    return true;
  }

  private wantsCertificate(): boolean {
    const { signed = "no" } = this.o;
    if (signed === "no") return false;
    if (this.greeting.caps.has("push-cert")) return true;
    if (signed === "yes") throw fatal("the receiving end does not support --signed push", "UNSUPPORTED");
    this.repo.ctx.warning("not sending a push certificate since the receiving end does not support --signed push");
    return false;
  }

  private certificate(w: PacketWriter, nonce: BStr, abilities: BStr): void {
    const { repo, o } = this;
    const { date } = repo.ident("committer");
    const lines = ["certificate version 0.1", `pusher ${signingKeyId(repo)} ${date.time} ${formatTz(date.tz)}`];
    const url = anonymizeUrl(o.url);
    if (url !== "") lines.push(`pushee ${url}`);
    if (nonce !== "") lines.push(`nonce ${nonce}`);
    for (const p of o.pushOptions ?? []) lines.push(`push-option ${p}`);
    const text = [...lines, "", ...this.todo.map((u) => `${u.old} ${u.new} ${u.name}`), ""].join("\n");
    let signature: BStr;
    try {
      signature = signBuffer(repo, text);
    } catch {
      throw fatal("failed to sign the push certificate");
    }
    w.line(`push-cert\0${abilities}`);
    for (const l of (text + signature).split(/(?<=\n)/)) w.line(l);
    w.line("push-cert-end\n");
  }

  private async exchange(request: Uint8Array, reports: boolean, bands: boolean): Promise<boolean> {
    const { channel, repo, o } = this;
    const { ctx, config } = repo;
    const { trace } = ctx;
    const upload = await channel.open();
    await upload.write(request);
    const listen = async (): Promise<boolean> => {
      const { reader } = channel;
      if (!bands) return reports ? this.readReport(reader) : true;
      const show = new RemoteText(ctx, config, o.masked);
      const data = demultiplex(ctx, reader, show, "send-pack");
      const ok = reports ? await this.readReport(new PacketReader(data, reader.trace)) : true;
      while ((await data.read()) !== null);
      return ok && !data.failed;
    };
    // The server may talk while the pack is still on its way.
    const answer = channel.stateless ? null : listen();
    answer?.catch(() => {});
    let sent = true;
    if (this.todo.some((u) => !isNullOid(u.new))) {
      trace.enter("send_pack", "pack_objects");
      sent = await this.sendObjects(upload);
      trace.leave("send_pack", "pack_objects");
    }
    await upload.end();
    // The server would wait for the rest forever.
    if (!sent && !channel.stateless) await channel.finish();
    trace.enter("send_pack", "receive_status");
    const heard = await (answer ?? listen());
    trace.leave("send_pack", "receive_status");
    if (!sent) {
      // Without a report the server may have done anything, or nothing.
      for (const u of this.todo) if (!reports) u.status = "none";
      return false;
    }
    return heard;
  }

  private async sendObjects(to: ByteSink): Promise<boolean> {
    const { repo, o, greeting } = this;
    const { ctx, odb } = repo;
    const args = ["pack-objects", "--revs", "--stdout"];
    if (o.thin) args.push("--thin");
    if (repo.shallow.size) args.push("--shallow");
    if (greeting.caps.has("ofs-delta")) args.push("--delta-base-offset");
    if (!repo.config.bool("push.usebitmaps", true)) args.push("--no-use-bitmap-index");
    if (!o.progress) args.push("--quiet");
    else args.push("--all-progress");
    const have = [...this.common, ...greeting.refs.filter((r) => !isNullOid(r.oid)).map((r) => r.oid)].filter((x) => odb.has(x, true));
    const lines = [...this.todo.filter((u) => !isNullOid(u.new)).map((u) => u.new), "--not", ...have, ""];
    const status = await runPackObjects(repo, args, lines.map((l) => l + "\n").join(""), {
      stdout: async (data) => {
        try {
          await to.write(data);
        } catch (e) {
          if ((e as { code?: string }).code !== "EPIPE") throw e;
        }
      },
      stderr: (data) => {
        ctx.stderr.write(data);
        return Promise.resolve();
      },
    });
    return status === 0;
  }

  /** Read what became of the pack and of each ref. */
  private async readReport(reader: PacketReader): Promise<boolean> {
    const { ctx } = this.repo;
    const unpacked = await reader.line();
    if (unpacked.text === null) return false;
    this.o.onReport?.();
    let good = true;
    if (!unpacked.text.startsWith("unpack ")) {
      ctx.error(`unable to parse remote unpack status: ${unpacked.text}`);
      good = false;
    } else if (unpacked.text !== "unpack ok") {
      ctx.error(`remote unpack failed: ${unpacked.text.slice(7)}`);
      good = false;
    }
    let last: PushUpdate | null = null;
    /** The next option is the first after a status line. */
    let first = true;
    for (;;) {
      const { text } = await reader.line();
      if (text === null) return good;
      const [verb = "", name = "", ...rest] = text.split(" ");
      if (!text.includes(" ")) {
        ctx.error(`invalid status line from remote: ${text}`);
        return false;
      }
      if (verb === "option") {
        const starts = first;
        first = false;
        if (!last || last.status !== "ok") {
          if (!starts) continue;
          ctx.error("'option' without a matching 'ok/ng' directive");
          good = false;
          continue;
        }
        const value = rest.join(" ");
        let r = last.reports[last.reports.length - 1];
        if (!r || starts) last.reports.push((r = {}));
        if (name === "refname" && value !== "") r.name = value;
        else if (name === "old-oid" && isOid(value, this.greeting.algo)) r.old = value;
        else if (name === "new-oid" && isOid(value, this.greeting.algo)) r.new = value;
        else if (name === "forced-update") r.forced = true;
        continue;
      }
      first = true;
      if (verb !== "ok" && verb !== "ng") {
        ctx.error(`invalid ref status from remote: ${verb}`);
        return false;
      }
      const u = this.updates.find((x) => x.name === name);
      if (!u) {
        ctx.warning(`remote reported status on unknown ref: ${name}`);
        last = null;
        continue;
      }
      last = u;
      if (u.status !== "waiting" && u.status !== "ok" && u.status !== "refused") {
        ctx.warning(`remote reported status on unexpected ref: ${name}`);
        last = null;
        continue;
      }
      if (verb === "ng") {
        u.status = "refused";
        u.message = rest.length ? rest.join(" ") : "failed";
      } else u.status = "ok";
    }
  }
}
