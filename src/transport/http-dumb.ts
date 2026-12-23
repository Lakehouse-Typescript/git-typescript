import { HttpFailure, NO_CACHE } from "../http/client.js";
import { ObjectWalker } from "../http/walker.js";
import { SHA1, SHA256, type HashAlgo } from "../objects/hash.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import type { Party } from "./capability.js";
import { isDeepening, type FetchPackOptions, type FetchPackResult, type Sought } from "./fetch-common.js";
import type { HttpRemote } from "./http-service.js";
import { drain, noSubservice } from "./pktline.js";
import type { PushUpdate } from "./push-match.js";
import type { RemoteRef } from "./remote-refs.js";
import type { SendPackOptions } from "./send-pack.js";
import type { Transport } from "./transport.js";

/** A repository on a web server that only hands out files. */
export class DumbHttp implements Transport {
  readonly url: BStr;
  readonly canDelete = true;

  private constructor(
    private readonly by: Party,
    private readonly at: HttpRemote,
    private readonly refs: RemoteRef[],
    readonly algo: HashAlgo,
  ) {
    this.url = at.url;
  }

  /** `list` is what the server has at info/refs. */
  static async open(by: Party, at: HttpRemote, list: Uint8Array): Promise<DumbHttp> {
    const refs: RemoteRef[] = [];
    let algo = SHA1;
    for (const line of bin(list).split("\n").slice(0, -1)) {
      const m = /^([0-9a-f]{64}|[0-9a-f]{40})\t([^]*?)\r?$/.exec(line);
      if (!m) throw fatal(`${at.shown}info/refs not valid: is this a git repository?`, "PROTOCOL_ERROR");
      const oid = m[1]!;
      const name = m[2]!;
      if (oid.length === 64) algo = SHA256;
      const last = refs[refs.length - 1];
      if (last && `${last.name}^{}` === name) last.peeled = oid;
      else refs.push({ name, oid });
    }
    const head = await headOf(at, refs);
    return new DumbHttp(by, at, head ? [head, ...refs] : refs, algo);
  }

  listRefs(): Promise<RemoteRef[]> {
    return Promise.resolve(this.refs);
  }
  listForPush(): Promise<RemoteRef[]> {
    return Promise.resolve(this.refs.filter((r) => r.name !== "HEAD"));
  }

  async fetch(sought: Sought[], o: FetchPackOptions): Promise<FetchPackResult> {
    const { repo, ctx } = this.by;
    if (!repo) throw fatal("not a git repository", "NOT_A_REPOSITORY");
    if (isDeepening(o)) throw fatal("dumb http transport does not support shallow capabilities", "UNSUPPORTED");
    const walker = new ObjectWalker(repo, this.at.client, this.at.base, { verbose: (this.at.o.verbose ?? 0) >= 3 });
    if (!(await walker.fetch(sought.map((s) => s.oid)))) {
      ctx.error("fetch failed.");
      throw new ExitError(128);
    }
    for (const s of sought) s.status = "found";
    return { refs: sought.map((s) => ({ name: s.name, oid: s.oid })), packs: [], connected: false };
  }

  negotiate(): Promise<null> {
    this.by.ctx.warning("protocol does not support --negotiate-only, exiting");
    return Promise.resolve(null);
  }
  objectInfo(): Promise<never> {
    return Promise.reject(fatal("object-info requires protocol v2", "UNSUPPORTED"));
  }
  /** Works where the server lets us change its files. */
  openArchiver(): Promise<never> {
    return Promise.reject(noSubservice("git-upload-archive"));
  }

  async push(updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean | null> {
    const { repo, ctx } = this.by;
    if (!repo) throw fatal("not a git repository", "NOT_A_REPOSITORY");
    const { davPush } = await import("../http/push.js");
    const todo = updates.filter((u) => u.status === "none");
    if (!todo.length) return true;
    const specs = todo.map((u) => `${u.force || u.forced ? "+" : ""}${u.from ?? ""}:${u.name}`);
    const status = await davPush(repo, this.at.client, this.at.base, specs, {
      verbose: (this.at.o.verbose ?? 0) > 0,
      dryRun: !!o.dryRun,
      tell: (name, result, why) => {
        const u = todo.find((x) => x.name === name);
        if (!u) return;
        if (result === "ok") u.status = why === "up to date" ? "up-to-date" : "ok";
        else if (why === "non-fast forward") u.status = "non-fast-forward";
        else {
          u.status = "refused";
          u.message = why ?? null;
        }
      },
    });
    if (status === 0) return true;
    ctx.report("fatal: ", "git-http-push failed");
    return false;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

async function headOf(at: HttpRemote, refs: readonly RemoteRef[]): Promise<RemoteRef | null> {
  let text: BStr;
  try {
    text = bin(await drain((await at.client.ask({ url: `${at.base}HEAD`, base: at.base.length, headers: NO_CACHE })).body)).replace(/\n[^]*/, "");
  } catch (e) {
    if (e instanceof HttpFailure) return null;
    throw e;
  }
  if (text.startsWith("ref: ")) {
    const target = text.slice(5);
    const ref = refs.find((r) => r.name === target);
    return ref ? { name: "HEAD", oid: ref.oid, target } : null;
  }
  return /^([0-9a-f]{64}|[0-9a-f]{40})$/.test(text) ? { name: "HEAD", oid: text } : null;
}
