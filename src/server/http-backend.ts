import type { Context } from "../context.js";
import { parseInteger } from "../config/config.js";
import { serveArchive } from "../archive/remote.js";
import { InflateTruncated } from "../platform/zlib/inflate.js";
import type { ByteSource } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { asChild } from "../transport/take-pack.js";
import { PacketWriter } from "../transport/pktline.js";
import { urlDecode } from "../transport/url.js";
import { unbin, type BStr } from "../util/bytes.js";
import { formatDate } from "../util/date.js";
import { fatal, GitError, isErrno, strerror } from "../util/errors.js";
import { exists } from "../util/fsutil.js";
import { Input } from "../util/io.js";
import { requestedVersion } from "./protocol.js";
import { receivePack } from "./receive-pack.js";
import { RefView } from "./ref-view.js";
import { openServed } from "./served-repo.js";
import { wireOutput } from "./service.js";
import { uploadPack } from "./upload-pack.js";
import type { Wire } from "./wire.js";

/** One HTTP request for something in a repository. Who asks and from where is in the environment, as for CGI programs. */
export interface HttpCall {
  method: BStr;
  /** As in the request line: "HTTP/1.1". */
  protocol: BStr;
  /** The file on this machine that the address stands for. */
  path: BStr;
  query: BStr;
  type: BStr;
  encoding: BStr;
  /** Content-Length, when there is one. */
  length: BStr | null;
  body: ByteSource;
  /** Somebody else has decided that this may be done, whatever the repository says. */
  granted?: boolean | undefined;
}

/** Where the answer goes: a status if it is not 200, headers, `start()`, then the body. */
export interface HttpReply {
  status(code: number): void;
  header(name: BStr, value: BStr): void;
  start(): void;
  write(data: Uint8Array): void;
  flush(): Promise<void>;
}

type Service = "upload-pack" | "receive-pack" | "upload-archive";

/** Ends the exchange with an error status that the client gets to see. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    /** For the log of the server. */
    message = "",
    readonly shown = "",
  ) {
    super(message);
  }
}

const YEAR = 31536000;
const LOOSE = /\/objects\/[0-9a-f]{2}\/(?:[0-9a-f]{38}|[0-9a-f]{62})$/;
const PACK = /\/objects\/pack\/pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.(pack|idx)$/;
const SERVICE = /\/git-(upload-pack|receive-pack|upload-archive)$/;
const LISTS = /\/(?:HEAD|info\/refs|objects\/info\/(?:packs|alternates|http-alternates))$/;

/** Splits an address into the repository and what is wanted from it; null for anything that is not served. */
export function splitAddress(path: BStr): { dir: BStr; file: BStr } | null {
  const at = SERVICE.exec(path) ?? LISTS.exec(path) ?? LOOSE.exec(path) ?? PACK.exec(path);
  return at && { dir: path.slice(0, at.index), file: at[0] };
}

/** Answer the call; false when a service broke down after its answer had begun. */
export async function answerHttp(ctx: Context, call: HttpCall, reply: HttpReply): Promise<boolean> {
  let started = false;
  const out: HttpReply = {
    status: (code) => reply.status(code),
    header: (name, value) => reply.header(name, value),
    start: () => ((started = true), reply.start()),
    write: (data) => reply.write(data),
    flush: () => reply.flush(),
  };
  try {
    return await new Exchange(ctx, call, out).answer();
  } catch (e) {
    if (e instanceof Refusal) {
      if (e.message) ctx.err(`${e.message}\n`);
    } else if (e instanceof GitError) {
      if (e.detail !== null) ctx.error(e.detail);
      ctx.report("fatal: ", e.message);
    } else throw e;
    if (!started) {
      out.status(e instanceof Refusal ? e.status : 500);
      noCache(out);
      out.start();
      if (e instanceof Refusal && e.shown) out.write(unbin(e.shown));
    }
    return true;
  } finally {
    await reply.flush();
  }
}

function noCache(out: HttpReply): void {
  out.header("Expires", "Fri, 01 Jan 1980 00:00:00 GMT");
  out.header("Pragma", "no-cache");
  out.header("Cache-Control", "no-cache, max-age=0, must-revalidate");
}

class Exchange {
  private repo!: Repository;
  private offers!: Record<Service | "files", boolean>;

  constructor(
    private readonly ctx: Context,
    private readonly call: HttpCall,
    private readonly out: HttpReply,
  ) {}

  async answer(): Promise<boolean> {
    const { method, path } = this.call;
    const at = splitAddress(path);
    if (!at) throw new Refusal(404, `Request not supported: '${path}'`);
    const { file } = at;
    const service = SERVICE.exec(file)?.[1] as Service | undefined;
    if (service ? method !== "POST" : method !== "GET" && method !== "HEAD") return this.wrongMethod(service ? "POST" : "GET, HEAD");
    this.open(at.dir);
    if (service) return this.serve(service);
    if (file === "/info/refs") return this.refs();
    this.allowFiles();
    if (file === "/objects/info/packs") {
      noCache(this.out);
      this.text(this.repo.odb.packs().filter((p) => p.local).map((p) => `P ${p.name}.pack\n`).join("") + "\n", "text/plain; charset=utf-8");
    } else if (file === "/HEAD") this.head();
    else if (LOOSE.test(file)) await this.file(file, "application/x-git-loose-object", true);
    else if (PACK.test(file)) await this.file(file, `application/x-git-packed-objects${file.endsWith("idx") ? "-toc" : ""}`, true);
    else await this.file(file, "text/plain", false);
    return true;
  }

