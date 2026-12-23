import type { BundleList } from "../bundle/list.js";
import { childEnv } from "../cli/main.js";
import { hashAlgo, isNullOid, SHA1, type HashAlgo, type Oid } from "../objects/hash.js";
import type { ByteSource, ChildProcess, StdioSpec } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { resolve } from "../util/paths.js";
import { unquoteC } from "../util/quote.js";
import { requireTransport } from "./allow.js";
import { traceGreeting, type Party } from "./capability.js";
import { LinkChannel, type Channel } from "./channel.js";
import type { FetchedPack, FetchPackOptions, FetchPackResult, Sought } from "./fetch-common.js";
import { HelperProcess, StatelessChannel } from "./helper-process.js";
import type { ListOptions } from "./ls-refs.js";
import { NativeTransport, type Session } from "./native.js";
import type { InfoField, RemoteInfo } from "./object-info.js";
import { noSubservice, PacketTrace } from "./pktline.js";
import type { PushReport, PushStatus, PushUpdate } from "./push-match.js";
import { applyRefspecs } from "./refspec.js";
import { Capabilities, readGreeting, type RemoteRef } from "./remote-refs.js";
import type { Remote } from "./remote.js";
import type { SendPackOptions } from "./send-pack.js";
import type { Transport, TransportOptions } from "./transport.js";

type Service = "git-upload-pack" | "git-receive-pack" | "git-upload-archive";

/** Exchanges what a helper program wants to have for our refs and objects, or lets it connect us with the other end. */
export class HelperTransport implements Transport {
  private helper: HelperProcess | null = null;
  private direct: Connected | null = null;
  private wishes: Partial<FetchPackOptions> = {};
  private theirs: RemoteRef[] = [];
  algo: HashAlgo | null = null;

  constructor(
    private readonly by: Party,
    private readonly name: BStr,
    /** What the helper takes for an address. */
    private readonly address: BStr,
    readonly url: BStr,
    private readonly o: TransportOptions,
    private readonly remote: Remote | null,
  ) {
    requireTransport(by.ctx, by.config, name);
  }

  wish(o: Partial<FetchPackOptions>): void {
    this.wishes = o;
  }

  async prepare(): Promise<void> {
    await this.start(true);
  }

  // ---- getting to know the other end

  private async start(push: boolean): Promise<HelperProcess> {
    if (this.helper) return this.helper;
    const { by, o, wishes: w } = this;
    const h = (this.helper = await HelperProcess.start(by, this.name, [this.remote?.name ?? this.url, this.address]));
    await h.option("progress", String(o.progress ?? (by.ctx.stderr.isTTY && !o.quiet)));
    await h.option("verbosity", o.quiet ? "0" : String((o.verbose ?? 0) + 1));
    if (o.family) await h.option("family", `ipv${o.family}`);
    if (push) await h.option("thin", String(o.thin ?? true));
    if (w.depth) await h.option("depth", String(w.depth));
    if (w.since !== undefined) await h.option("deepen-since", w.since);
    for (const x of w.not ?? []) await h.option("deepen-not", x);
    if (w.deepenRelative) await h.option("deepen-relative", "true");
    if (w.updateShallow) await h.option("updateshallow", "yes");
    if (w.refetch) await h.option("refetch", "yes");
    if (w.filter !== undefined) await h.option("filter", w.filter);
    if (w.promisor) await h.option("from-promisor", "1");
    if (w.includeTag) await h.option("followtags", "true");
    return h;
  }

  /** Have the helper connect us with a program at the other end, if it can. */
  async connect(service: Service): Promise<Session | null> {
    const h = await this.start(service === "git-receive-pack");
    const { ctx } = this.by;
    const program = service === "git-upload-pack" ? this.o.uploadPack : service === "git-receive-pack" ? this.o.receivePack : undefined;
    if (program !== undefined && program !== service) {
      const r = await h.option("servpath", program);
      if (r === "unsupported") ctx.warning("setting remote service path not supported by protocol");
      else if (r === "error") ctx.warning("invalid remote service path");
    }
    const kind = h.can.names.has("connect") ? "connect" : h.can.names.has("stateless-connect") && service !== "git-receive-pack" ? "stateless-connect" : null;
    if (!kind || !(await h.connect(kind, service))) return null;
    this.helper = null;
    const trace = new PacketTrace(ctx, this.o.who);
    const channel = kind === "connect" ? new LinkChannel(h.asLink(), trace) : new StatelessChannel(h, trace);
    if (service === "git-upload-archive") return { channel, greeting: { version: 0, caps: new Capabilities([]), algo: SHA1, refs: [], shallow: [] } };
    const greeting = await readGreeting(channel.reader, { push: service === "git-receive-pack" });
    traceGreeting(ctx, greeting);
    return { channel, greeting };
  }

