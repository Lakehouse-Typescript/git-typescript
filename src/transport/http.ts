import type { BundleList } from "../bundle/list.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import { EMPTY, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { traceGreeting, type Party } from "./capability.js";
import type { Channel } from "./channel.js";
import { preferredVersion } from "./connect.js";
import type { FetchPackOptions, FetchPackResult, Sought } from "./fetch-common.js";
import { HttpChannel, HttpRemote, versionOf, type Discovery } from "./http-service.js";
import type { ListOptions } from "./ls-refs.js";
import { NativeTransport, type Session } from "./native.js";
import type { InfoField, RemoteInfo } from "./object-info.js";
import { DumbHttp } from "./http-dumb.js";
import { hungUp, noSubservice, PacketReader, PacketTrace, sourceFrom } from "./pktline.js";
import type { PushUpdate } from "./push-match.js";
import { readGreeting, type RemoteRef } from "./remote-refs.js";
import type { Remote } from "./remote.js";
import type { SendPackOptions } from "./send-pack.js";
import type { Transport, TransportOptions } from "./transport.js";

/** upload-pack and receive-pack behind a web server. */
class SmartHttp extends NativeTransport {
  constructor(
    by: Party,
    private readonly at: HttpRemote,
    private readonly found: Discovery,
    private readonly version: number,
    o: TransportOptions,
    remote: Remote | null,
  ) {
    super(by, at.url, o, remote);
  }
  protected override async open(service: "git-upload-pack" | "git-receive-pack"): Promise<Session> {
    const { ctx } = this.by;
    // Users look for "git" in traces to see what a server announced.
    const trace = new PacketTrace(ctx, "git");
    const channel = (this.channel = new HttpChannel(this.at, service, this.version, this.found.body, trace));
    const greeting = await readGreeting(channel.reader, { push: service === "git-receive-pack" });
    // Only the second version is spoken by the command itself, the others by its helpers.
    const who = greeting.version === 2 ? this.o.who : service === "git-upload-pack" ? "fetch-pack" : "send-pack";
    channel.speak(greeting.version, trace.as(who));
    traceGreeting(ctx, greeting);
    if (greeting.version === 2 && trace.on) {
      const again = new PacketReader(sourceFrom(this.found.body), trace.as(who));
      while ((await again.line()).mark !== "eof");
    }
    return { channel, greeting };
  }
  private channel: HttpChannel | null = null;

  /** Without a report nothing is known about any ref, whatever the server has done. */
  override async push(updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean | null> {
    const { ctx } = this.by;
    let told = false;
    try {
      const ok = await super.push(updates, { ...o, onReport: () => (told = true) });
      if (told || !updates.some((u) => u.status === "waiting")) return ok;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.report("fatal: ", e.message);
      ctx.report("fatal: ", hungUp().message);
      return false;
    }
    for (const u of updates) if (u.status === "waiting") u.status = "none";
    ctx.report("fatal: ", hungUp().message);
    if (!this.channel?.answered) return null;
    ctx.report("fatal: ", hungUp().message);
    return false;
  }
}

/** A repository on a web server, which may run git or only hold its files. */
export class HttpTransport implements Transport {
  readonly at: HttpRemote;
  private readonly found = new Map<string, Promise<Transport>>();
  private current: Transport | null = null;

  constructor(
    readonly by: Party,
    readonly url: BStr,
    private readonly o: TransportOptions,
    private readonly remote: Remote | null = null,
  ) {
    this.at = new HttpRemote(by, url, { remote, family: o.family, verbose: o.verbose ?? 0, quiet: !!o.quiet });
  }

  private reach(service: "git-upload-pack" | "git-receive-pack"): Promise<Transport> {
    let t = this.found.get(service);
    if (!t) this.found.set(service, (t = this.explore(service)));
    return t;
  }

  private async explore(service: "git-upload-pack" | "git-receive-pack"): Promise<Transport> {
    const { by, at, o, remote } = this;
    const wanted = preferredVersion(by.ctx, by.config);
    // Pushes only know the first generation of the protocol.
    const version = service === "git-receive-pack" && wanted === 2 ? 0 : wanted;
    const found = await at.discover(service, version);
    if (found.smart) this.current = new SmartHttp(by, at, found, version, o, remote);
    else this.current = await DumbHttp.open(by, at, found.body);
    return this.current;
  }

  get algo(): HashAlgo | null {
    return this.current?.algo ?? null;
  }
  get canDelete(): boolean {
    return this.current?.canDelete ?? true;
  }
  async listRefs(o?: ListOptions): Promise<RemoteRef[]> {
    return (await this.reach("git-upload-pack")).listRefs(o);
  }
  async listForPush(): Promise<RemoteRef[]> {
    return (await this.reach("git-receive-pack")).listForPush();
  }
  async fetch(sought: Sought[], o: FetchPackOptions): Promise<FetchPackResult> {
    return (await this.reach("git-upload-pack")).fetch(sought, o);
  }
  async negotiate(tips: readonly Oid[], include?: readonly Oid[]): Promise<Oid[] | null> {
    return (await this.reach("git-upload-pack")).negotiate(tips, include);
  }
  async objectInfo(oids: readonly Oid[], fields: readonly InfoField[]): Promise<(RemoteInfo | null)[]> {
    return (await this.reach("git-upload-pack")).objectInfo(oids, fields);
  }
  async recommendedBundles(): Promise<BundleList | null> {
    return (await this.reach("git-upload-pack")).recommendedBundles?.() ?? null;
  }
  async openArchiver(): Promise<Channel> {
    const { by, at, o } = this;
    const version = preferredVersion(by.ctx, by.config);
    const service = "git-upload-archive";
    const found = await at.discover("git-upload-pack", version);
    // Older servers do not have it.
    if ((await versionOf(found)) < 2) throw noSubservice(service);
    return new HttpChannel(at, service, version, EMPTY, new PacketTrace(by.ctx, o.who));
  }
  async push(updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean | null> {
    return (await this.reach("git-receive-pack")).push(updates, o);
  }
  async close(how?: "break"): Promise<void> {
    await this.current?.close(how);
    this.at.close();
  }
}