  private wrongMethod(allowed: BStr): boolean {
    const modern = this.call.protocol === "HTTP/1.1";
    this.out.status(modern ? 405 : 400);
    if (modern) this.out.header("Allow", allowed);
    noCache(this.out);
    this.out.start();
    return true;
  }

  private open(dir: BStr): void {
    const { ctx } = this;
    try {
      this.repo = openServed(ctx, dir);
    } catch (e) {
      if (e instanceof GitError && e.code === "NOT_A_REPOSITORY") throw new Refusal(404, `Not a git repository: '${dir}'`);
      throw e;
    }
    const { granted } = this.call;
    if (!granted && ctx.env["GIT_HTTP_EXPORT_ALL"] === undefined && !exists(ctx.fs, `${this.repo.gitDir}/git-daemon-export-ok`)) throw new Refusal(404, `Repository not exported: '${dir}'`);
    const { config } = this.repo;
    const known = !!ctx.env["REMOTE_USER"];
    const offered = (key: BStr, usual: boolean): boolean => granted || config.bool(key, usual);
    this.offers = {
      files: offered("http.getanyfile", true),
      "upload-pack": offered("http.uploadpack", true),
      "receive-pack": offered("http.receivepack", known),
      "upload-archive": offered("http.uploadarchive", known),
    };
  }

  // ---- plain files

  private allowFiles(): void {
    if (!this.offers.files) throw new Refusal(403, "Unsupported service: getanyfile");
  }

  private text(content: BStr, type: BStr): void {
    this.out.header("Content-Length", String(content.length));
    this.out.header("Content-Type", type);
    this.out.start();
    this.out.write(unbin(content));
  }

  private head(): void {
    const { oid, target } = new RefView(this.repo, "uploadpack").head();
    this.text(oid === null ? "" : target !== null ? `ref: ${target}\n` : `${oid}\n`, "text/plain");
  }

  private async file(name: BStr, type: BStr, forever: boolean): Promise<void> {
    const { repo, out } = this;
    const { fs, clock } = repo.ctx;
    const date = (time: number): BStr => formatDate({ time, tz: 0 }, { type: "rfc", local: false }, clock);
    if (forever) {
      const now = clock.now();
      out.header("Date", date(now));
      out.header("Expires", date(now + YEAR));
      out.header("Cache-Control", `public, max-age=${YEAR}`);
    } else noCache(out);
    let fd: number;
    try {
      fd = fs.open(repo.objectDir + name.slice("/objects".length), "r");
    } catch (e) {
      throw new Refusal(404, `Cannot open '${name.slice(1)}': ${strerror(e)}`);
    }
    try {
      const st = fs.fstat(fd);
      out.header("Content-Length", String(st.size));
      out.header("Content-Type", type);
      out.header("Last-Modified", date(st.mtimeSec));
      out.start();
      for (;;) {
        const part = new Uint8Array(1 << 16);
        const n = fs.read(fd, part, 0, part.length, null);
        if (n === 0) break;
        out.write(part.subarray(0, n));
        await out.flush();
      }
    } finally {
      fs.close(fd);
    }
  }

  // ---- services

  private async refs(): Promise<boolean> {
    const { repo, out } = this;
    const wanted = parameter(this.call.query, "service");
    noCache(out);
    if (wanted === null) {
      this.allowFiles();
      let list = "";
      const { base } = new RefView(repo, "uploadpack");
      for (const { name: full, oid } of repo.refs.list(`${base}refs/`)) {
        if (oid === null) continue;
        const name = full.slice(base.length);
        list += `${oid}\t${name}\n`;
        const peeled = repo.peelTag(oid);
        if (peeled) list += `${peeled}\t${name}^{}\n`;
      }
      this.text(list, "text/plain");
      return true;
    }
    const service = this.enabled(wanted);
    out.header("Content-Type", `application/x-git-${service}-advertisement`);
    out.start();
    const version = requestedVersion(this.client());
    if (version !== 2) out.write(new PacketWriter().line(`# service=git-${service}\n`).flush().take());
    return this.run(service, { read: () => Promise.resolve(null), close() {} }, true);
  }