  private async connected(service: Service): Promise<Connected | null> {
    if (this.direct) return this.direct;
    const session = await this.connect(service);
    return session && (this.direct = new Connected(this.by, this.url, this.o, this.remote, this, session));
  }

  async listRefs(o?: ListOptions): Promise<RemoteRef[]> {
    const direct = await this.connected("git-upload-pack");
    if (!direct) return this.list("list");
    const refs = await direct.listRefs(o);
    this.algo = direct.algo;
    return refs;
  }

  async listForPush(): Promise<RemoteRef[]> {
    const direct = await this.connected("git-receive-pack");
    if (direct) return direct.listForPush();
    return this.list((await this.start(true)).can.names.has("push") ? "list for-push" : "list");
  }

  private async list(command: BStr): Promise<RemoteRef[]> {
    const h = await this.start(false);
    if (h.can.names.has("object-format")) await h.option("object-format", "true");
    await h.tell(`${command}\n`);
    let algo = SHA1;
    const refs: RemoteRef[] = [];
    for (let l = await h.hear(); l !== ""; l = await h.hear()) {
      const [value, name, ...attributes] = l.split(" ");
      if (name === undefined) throw fatal(`malformed response in ref list: ${l}`, "PROTOCOL_ERROR");
      if (value!.startsWith(":")) {
        if (value !== ":object-format") continue;
        const found = hashAlgo(name);
        if (!found) throw fatal(`unsupported object format '${name}'`, "UNSUPPORTED");
        algo = found;
      } else if (value!.startsWith("@")) refs.push({ name, oid: algo.nullOid, target: value!.slice(1) });
      else if (attributes.includes("unchanged")) refs.push({ name, oid: this.valueOf(name) });
      else if (value!.length === algo.hexsz && /^[0-9a-f]*$/.test(value!)) refs.push({ name, oid: value! });
      else refs.push({ name, oid: algo.nullOid, pending: true });
    }
    this.algo = algo;
    this.theirs = refs;
    for (const r of refs) {
      const to = r.target === undefined ? undefined : refs.find((x) => x.name === r.target);
      if (to) r.oid = to.oid;
      if (r.target !== undefined && isNullOid(r.oid)) r.pending = true;
    }
    return refs;
  }

  private valueOf(ref: BStr): Oid {
    const oid = this.repo.refs.oid(ref);
    if (oid === null) throw fatal(`could not read ref ${ref}`, "REF_NOT_FOUND");
    return oid;
  }

  // ---- fetching

  async followTags(): Promise<void> {
    await this.helper?.option("followtags", "true");
  }

  async fetch(sought: Sought[], o: FetchPackOptions): Promise<FetchPackResult> {
    const direct = await this.connected("git-upload-pack");
    if (direct) return direct.fetch(sought, o);
    const h = await this.start(false);
    const surely = !!o.selfContained && h.can.names.has("check-connectivity") && (await h.option("check-connectivity", "true")) === "ok";
    if (o.cloning) await h.option("cloning", "true");
    if (o.updateShallow) await h.option("update-shallow", "true");
    if (o.refetch) await h.option("refetch", "true");
    if (o.filter !== undefined) await h.option("filter", o.filter);
    const result: FetchPackResult = { refs: [], packs: [], connected: false };
    if (h.can.names.has("fetch")) {
      const { locks, connected } = await this.fetchObjects(h, sought);
      result.packs = locks;
      result.connected = surely && connected;
    } else if (h.can.names.has("import") || h.can.names.has("bidi-import")) await this.importRefs(h, sought);
    this.repo.odb.refresh();
    for (const x of sought) x.status = "found";
    return result;
  }

