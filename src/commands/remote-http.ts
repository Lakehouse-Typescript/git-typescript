import type { Invocation } from "../cli/command.js";
import { HttpFailure } from "../http/client.js";
import { Download } from "../http/pack-download.js";
import { SHA1 } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { protectedConfig } from "../setup.js";
import { preferredVersion } from "../transport/connect.js";
import type { FetchPackOptions } from "../transport/fetch-common.js";
import { sought } from "../transport/fetch-pack.js";
import { versionOf } from "../transport/http-service.js";
import { HttpTransport } from "../transport/http.js";
import { relayRequests } from "../transport/http-relay.js";
import { checkPush, parseLease, type Lease } from "../transport/push-check.js";
import { findSources, matchPush, type PushStatus, type PushUpdate } from "../transport/push-match.js";
import { parseRefspecs } from "../transport/refspec.js";
import type { RemoteRef } from "../transport/remote-refs.js";
import { remotesOf, type Remote } from "../transport/remote.js";
import type { SignPolicy } from "../transport/send-pack.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { quotePath, unquoteC } from "../util/quote.js";

const ABILITIES = ["stateless-connect", "fetch", "get", "option", "push", "check-connectivity", "object-format"];

/** Serve the commands that gitremote-helpers(7) describes, for a repository on a web server. */
export async function remoteHttp(c: Invocation): Promise<number> {
  const { ctx } = c;
  const [name, given] = c.args;
  if (name === undefined) {
    ctx.error("remote-curl: usage: git remote-curl <remote> [<url>]");
    return 1;
  }
  const repo = c.maybeRepo;
  const remote = repo ? remotesOf(repo).get(name) : null;
  const url = given ?? remote?.urls[0] ?? name;
  return new Server(c, repo, remote, url.endsWith("/") ? url : `${url}/`).run();
}

class Server {
  private readonly fetching: Partial<FetchPackOptions> = {};
  private readonly settings = { verbosity: 1, progress: false, dryRun: false, checkConnectivity: false, cloning: false, objectFormat: false, atomic: false, forceIfIncludes: false, signed: "no" as SignPolicy, family: undefined as 4 | 6 | undefined, thin: true };
  private readonly leases: Lease[] = [];
  private readonly pushOptions: BStr[] = [];
  private transport: HttpTransport | null = null;

  constructor(
    private readonly c: Invocation,
    private readonly repo: Repository | null,
    private readonly remote: Remote | null,
    private readonly url: BStr,
  ) {}

  private get http(): HttpTransport {
    const { c, repo, settings: s } = this;
    const by = { ctx: c.ctx, config: repo?.config ?? protectedConfig(c.ctx), repo };
    return (this.transport ??= new HttpTransport(by, this.url, { who: "git", family: s.family, verbose: s.verbosity - 1, quiet: s.verbosity === 0, progress: s.progress }, this.remote));
  }

  async run(): Promise<number> {
    const { stdin, stdout } = this.c.ctx;
    try {
      // The address has to make sense in any case.
      void this.http;
      this.transport = null;
      for (let l = stdin.readLine(); l !== null; l = stdin.readLine()) {
        if (l === "") return 0;
        if (await this.serve(l)) return 0;
        stdout.flush();
      }
      return 1;
    } finally {
      await this.transport?.close();
    }
  }

  /** Returns true when there is nothing left to do. */
  private async serve(line: BStr): Promise<boolean> {
    const { ctx } = this.c;
    if (line === "capabilities") ctx.out(`${ABILITIES.join("\n")}\n\n`);
    else if (line.startsWith("option ")) this.option(line.slice(7));
    else if (line.startsWith("list")) await this.list(line === "list for-push");
    else if (line.startsWith("fetch ")) await this.fetch(this.batch(line, "fetch "));
    else if (line.startsWith("push ")) await this.push(this.batch(line, "push "));
    else if (line.startsWith("get ")) await this.get(line.slice(4));
    else if (line.startsWith("stateless-connect ")) {
      const done = await relayRequests(ctx, this.http, line.slice(18));
      if (!done) ctx.out("fallback\n");
      return done;
    } else {
      ctx.error(`remote-curl: unknown command '${line}' from git`);
      throw new ExitError(1);
    }
    return false;
  }

  /** The rest of a batch of commands, which ends with an empty line. */
  private batch(first: BStr, word: BStr): BStr[] {
    const out: BStr[] = [];
    for (let l: BStr | null = first; l; l = this.c.ctx.stdin.readLine()) {
      if (!l.startsWith(word)) throw fatal(`http transport does not support ${l}`, "PROTOCOL_ERROR");
      out.push(l.slice(word.length));
    }
    return out;
  }