  private async serve(service: Service): Promise<boolean> {
    const { out, call } = this;
    this.enabled(`git-${service}`);
    const type = `application/x-git-${service}-request`;
    if (call.type !== type) throw new Refusal(415, "", `Expected POST with Content-Type '${type}', but received '${call.type}' instead.\n`);
    noCache(out);
    out.header("Content-Type", `application/x-git-${service}-result`);
    const length = call.length ? Number(call.length) : -1;
    if (call.length && (!/^-?\d+$/.test(call.length) || BigInt(call.length) > 0x7fffffffffffffffn)) throw fatal(`failed to parse CONTENT_LENGTH: ${call.length}`);
    const limit = this.limit();
    out.start();
    let body = length >= 0 ? firstOf(call.body, length) : call.body;
    const zipped = /^(x-)?gzip$/.test(call.encoding);
    if (service !== "receive-pack") {
      if (length > limit) throw fatal(`request was larger than our maximum size (${limit}): ${length}; try setting GIT_HTTP_MAX_REQUEST_BUFFER`);
      const whole = await collect(body, Math.max(limit, 8192));
      if (!whole) throw fatal(`request was larger than our maximum size (${Math.max(limit, 8192)}); try setting GIT_HTTP_MAX_REQUEST_BUFFER`);
      body = given(whole);
    }
    if (zipped) body = given(this.unzip((await collect(body, Infinity))!));
    return this.run(service, body, false);
  }

  /** What was asked for by name, if this repository offers it. */
  private enabled(name: BStr): Service {
    const service = SERVICE.exec(`/${name}`)?.[1] as Service | undefined;
    if (!service) throw new Refusal(403, `Unsupported service: '${name}'`);
    if (!this.offers[service]) throw new Refusal(403, `Service not enabled: '${service}'`);
    return service;
  }

  /** Largest request that is taken in as a whole. */
  private limit(): number {
    const { ctx, config } = this.repo;
    const given = ctx.env["GIT_HTTP_MAX_REQUEST_BUFFER"];
    if (given === undefined) return config.int("http.maxrequestbuffer", 10 * 1024 * 1024);
    const n = parseInteger(given);
    if (typeof n !== "number") throw fatal("failed to parse GIT_HTTP_MAX_REQUEST_BUFFER");
    return n;
  }

  private unzip(data: Uint8Array): Uint8Array {
    try {
      return this.ctx.platform.zlib.gunzip(data);
    } catch (e) {
      if (!data.length || e instanceof InflateTruncated || isErrno(e, "Z_BUF_ERROR")) throw fatal("request ended in the middle of the gzip stream");
      this.ctx.error("inflate: data stream error (incorrect header check)");
      throw fatal("zlib error inflating request, result -3");
    }
  }

  /** The environment that a service program would have. */
  private client(): Context {
    const { ctx } = this.repo;
    const env = { ...ctx.env };
    env["GIT_PROTOCOL"] ??= env["HTTP_GIT_PROTOCOL"];
    const user = env["REMOTE_USER"] || "anonymous";
    env["GIT_COMMITTER_NAME"] ??= user;
    env["GIT_COMMITTER_EMAIL"] ??= `${user}@http.${env["REMOTE_ADDR"] || "(none)"}`;
    return ctx.derive({ env });
  }

  private async run(service: Service, body: ByteSource, advertiseOnly: boolean): Promise<boolean> {
    const ctx = this.client();
    const repo = this.repo.withContext(ctx);
    const wire: Wire = { source: body, write: (data) => this.out.write(data), flush: () => this.out.flush() };
    const o = { version: requestedVersion(ctx), stateless: true, advertiseOnly };
    const argv = ["git", service, ...(service === "upload-archive" ? [] : ["--stateless-rpc"]), ...(advertiseOnly ? ["--http-backend-info-refs"] : []), "."];
    const done = await asChild(ctx, argv, async () => {
      if (service === "upload-pack") await uploadPack(repo, wire, o);
      else if (service === "receive-pack") await receivePack(repo, wire, { ...o, version: o.version === 1 ? 1 : 0 });
      else await serveArchive(ctx.derive({ stdin: Input.fromBytes((await collect(body, Infinity))!), stdout: wireOutput(wire) }), argv.slice(2));
      return true;
    });
    return done !== null;
  }
}

/** The last value of a field in a query string. */
function parameter(query: BStr, name: BStr): BStr | null {
  let value: BStr | null = null;
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    if (urlDecode(eq < 0 ? part : part.slice(0, eq), true) === name) value = eq < 0 ? "" : urlDecode(part.slice(eq + 1), true);
  }
  return value;
}

function given(data: Uint8Array): ByteSource {
  let rest: Uint8Array | null = data.length ? data : null;
  return {
    read() {
      const r = rest;
      rest = null;
      return Promise.resolve(r);
    },
    close() {},
  };
}

function firstOf(source: ByteSource, length: number): ByteSource {
  let left = length;
  return {
    async read() {
      if (left <= 0) return null;
      const got = await source.read();
      if (!got) return null;
      const part = got.length > left ? got.subarray(0, left) : got;
      left -= part.length;
      return part;
    },
    close: () => source.close(),
  };
}

/** Everything, or null when it is more than `most` bytes. */
async function collect(source: ByteSource, most: number): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let part = await source.read(); part; part = await source.read()) {
    size += part.length;
    if (size > most) return null;
    parts.push(part.slice());
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}
