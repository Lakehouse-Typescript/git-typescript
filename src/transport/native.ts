import type { BundleList } from "../bundle/list.js";
import type { Context } from "../context.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { askBundles } from "./ask-bundles.js";
import { traceGreeting, type Party } from "./capability.js";
import { LinkChannel, type Channel } from "./channel.js";
import { connect, preferredVersion, refuseDash, type ConnectOptions } from "./connect.js";
import { FetchSession } from "./fetch-common.js";
import { fetchPack, type FetchPackOptions, type FetchPackResult, type Sought } from "./fetch-pack.js";
import { findCommon } from "./fetch-v2.js";
import { listRemoteRefs, type ListOptions } from "./ls-refs.js";
import { askObjectInfo, type InfoField, type RemoteInfo } from "./object-info.js";
import { PacketTrace, PacketWriter } from "./pktline.js";
import type { PushUpdate } from "./push-match.js";
import { readGreeting, type Greeting, type RemoteRef } from "./remote-refs.js";
import type { Masked } from "./sideband.js";
import { sendPack, type SendPackOptions } from "./send-pack.js";
import type { Remote } from "./remote.js";
import type { Transport, TransportOptions } from "./transport.js";
import { parseAddress, splitHostPort } from "./url.js";

export interface Session {
  channel: Channel;
  greeting: Greeting;
  /** The server waits for a request. */
  open?: boolean;
}

/** Start a server program and hear what it has to say about itself. */
export async function openSession(ctx: Context, url: BStr, o: ConnectOptions): Promise<Session> {
  const channel = new LinkChannel(await connect(ctx, url, o), new PacketTrace(ctx, o.who));
  try {
    const greeting = await readGreeting(channel.reader, { push: o.service === "git-receive-pack" });
    traceGreeting(ctx, greeting);
    return { channel, greeting };
  } catch (e) {
    await channel.close();
    throw e;
  }
}

/** Talks to upload-pack and receive-pack, wherever they run. */
export class NativeTransport implements Transport {
  private session: Session | null = null;
  private refs: RemoteRef[] | null = null;
  algo: HashAlgo | null = null;

  constructor(
    protected readonly by: Party,
    readonly url: BStr,
    protected readonly o: TransportOptions,
    private readonly remote: Remote | null = null,
  ) {}

  /** Get hold of a server program. */
  protected open(service: "git-upload-pack" | "git-receive-pack"): Promise<Session> {
    const { by, url, o } = this;
    const program = service === "git-upload-pack" ? o.uploadPack : o.receivePack;
    // Pushes only know the first generation of the protocol.
    const wanted = preferredVersion(by.ctx, by.config);
    const version = service === "git-receive-pack" && wanted === 2 ? 0 : wanted;
    return openSession(by.ctx, url, { config: by.config, service, program: program ?? service, version, family: o.family, verbose: (o.verbose ?? 0) > 0, cwd: by.repo?.top, who: o.who });
  }

  private async use(service: "git-upload-pack" | "git-receive-pack"): Promise<Session> {
    if (!this.session) {
      this.session = { ...(await this.open(service)), open: true };
      this.algo = this.session.greeting.algo;
    }
    return this.session;
  }

  async listRefs(o: ListOptions = {}): Promise<RemoteRef[]> {
    const { channel, greeting } = await this.use("git-upload-pack");
    return (this.refs = await listRemoteRefs(this.by, channel, greeting, { serverOptions: this.serverOptions(greeting), ...o }));
  }

  get masked(): Masked | undefined {
    return this.o.masked;
  }

  async listForPush(): Promise<RemoteRef[]> {
    return (await this.use("git-receive-pack")).greeting.refs;
  }

  async fetch(sought: Sought[], o: FetchPackOptions): Promise<FetchPackResult> {
    const session = await this.use("git-upload-pack");
    const { channel, greeting } = session;
    const refs = greeting.version < 2 ? greeting.refs : (this.refs ?? []);
    session.open = false;
    this.session = null;
    let status = 0;
    try {
      const got = await fetchPack(this.repo, channel, greeting, { refs, sought }, { serverOptions: this.serverOptions(greeting), masked: this.masked, ...o });
      await channel.finish();
      status = await channel.close();
      return status === 0 || got.failed ? got : { ...got, failed: "status" };
    } catch (e) {
      await channel.finish();
      await channel.close();
      throw e;
    }
  }