  private option(text: BStr): void {
    const { ctx } = this.c;
    const space = text.indexOf(" ");
    const [name, value] = space < 0 ? [text, "true"] : [text.slice(0, space), text.slice(space + 1)];
    const r = this.set(name, value);
    ctx.out(r === null ? "unsupported\n" : r ? "ok\n" : "error invalid value\n");
  }

  /** null for options that are not known, false for bad values. */
  private set(name: BStr, value: BStr): boolean | null {
    const { settings: s, fetching: f } = this;
    const flag = (put: (on: boolean) => void): boolean => {
      if (value !== "true" && value !== "false") return false;
      put(value === "true");
      return true;
    };
    const number = (put: (n: number) => void): boolean => {
      if (!/^[0-9]+$/.test(value)) return false;
      put(Number(value));
      return true;
    };
    const take = (put: () => void): boolean => {
      put();
      return true;
    };
    switch (name) {
      case "verbosity": return number((n) => (s.verbosity = n));
      case "progress": return flag((on) => (s.progress = on));
      case "depth": return number((n) => (f.depth = n));
      case "deepen-since": return take(() => (f.since = value));
      case "deepen-not": return take(() => (f.not = [...(f.not ?? []), value]));
      case "deepen-relative": return flag((on) => (f.deepenRelative = on));
      case "followtags": return flag((on) => (f.includeTag = on));
      case "dry-run": return flag((on) => (s.dryRun = on));
      case "check-connectivity": return flag((on) => (s.checkConnectivity = on));
      case "cloning": return flag((on) => (s.cloning = on));
      case "update-shallow": return flag((on) => (f.updateShallow = on));
      case "cas": return take(() => this.leases.push(parseLease(this.needRepo(), value)));
      case "force-if-includes": return flag((on) => (s.forceIfIncludes = on));
      case "pushcert":
        if (value !== "true" && value !== "false" && value !== "if-asked") return false;
        return take(() => (s.signed = value === "true" ? "yes" : value === "false" ? "no" : value));
      case "atomic": return flag((on) => (s.atomic = on));
      case "push-option": {
        const plain = value.startsWith('"') ? unquoteC(value)?.value : value;
        if (plain === undefined) throw fatal(`invalid quoting in push-option value: '${value}'`, "INVALID_ARGUMENT");
        return take(() => this.pushOptions.push(plain));
      }
      case "family":
        if (value !== "ipv4" && value !== "ipv6" && value !== "all") return false;
        return take(() => (s.family = value === "all" ? undefined : value === "ipv4" ? 4 : 6));
      case "from-promisor": return take(() => (f.promisor = true));
      case "refetch": return take(() => (f.refetch = true));
      case "filter": return take(() => (f.filter = value));
      case "thin": return flag((on) => (s.thin = on));
      case "object-format":
        if (value !== "true") throw fatal(`unknown value for object-format: ${value}`, "INVALID_ARGUMENT");
        return take(() => (s.objectFormat = true));
      default: return null;
    }
  }

  private needRepo(): Repository {
    return this.repo ?? this.c.repo;
  }

  private async version(): Promise<number> {
    const { at, by } = this.http;
    return versionOf(await at.discover("git-upload-pack", preferredVersion(by.ctx, by.config)));
  }

  private async list(push: boolean): Promise<void> {
    const { ctx } = this.c;
    // Those who speak the second version connect instead.
    if (!push && (await this.version()) === 2) return ctx.out("\n");
    const refs = push ? await this.http.listForPush() : await this.http.listRefs();
    if (this.settings.objectFormat) ctx.out(`:object-format ${(this.http.algo ?? SHA1).name}\n`);
    for (const r of refs) ctx.out((r.target === undefined ? `${r.oid} ${r.name}\n` : `@${r.target} ${r.name}\n`) + (r.peeled ? `${r.peeled} ${r.name}^{}\n` : ""));
    ctx.out("\n");
  }