  /** The branch that a symbolic ref stands for. */
  private real(name: BStr): BStr {
    return this.theirs.find((r) => r.name === name)?.target ?? name;
  }

  private async fetchObjects(h: HelperProcess, sought: readonly Sought[]): Promise<{ locks: FetchedPack[]; connected: boolean }> {
    await h.tell(sought.map((x) => `fetch ${x.oid} ${this.real(x.name)}\n`).join("") + "\n");
    const locks: FetchedPack[] = [];
    let connected = false;
    for (let l = await h.hear(); l !== ""; l = await h.hear()) {
      if (l.startsWith("lock ")) locks.push({ base: resolve(this.repo.top, l.slice(5)).replace(/\.keep$/, ""), checksum: "", kept: true });
      else if (l === "connectivity-ok") connected = true;
      else h.unexpected(l);
    }
    return { locks, connected };
  }

  /** The helper tells the history to fast-import, which leaves refs where the refspecs say. */
  private async importRefs(h: HelperProcess, sought: readonly Sought[]): Promise<void> {
    const { can } = h;
    const back = can.names.has("bidi-import");
    const names = sought.map((x) => this.real(x.name));
    const run = this.run(["fast-import", "--allow-unsafe-features", ...((this.o.verbose ?? 0) > 0 ? [] : ["--quiet"]), ...(back ? ["--cat-blob-fd=3"] : [])], "stdin", back);
    const { child } = run;
    await h.tell(names.map((n) => `import ${n}\n`).join("") + "\n");
    const gone = child.wait();
    const answers = back ? pour(child.extra[0]!, (data) => h.send(data)) : null;
    // It may leave before it has heard everything, when it does not like something.
    await h.out.pour((data) => child.stdin!.write(data).catch(() => {}), gone);
    await child.stdin!.end().catch(() => {});
    const { status } = await gone;
    await answers;
    run.ended(status);
    if (status !== 0) throw fatal("error while running fast-import", "REMOTE_ERROR");
    for (const [i, x] of sought.entries()) x.oid = this.valueOf(applyRefspecs(can.refspecs, names[i]!)?.dst ?? names[i]!);
  }

  /** Start one of our own commands with a pipe to it or from it. */
  private run(args: BStr[], pipe: "stdin" | "stdout", more = false): { child: ChildProcess; ended: (status: number) => void } {
    const { ctx } = this.by;
    const argv = ["git", ...args];
    ctx.stdout.flush();
    ctx.stderr.flush();
    const t = ctx.traceChild(argv, {});
    const shared = (fd: number | null): StdioSpec => (fd === null ? "ignore" : { fd });
    const child = ctx.platform.processes!.spawn(argv, {
      cwd: this.repo.top,
      env: { ...childEnv(ctx), GIT_DIR: this.repo.gitDir },
      stdin: pipe === "stdin" ? "pipe" : "ignore",
      stdout: pipe === "stdout" ? "pipe" : shared(ctx.stdout.fd),
      stderr: shared(ctx.stderr.fd),
      ...(more ? { extra: ["pipe"] } : {}),
    });
    return { child, ended: (status) => t.exit(child.pid, status) };
  }

  // ---- pushing