  async negotiate(tips: readonly Oid[], include: readonly Oid[] = []): Promise<Oid[] | null> {
    const session = await this.use("git-upload-pack");
    const { channel, greeting } = session;
    const { ctx } = this.by;
    if (greeting.version < 2) {
      ctx.warning("--negotiate-only requires protocol v2");
      return null;
    }
    if (!greeting.caps.lists("fetch", "wait-for-done")) {
      ctx.warning("server does not support wait-for-done");
      return null;
    }
    session.open = false;
    return findCommon(new FetchSession(this.repo, channel, greeting, [], { who: this.o.who, serverOptions: this.serverOptions(greeting), tips, include }), tips);
  }

  async objectInfo(oids: readonly Oid[], fields: readonly InfoField[]): Promise<(RemoteInfo | null)[]> {
    const { channel, greeting } = await this.use("git-upload-pack");
    return askObjectInfo(this.by, channel, greeting, oids, fields);
  }

  async recommendedBundles(): Promise<BundleList | null> {
    const { channel, greeting } = await this.use("git-upload-pack");
    return greeting.version >= 2 && greeting.caps.has("bundle-uri") ? askBundles(this.by.ctx, channel, this.url) : null;
  }

  async openArchiver(): Promise<Channel> {
    const { by, url, o } = this;
    const service = "git-upload-archive";
    // There is nothing to gain from version 2 here.
    const version = preferredVersion(by.ctx, by.config) === 1 ? 1 : 0;
    const link = await connect(by.ctx, url, { config: by.config, service, program: o.uploadArchive ?? service, version, cwd: by.repo?.top, family: o.family, who: o.who });
    return new LinkChannel(link, new PacketTrace(by.ctx, o.who));
  }

  async push(updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean | null> {
    const session = await this.use("git-receive-pack");
    const { channel, greeting } = session;
    const sent = !o.dryRun && updates.some((u) => u.status === "none");
    const ok = await sendPack(this.repo, channel, greeting, updates, { masked: this.masked, ...o });
    // An atomic push may have been called off.
    session.open = !sent || updates.some((u) => u.status === "atomic");
    if (!updates.length && !ok) await this.close("break");
    if (session.open) return ok;
    this.session = null;
    await channel.finish();
    return (await channel.close()) === 0 && ok;
  }

  get canDelete(): boolean {
    return this.session?.greeting.caps.has("delete-refs") ?? true;
  }

  /** Options from the configuration are only a wish, those that the user gives have to arrive. */
  private serverOptions(greeting: Greeting): readonly BStr[] {
    return this.o.serverOptions ?? (greeting.version < 2 ? [] : (this.remote?.serverOptions ?? []));
  }

  protected get repo(): Repository {
    if (!this.by.repo) throw fatal("not a git repository (or any of the parent directories): .git", "NOT_A_REPOSITORY");
    return this.by.repo;
  }

  /** Say goodbye the way the server expects it, unless there is a reason to `break` off. */
  async close(how?: "break"): Promise<void> {
    const { session } = this;
    if (!session) return;
    this.session = null;
    const { channel } = session;
    if (session.open && !how && !channel.stateless) await channel.send(new PacketWriter(channel.reader.trace).flush().take());
    await channel.finish();
    const gone = channel.close();
    // Nobody has to wait for what the other end thinks of a break.
    if (how) gone.catch(() => {});
    else await gone;
  }
}

/** The parts of an address, one on a line, as --diag-url shows them. */
export function describeAddress(url: BStr): BStr {
  const a = parseAddress(url);
  const lines = [`url=${url}`, `protocol=${a.protocol}`];
  if (a.protocol === "ssh") {
    const { host, port } = splitHostPort(a.host!, true);
    refuseDash(a.path, "pathname");
    lines.push(`userandhost=${host}`, `port=${port ?? "NONE"}`);
  } else lines.push(`hostandport=${a.host ?? ""}`);
  lines.push(`path=${a.path}`);
  return lines.map((l) => `Diag: ${l}\n`).join("");
}
