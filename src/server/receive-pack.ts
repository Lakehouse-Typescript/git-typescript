import { autoMaintenance } from "../commit/maintenance.js";
import { runHookLive, startHook, type HookStreamOptions } from "../hooks.js";
import { hookScript } from "../hook-list.js";
import { Quarantine } from "../objects/quarantine.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { alternateTips } from "../refs/alternates.js";
import { Revisions } from "../revision/parse.js";
import { checkConnected } from "../transport/connected.js";
import { runGit } from "../cli/nested.js";
import { addShallow, extendedShallow, newRoots } from "../transport/shallow.js";
import { readFsckSettings, type FsckSettings } from "../transport/take-pack.js";
import { drain, MAX_DATA, PacketReader, PacketTrace, PacketWriter, sideband } from "../transport/pktline.js";
import { toText, unbin, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { Output } from "../util/io.js";
import { certificateEnv, certificateHeader, NonceMaker } from "./push-certificate.js";
import { isDelete, readPushOptions, readPushRequest, type PushCommand, type PushOutcome, type PushRequest } from "./push-commands.js";
import { receiveObjects } from "./push-objects.js";
import { PushRules, type Messages } from "./push-rules.js";
import { HookRules, runProcReceive } from "./proc-receive.js";
import { identityCaps } from "./protocol.js";
import { RefView } from "./ref-view.js";
import type { ServeOptions } from "./upload-pack.js";
import type { Wire } from "./wire.js";

export interface ReceiveOptions extends ServeOptions {
  /** Take objects on trust. */
  skipConnectivityCheck?: boolean;
}

/** Take in one push: the far end of `git push`. */
export async function receivePack(repo: Repository, wire: Wire, o: ReceiveOptions = {}): Promise<void> {
  const version = o.version === 1 ? 1 : 0;
  repo.ctx.trace.data("transfer", "negotiated-version", version);
  const s = new Receiver(repo, wire, o);
  try {
    if (o.advertiseOnly || !o.stateless) await s.advertise(version);
    if (!o.advertiseOnly) await s.serve();
  } finally {
    await wire.flush();
  }
}

/** Sends what is written to it in the band for messages. */
class BandOutput implements Output {
  readonly isTTY = false;
  readonly fd = null;
  constructor(private readonly send: (data: Uint8Array) => void) {}
  write(data: BStr | Uint8Array): void {
    if (data.length) this.send(typeof data === "string" ? unbin(data) : data);
  }
  flush(): void {}
}

class Receiver {
  private readonly trace: PacketTrace;
  private readonly view: RefView;
  private readonly nonces: NonceMaker;
  private readonly atomicOffered: boolean;
  private readonly optionsOffered: boolean;

  private req!: PushRequest;
  private commands: PushCommand[] = [];
  private pushOptions: BStr[] | null = null;
  private atomic = false;
  /** Largest packet of the side band, or 0 without one. */
  private band = 0;
  private quiet = false;
  /** For messages that the client should see. */
  private messages: Output | null = null;
  private say!: Messages;
  private readonly fsck: FsckSettings;
  private certificate: Record<string, BStr> = {};
  private unpackStatus: BStr | null = null;
  private quarantine: Quarantine | null = null;
  private lastSent = 0;

  constructor(
    private readonly repo: Repository,
    private readonly wire: Wire,
    private readonly o: ReceiveOptions,
  ) {
    this.trace = new PacketTrace(repo.ctx, "receive-pack");
    this.fsck = readFsckSettings(repo, "receive");
    this.view = new RefView(repo, "receive");
    this.nonces = new NonceMaker(repo);
    this.atomicOffered = repo.config.bool("receive.advertiseatomic", true);
    this.optionsOffered = repo.config.bool("receive.advertisepushoptions", false);
  }

  // ---- announcing

  async advertise(version: 0 | 1): Promise<void> {
    const { repo, view, wire } = this;
    const w = new PacketWriter(this.trace);
    if (version === 1) w.line("version 1\n");
    const id = identityCaps(repo);
    const caps = [
      "report-status report-status-v2 delete-refs side-band-64k quiet",
      this.atomicOffered && "atomic",
      repo.config.bool("repack.usedeltabaseoffset", true) && "ofs-delta",
      this.nonces.issued !== null && `push-cert=${this.nonces.issued}`,
      this.optionsOffered && "push-options",
      id.session,
      `object-format=${repo.algo.name}`,
      id.agent,
    ].filter((c) => c);
    let extra = "\0" + caps.join(" ");
    const show = (oid: Oid, name: BStr): void => {
      w.line(`${oid} ${name}${extra}\n`);
      extra = "";
    };
    const known = new Set(view.list().map((r) => r.oid!));
    // Of what lies outside the namespace and in alternates, only the ids matter.
    const have = (oid: Oid): void => {
      if (known.has(oid)) return;
      known.add(oid);
      show(oid, ".have");
    };
    for (const r of repo.refs.list()) {
      const name = view.strip(r.name);
      if (view.hidden(name, r.name)) continue;
      if (name === null) have(r.oid!);
      else show(r.oid!, name);
    }
    alternateTips(repo).forEach(have);
    if (extra) show(repo.algo.nullOid, "capabilities^{}");
    for (const s of repo.shallow) w.line(`shallow ${s}\n`);
    w.flush();
    wire.write(w.take());
    await wire.flush();
  }

  // ---- one push

  async serve(): Promise<void> {
    const reader = new PacketReader(this.wire.source, this.trace);
    this.req = await readPushRequest(reader, this.repo.algo);
    const { features, commands } = this.req;
    if (!commands.length) return;
    this.commands = commands;
    const { ctx } = this.repo;
    const has = (f: BStr): boolean => features.has(f);
    this.atomic = this.atomicOffered && has("atomic");
    this.quiet = has("quiet");
    this.band = has("side-band-64k") ? 65520 : 0;
    const sid = [...features].find((f) => f.startsWith("session-id="));
    if (sid) ctx.trace.data("transfer", "client-sid", sid.slice(11));
    if (this.band) this.messages = new BandOutput((data) => this.send(2, data));
    const voice = this.messages ? ctx.derive({ stderr: this.messages }) : ctx;
    this.say = { error: (m) => voice.error(m), warning: (m) => voice.warning(m) };
    if (this.optionsOffered && has("push-options")) this.pushOptions = await readPushOptions(reader);
    if (this.req.certificate !== null) this.checkPushOptions(this.req.certificate);

    if (commands.some((c) => !isDelete(c))) await this.takeObjects(reader);
    const alive = this.keepAlive();
    try {
      await this.execute();
      await this.report();
      await this.afterwards();
    } finally {
      alive();
      this.quarantine?.finish();
    }
    if (this.band) this.wire.write(unbin("0000"));
  }

  private send(band: number, data: Uint8Array): void {
    this.lastSent = Date.now();
    this.wire.write(sideband(band, data, this.band, this.trace));
  }

  /** Keep the connection busy while hooks take their time. Returns the way to stop. */
  private keepAlive(): () => void {
    const every = this.repo.config.int("receive.keepalive", 5) * 1000;
    if (!this.band || every <= 0) return () => {};
    this.lastSent = Date.now();
    const t = setInterval(() => {
      if (Date.now() - this.lastSent < every) return;
      this.send(2, new Uint8Array(0));
      void this.wire.flush();
    }, every);
    return () => clearInterval(t);
  }

  private checkPushOptions(certificate: BStr): void {
    const signed = certificateHeader(certificate, "push-option");
    const given = this.pushOptions ?? [];
    if (signed.length !== given.length || signed.some((s, i) => s !== given[i])) this.failAll("inconsistent push options");
  }

  private failAll(why: BStr): void {
    for (const c of this.commands) c.problem ??= why;
  }

  private async takeObjects(reader: PacketReader): Promise<void> {
    const { repo } = this;
    try {
      this.quarantine = Quarantine.create(repo, "incoming");
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.unpackStatus = e.message;
      return;
    }
    const err = this.messages ?? repo.ctx.stderr;
    // Commits without their parents are fine where the client says that its history ends.
    const { shallow } = this.req;
    const file = shallow.length ? extendedShallow(repo, shallow) : null;
    const target = file ? repo.withEnv({ GIT_SHALLOW_FILE: file.path }) : repo;
    this.unpackStatus = await receiveObjects(target, reader.rest(), { objectDir: this.quarantine.dir, progress: this.quiet ? null : err, err, fsck: this.fsck });
    file?.remove();
    await this.wire.flush();
  }

  private async execute(): Promise<void> {
    const { commands, req, repo } = this;
    const { ctx } = repo;
    if (this.unpackStatus !== null) return this.failAll("unpacker error");
    const env = this.quarantine?.env ?? {};
    const inside = this.quarantine ? repo.withEnv(env) : repo;
    const roots = this.quarantine && req.shallow.length ? newRoots(inside, commands, (c) => (c.problem !== null || isDelete(c) ? null : c.new), req.shallow) : new Map<PushCommand, Oid[]>();
    if (this.quarantine && !this.o.skipConnectivityCheck) await this.checkConnectivity(env, [...roots.values()].flat());

    const { base } = this.view;
    for (const c of commands) {
      if (c.problem === null && this.view.hidden(c.ref, base + c.ref)) c.problem = isDelete(c) ? "deny deleting a hidden ref" : "deny updating a hidden ref";
    }
    const rules = new HookRules(repo);
    for (const c of commands) c.toHook = c.problem === null && rules.covers(c);

    if (req.certificate !== null) this.certificate = certificateEnv(inside, req.certificate, this.nonces, !!this.o.stateless);
    if (commands.every((c) => c.problem !== null)) return;
    const r = await this.hook("pre-receive", [], { stdin: () => this.feed(), env: { ...env, ...this.certificate, ...this.optionEnv() } });
    if (r) return this.failAll("pre-receive hook declined");
    if (this.quarantine && !this.quarantine.release(`receive-pack ${ctx.platform.pid()} on ${ctx.platform.hostname()}`)) return this.failAll("unable to migrate objects to permanent storage");
    this.checkAliases();

    const forHook = commands.some((c) => c.toHook && c.problem === null);
    if (forHook) {
      for (const c of commands) c.toHook &&= c.problem === null;
      const ok = await runProcReceive(repo, commands, { atomic: this.atomic, pushOptions: this.pushOptions, hook: this.hookOptions({}), error: (m) => this.say.error(m) });
      const all = this.atomic && commands.some((c) => c.toHook && c.problem !== null);
      if (!ok || all) for (const c of commands) if (c.problem === null && (c.toHook || this.atomic)) c.problem = "fail to run proc-receive hook";
    }

    const push = new PushRules(repo, base, this.say);
    const mine = commands.filter((c) => !c.toHook && !c.alias);
    if (this.atomic) await this.changeAll(push, mine, roots);
    else {
      await this.changeEach(push, mine.filter(isDelete), roots);
      await this.changeEach(push, mine.filter((c) => !isDelete(c)), roots);
    }
  }

  /** Check everything at once, and only when that fails find out what is to blame. */
  private async checkConnectivity(env: Record<string, BStr>, roots: readonly Oid[]): Promise<void> {
    const { repo } = this;
    const file = roots.length ? extendedShallow(repo, roots) : null;
    const known = { hiddenFrom: "receive" as const, env: file ? { ...env, GIT_SHALLOW_FILE: file.path } : env };
    try {
      const all = this.commands.filter((c) => c.problem === null && !isDelete(c)).map((c) => c.new);
      if (await checkConnected(repo, all, { ...known, stderr: this.messages ?? "inherit" })) return;
      for (const c of this.commands) {
        if (c.problem === null && !isDelete(c) && !(await checkConnected(repo, [c.new], known))) c.problem = "missing necessary objects";
      }
    } finally {
      file?.remove();
    }
  }

  // ---- changing refs

  /** A symbolic ref and its target may both be given, if they agree. */
  private checkAliases(): void {
    const { repo, view } = this;
    const names = new Revisions(repo);
    const byName = new Map(this.commands.map((c) => [c.ref, c]));
    const short = (oid: Oid): BStr => names.abbrev(oid);
    for (const c of this.commands) {
      if (c.problem !== null || !repo.refs.symref(view.base + c.ref)) continue;
      const end = repo.refs.resolve(view.base + c.ref)!.name;
      const target = view.strip(end);
      if (target === null) {
        this.say.error(`refusing update to broken symref '${c.ref}'`);
        c.problem = "broken symref";
        continue;
      }
      const other = byName.get(target);
      if (!other || other === c) continue;
      if (other.old === c.old && other.new === c.new) c.alias = true;
      else {
        this.say.error(`refusing inconsistent update between symref '${c.ref}' (${short(c.old)}..${short(c.new)}) and its target '${target}' (${short(other.old)}..${short(other.new)})`);
        c.problem = other.problem = "inconsistent aliased update";
      }
    }
  }

  /** Whether a command may go ahead, as far as settings and the update hook are concerned. */
  private async allowed(rules: PushRules, c: PushCommand, roots: ReadonlyMap<PushCommand, Oid[]>): Promise<boolean> {
    const { repo } = this;
    const verdict = rules.check(c);
    c.problem = verdict.problem;
    if (c.problem !== null) return false;
    const roof = roots.get(c);
    if (roof?.length) {
      if (!repo.config.bool("receive.shallowupdate", false)) {
        c.problem = "shallow update not allowed";
        return false;
      }
      addShallow(repo, roof);
    }
    const r = await this.hook("update", [c.ref, c.old, c.new], {});
    if (r) {
      this.say.error(`hook declined to update ${c.ref}`);
      c.problem = "hook declined";
      return false;
    }
    if (verdict.after) c.problem = await verdict.after();
    return c.problem === null;
  }

  private async changeEach(rules: PushRules, commands: readonly PushCommand[], roots: ReadonlyMap<PushCommand, Oid[]>): Promise<void> {
    const t = this.repo.refs.transaction({ batch: true });
    const going: PushCommand[] = [];
    for (const c of commands) {
      if (c.problem === null && (await this.allowed(rules, c, roots)) && this.queue(t, c)) going.push(c);
    }
    if (!going.length) return;
    try {
      t.commit();
    } catch (e) {
      if (!(e instanceof GitError) || e.code === "HOOK_REJECTED") throw e;
      this.say.error(e.message);
      for (const c of going) c.problem = "failed to update refs";
      return;
    }
    for (const [name, e] of t.rejected) {
      this.say.error(e.message);
      const c = going.find((x) => this.view.base + x.ref === name);
      if (c) c.problem = e.reason;
    }
  }

  private async changeAll(rules: PushRules, commands: readonly PushCommand[], roots: ReadonlyMap<PushCommand, Oid[]>): Promise<void> {
    const t = this.repo.refs.transaction();
    let ok = true;
    for (const c of commands) {
      if (!ok) break;
      if (c.problem !== null) continue;
      ok = (await this.allowed(rules, c, roots)) && this.queue(t, c);
    }
    if (!ok) return this.failAll("atomic push failure");
    try {
      t.commit();
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.say.error(e.message);
      this.failAll("atomic transaction failed");
    }
  }

  private queue(t: ReturnType<Repository["refs"]["transaction"]>, c: PushCommand): boolean {
    const { repo } = this;
    const name = this.view.base + c.ref;
    if (!isDelete(c)) {
      t.update(name, c.new, c.old, { message: "push" });
      return true;
    }
    if (repo.odb.has(c.old)) {
      t.delete(name, c.old, { message: "push" });
      return true;
    }
    if (repo.refs.readRaw(name)) this.say.warning("allowing deletion of corrupt ref");
    else {
      this.say.warning("deleting a non-existent ref");
      c.nothing = true;
    }
    t.delete(name, undefined, { message: "push" });
    return true;
  }

  // ---- hooks

  private hookOptions(o: HookStreamOptions): HookStreamOptions {
    return this.messages
      ? {
          ...o,
          onOutput: async (data) => {
            this.send(2, data);
            await this.wire.flush();
          },
        }
      : o;
  }

  private async hook(name: BStr, args: readonly BStr[], o: HookStreamOptions): Promise<number | null> {
    if (!this.messages) this.repo.ctx.stderr.flush();
    return runHookLive(this.repo, name, args, this.hookOptions(o));
  }

  private optionEnv(): Record<string, BStr> {
    const list = this.pushOptions ?? [];
    const env: Record<string, BStr> = { GIT_PUSH_OPTION_COUNT: String(list.length) };
    list.forEach((p, i) => (env[`GIT_PUSH_OPTION_${i}`] = p));
    return env;
  }

  /** Input for pre-receive and post-receive. */
  private feed(done = false): BStr {
    let out = "";
    for (const c of this.commands) {
      if (c.problem !== null || (done && c.nothing)) continue;
      const all: PushOutcome[] = done && c.outcomes.length ? c.outcomes : [{}];
      for (const r of all) out += `${r.old ?? c.old} ${r.new ?? c.new} ${r.ref ?? c.ref}\n`;
    }
    return out;
  }

  // ---- telling the client

  private async report(): Promise<void> {
    const { features } = this.req;
    const v2 = features.has("report-status-v2");
    if (!v2 && !features.has("report-status")) return;
    let text = this.reportText(v2);
    const { repo } = this;
    const script = repo.ctx.canSpawn ? hookScript({ ctx: repo.ctx, config: repo.config, repo }, "receive-report") : null;
    if (script !== null) {
      const { live, trace } = startHook(repo, { name: null, command: script, scope: "", disabled: false, parallel: false }, "receive-report", [], this.hookOptions({}), "pipe", "pipe");
      const feed = live.stdin!.write(text).then(() => live.stdin!.end()).catch(() => {});
      const noise = (async () => {
        if (live.stderr) for (let b = await live.stderr.read(); b !== null; b = await live.stderr.read()) this.send(2, b);
      })();
      const edited = await drain(live.stdout!);
      await Promise.all([feed, noise]);
      const { status } = await live.wait();
      trace.exit(live.pid, status);
      if (status === 0) text = edited;
      else {
        for (const c of this.commands) c.problem = "receive-report hook failed";
        text = this.reportText(v2);
      }
    }
    if (!this.band) this.wire.write(text);
    else for (let at = 0; at < text.length; at += MAX_DATA) this.send(1, text.subarray(at, at + MAX_DATA));
    await this.wire.flush();
  }

  private reportText(v2: boolean): Uint8Array {
    const w = new PacketWriter(this.trace);
    w.line(`unpack ${this.unpackStatus ?? "ok"}\n`);
    for (const c of this.commands) {
      if (c.problem !== null) {
        w.line(`ng ${c.ref} ${c.problem}\n`);
        continue;
      }
      if (!v2 || !c.outcomes.length) {
        w.line(`ok ${c.ref}\n`);
        continue;
      }
      for (const r of c.outcomes) {
        w.line(`ok ${c.ref}\n`);
        if (r.ref !== undefined) w.line(`option refname ${r.ref}\n`);
        if (r.old !== undefined) w.line(`option old-oid ${r.old}\n`);
        if (r.new !== undefined) w.line(`option new-oid ${r.new}\n`);
        if (r.forced) w.line("option forced-update\n");
      }
    }
    return w.flush().take();
  }

  private async afterwards(): Promise<void> {
    const { repo, commands } = this;
    const { ctx, config } = repo;
    const feed = this.feed(true);
    if (feed) await this.hook("post-receive", [], { stdin: feed, env: { ...this.certificate, ...this.optionEnv() } });
    const done = commands.filter((c) => c.problem === null && !c.nothing);
    const changed = done.map((c) => c.ref);
    const oid = (o: Oid): string | null => (isNullOid(o) ? null : o);
    if (done.length) ctx.onReceived?.(done.map((c) => ({ ref: toText(c.ref), oldOid: oid(c.old), newOid: oid(c.new) })));
    if (changed.length) await this.hook("post-update", changed, {});
    if (config.bool("receive.autogc", true)) await autoMaintenance(repo, true, this.messages ? { stderr: this.messages } : {});
    if (config.bool("receive.updateserverinfo", false)) await runGit(ctx, ["update-server-info"], { stderr: this.messages ?? "inherit" });
  }
}