  private async fetch(lines: BStr[]): Promise<void> {
    const { ctx } = this.c;
    const { settings: s, fetching } = this;
    const repo = this.needRepo();
    const wanted = lines.map((l) => {
      const oid = l.slice(0, repo.algo.hexsz);
      if (!new RegExp(`^[0-9a-f]{${repo.algo.hexsz}}$`).test(oid) || (l.length > oid.length && l[oid.length] !== " ")) throw fatal(`protocol error: expected sha/ref, got '${l}'`, "PROTOCOL_ERROR");
      if (l.length === oid.length) throw fatal("cannot fetch by sha1 over smart http", "UNSUPPORTED");
      return sought(l.slice(oid.length + 1), oid, false);
    });
    const got = await this.http.fetch(wanted, {
      who: "fetch-pack",
      thin: true,
      lock: true,
      ...fetching,
      cloning: s.cloning,
      selfContained: s.checkConnectivity,
      progress: s.progress,
      quiet: s.verbosity === 0,
      verbose: s.verbosity > 2,
    });
    if (got.failed) throw new ExitError(128);
    for (const p of got.packs) if (p.kept) ctx.out(`lock ${p.base}.keep\n`);
    if (s.checkConnectivity && got.connected) ctx.out("connectivity-ok\n");
    ctx.out("\n");
  }

  private async push(specs: BStr[]): Promise<void> {
    const { ctx } = this.c;
    const { settings: s } = this;
    const repo = this.needRepo();
    const parsed = parseRefspecs(specs, "push");
    const theirs = await this.http.listForPush();
    const sources = findSources(repo, parsed);
    const updates = sources && matchPush(repo, theirs, parsed, sources, {});
    if (!updates) throw fatal("the remote end hung up unexpectedly", "REMOTE_ERROR");
    checkPush(repo, updates, { leases: this.leases, ifIncludes: s.forceIfIncludes, tracking: this.remote?.fetchSpecs ?? [], canDelete: this.http.canDelete });
    const sent = await this.http.push(updates, {
      who: "send-pack",
      url: this.url,
      quiet: s.verbosity === 0,
      progress: s.progress,
      thin: s.thin,
      dryRun: s.dryRun,
      atomic: s.atomic,
      signed: s.signed,
      pushOptions: this.pushOptions,
    });
    if (!sent && updates.every((u) => u.status === "none" || u.status === "up-to-date")) throw new ExitError(128);
    if (updates.every((u) => u.status === "up-to-date")) ctx.err("Everything up-to-date\n");
    ctx.out(report(theirs, updates) + "\n");
    if (!sent || updates.some((u) => u.status !== "ok" && u.status !== "up-to-date" && !(s.dryRun && u.status === "none"))) {
      ctx.stdout.flush();
      throw new ExitError(128);
    }
  }

  private async get(text: BStr): Promise<void> {
    const { ctx } = this.c;
    const space = text.indexOf(" ");
    if (space < 0) throw fatal("protocol error: expected '<url> <path>', missing space", "PROTOCOL_ERROR");
    const url = text.slice(0, space);
    const path = ctx.abs(text.slice(space + 1));
    try {
      (await Download.start(ctx, this.http.at.client, url, `${path}.temp`)).moveTo(path);
    } catch (e) {
      throw e instanceof HttpFailure ? fatal(`failed to download file at URL '${url}'`, "REMOTE_ERROR") : e;
    }
    ctx.out("\n");
  }
}

const REASONS: Partial<Record<PushStatus, BStr>> = {
  "non-fast-forward": "non-fast forward",
  "fetch-first": "fetch first",
  "needs-force": "needs force",
  "already-exists": "already exists",
  stale: "stale info",
  "updated-since": "remote ref updated since checkout",
  "no-delete": "remote does not support deleting refs",
  waiting: "expecting report",
};

/** One line for each ref of the server, those that nobody asked about included. */
function report(theirs: readonly RemoteRef[], updates: readonly PushUpdate[]): BStr {
  const left = new Set(updates);
  let out = "";
  const tell = (u: PushUpdate): void => {
    left.delete(u);
    if (u.status === "atomic") return;
    const why = u.message !== null ? quotePath(u.message) : (REASONS[u.status] ?? "");
    if (u.status === "ok" || u.status === "none") out += `ok ${u.name}\n`;
    else if (u.status === "up-to-date") out += `ok ${u.name} up to date\n`;
    else out += `error ${u.name}${why ? ` ${why}` : ""}\n`;
    if (u.status !== "ok") return;
    for (const r of u.reports) {
      if (r.name !== undefined) out += `option refname ${r.name}\n`;
      if (r.old !== undefined) out += `option old-oid ${r.old}\n`;
      if (r.new !== undefined) out += `option new-oid ${r.new}\n`;
      if (r.forced) out += "option forced-update\n";
    }
  };
  for (const r of theirs) {
    const u = updates.find((x) => x.name === r.name);
    if (u) tell(u);
    else out += `error ${r.name} no match\n`;
  }
  for (const u of left) tell(u);
  return out;
}