  async push(updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean | null> {
    if (this.direct) return this.direct.push(updates, o);
    const h = await this.start(true);
    const direct = await this.connected("git-receive-pack");
    if (direct) return direct.push(updates, o);
    const { can } = h;
    const how = can.names.has("push") ? "push" : can.names.has("export") ? "export" : null;
    if (!how) return false;
    const todo = updates.filter((u) => u.status === "none");
    if (o.atomic && updates.some((u) => u.status !== "none" && u.status !== "up-to-date")) {
      for (const u of todo) u.status = "atomic";
      return true;
    }
    // An exported history has every ref that was asked for.
    const sent = how === "push" ? todo : updates.filter((u) => u.status === "none" || u.status === "up-to-date");
    if (!sent.length) return true;
    if (how === "export" && !can.refspecs.length) throw fatal("remote-helper doesn't support push; refspec needed", "UNSUPPORTED");
    await this.announce(h, sent, o, how);
    if (how === "push") await h.tell(todo.map((u) => `push ${isNullOid(u.new) ? "" : `${u.force ? "+" : ""}${u.from!}`}:${u.name}\n`).join("") + "\n");
    else await this.exportRefs(h, sent);
    if (!(await this.replies(h, updates, todo, !!o.dryRun))) return false;
    if (how === "export" && can.exportMarks !== null) this.keepMarks(can.exportMarks);
    return true;
  }

  /** Tell the helper how to push, which it may refuse. */
  private async announce(h: HelperProcess, todo: readonly PushUpdate[], o: SendPackOptions, how: "push" | "export"): Promise<void> {
    const { ctx } = this.by;
    const need = async (option: BStr, value: BStr, shown: BStr): Promise<void> => {
      if ((await h.option(option, value)) !== "ok") throw fatal(`helper ${this.name} does not support ${shown}`, "UNSUPPORTED");
    };
    if (how === "push") for (const u of todo) if (u.lease !== undefined) await h.option("cas", `${u.name}:${u.lease}`);
    if (o.dryRun) await need("dry-run", "true", "dry-run");
    else if (o.signed === "yes") await need("pushcert", "true", "--signed");
    else if (o.signed === "if-asked") await need("pushcert", "if-asked", "--signed=if-asked");
    if (o.atomic) await need("atomic", "true", "--atomic");
    if (o.forceIfIncludes) await need("force-if-includes", "true", "--force-if-includes");
    for (const x of o.pushOptions ?? []) await need("push-option", x, "'push-option'");
    if (how === "export" && o.force && (await h.option("force", "true")) !== "ok") ctx.warning(`helper ${this.name} does not support '--force'`);
  }

  private async exportRefs(h: HelperProcess, todo: readonly PushUpdate[]): Promise<void> {
    const { can } = h;
    const { refs } = this.repo;
    const args = ["fast-export", "--use-done-feature", `--signed-tags=${can.names.has("signed-tags") ? "verbatim" : "warn-strip"}`];
    if (can.exportMarks !== null) args.push(`--export-marks=${can.exportMarks}.tmp`);
    if (can.importMarks !== null) args.push(`--import-marks=${can.importMarks}`);
    const left = new Set(todo);
    const add = (u: PushUpdate): void => {
      left.delete(u);
      if (isNullOid(u.new)) return void args.push("--refspec", `:${u.name}`);
      const name = refs.resolve(u.from!)?.name ?? u.from!;
      if (name !== u.name) args.push("--refspec", `${name}:${u.name}`);
      args.push(u.from!);
    };
    for (const r of this.theirs) {
      const known = applyRefspecs(can.refspecs, r.name)?.dst;
      const had = known === undefined ? null : refs.oid(known);
      const u = todo.find((x) => x.name === r.name);
      if (had !== null) {
        args.push(`^${known!}`);
        if (u) u.old = had;
      }
      if (u) add(u);
    }
    for (const u of left) add(u);
    await h.tell("export\n");
    const run = this.run(args, "stdout");
    await pour(run.child.stdout!, (data) => h.send(data));
    const { status } = await run.child.wait();
    run.ended(status);
    if (status !== 0) throw fatal("error while running fast-export", "FATAL");
  }

  /** The other end has what we exported, so the next export can go on from there. */
  private keepMarks(file: BStr): void {
    const { ctx } = this.by;
    const path = resolve(this.repo.top, file);
    try {
      ctx.fs.rename(`${path}.tmp`, path);
    } catch (e) {
      ctx.warning(`could not rename '${file}.tmp' to '${file}': ${strerror(e)}`);
    }
  }

  /** What the helper says about each ref. */
  private async replies(h: HelperProcess, updates: readonly PushUpdate[], todo: readonly PushUpdate[], dryRun: boolean): Promise<boolean> {
    const { ctx } = this.by;
    let last: PushUpdate | null = null;
    let report: PushReport | null = null;
    for (;;) {
      const l = await h.out.line();
      if (l === null) return false;
      if (l === "") break;
      if (l.startsWith("option ")) {
        const [, name, value = ""] = l.split(" ");
        if (!last) throw fatal("'option' without a matching 'ok/error' directive", "PROTOCOL_ERROR");
        if (!report) last.reports.push((report = {}));
        if (name === "refname") report.name = value;
        else if (name === "old-oid") report.old = value;
        else if (name === "new-oid") report.new = value;
        else if (name === "forced-update") report.forced = true;
        continue;
      }
      const m = /^(ok|error) ([^ ]*)(?: (.*))?$/s.exec(l);
      if (!m) throw fatal(`expected ok/error, helper said '${l}'`, "PROTOCOL_ERROR");
      const u = updates.find((x) => x.name === m[2]);
      report = null;
      last = u && m[1] === "ok" ? u : null;
      if (!u) {
        ctx.warning(`helper reported unexpected status of ${m[2]!}`);
        continue;
      }
      note(u, m[1] === "ok", m[3] ?? null);
    }
    for (const u of todo) if (u.status === "none") u.status = "unheard";
    if (!dryRun && !h.can.names.has("no-private-update")) for (const u of todo) if (u.status === "ok") this.follow(h, u);
    return true;
  }

  /** Keep our copy of the other end's refs in step. */
  private follow(h: HelperProcess, u: PushUpdate): void {
    const { refs } = this.repo;
    const own = applyRefspecs(h.can.refspecs, u.name)?.dst;
    if (own === undefined) return;
    if (!isNullOid(u.new)) refs.update(own, u.new, undefined, { message: "update by helper" });
    else if (refs.exists(own)) refs.delete(own);
  }

  // ---- the rest

  async negotiate(tips: readonly Oid[], include: readonly Oid[] = []): Promise<Oid[] | null> {
    const direct = await this.connected("git-upload-pack");
    if (direct) return direct.negotiate(tips, include);
    this.by.ctx.warning("--negotiate-only requires protocol v2");
    return null;
  }

  async objectInfo(oids: readonly Oid[], fields: readonly InfoField[]): Promise<(RemoteInfo | null)[]> {
    const direct = await this.connected("git-upload-pack");
    if (!direct) throw fatal("object-info requires protocol v2", "UNSUPPORTED");
    return direct.objectInfo(oids, fields);
  }

  async recommendedBundles(): Promise<BundleList | null> {
    return (await this.connected("git-upload-pack"))?.recommendedBundles() ?? null;
  }

  async openArchiver(): Promise<Channel> {
    const service = "git-upload-archive";
    const session = await this.connect(service);
    if (!session) throw noSubservice(service);
    return session.channel;
  }

  get canDelete(): boolean {
    return this.direct?.canDelete ?? true;
  }

  private get repo(): Repository {
    if (!this.by.repo) throw fatal("not a git repository (or any of the parent directories): .git", "NOT_A_REPOSITORY");
    return this.by.repo;
  }

  async close(how?: "break"): Promise<void> {
    await this.direct?.close(how);
    const { helper } = this;
    this.helper = null;
    if (!helper) return;
    const gone = helper.close(how);
    if (how) gone.catch(() => {});
    else await gone;
  }
}

/** The usual exchange, over connections that a helper makes. */
class Connected extends NativeTransport {
  constructor(
    by: Party,
    url: BStr,
    o: TransportOptions,
    remote: Remote | null,
    private readonly helpers: HelperTransport,
    private first: Session | null,
  ) {
    super(by, url, o, remote);
  }
  protected override async open(service: "git-upload-pack" | "git-receive-pack"): Promise<Session> {
    const s = this.first ?? (await this.helpers.connect(service));
    this.first = null;
    if (!s) throw noSubservice(service);
    return s;
  }
}

async function pour(from: ByteSource, to: (data: Uint8Array) => Promise<void>): Promise<void> {
  for (let b = await from.read(); b !== null; b = await from.read()) await to(b);
}

const REASONS = new Map<BStr, PushStatus>([
  ["up to date", "up-to-date"],
  ["non-fast forward", "non-fast-forward"],
  ["already exists", "already-exists"],
  ["fetch first", "fetch-first"],
  ["needs force", "needs-force"],
  ["stale info", "stale"],
  ["remote ref updated since checkout", "updated-since"],
  ["expecting report", "waiting"],
]);

function note(u: PushUpdate, ok: boolean, text: BStr | null): void {
  const why = text === null ? null : (unquoteC(text)?.value ?? text);
  u.status = (why === null ? undefined : REASONS.get(why)) ?? (ok ? "ok" : "refused");
  if (why === "forced update") u.forced = true;
  else if (why !== null && !REASONS.has(why)) u.message = why;
}
