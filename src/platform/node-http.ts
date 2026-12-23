import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import type { Readable } from "node:stream";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { toText } from "../util/bytes.js";
import { sourceOf } from "./node.js";
import { greetSocks } from "./node-socks.js";
import { HttpError, type ByteSource, type HttpProxy, type HttpRequest, type HttpResponse, type TlsOptions } from "./types.js";

const COULD_NOT_CONNECT = 7;
const PARTIAL = 18;
const TOO_SLOW = 28;
const TLS_FAILED = 35;
const EMPTY_REPLY = 52;
const RECEIVE_FAILED = 56;
const TLS_FILE = 58;
const NOT_VERIFIED = 60;
const BAD_ENCODING = 61;
const CA_FILE = 77;
const PIN_MISMATCH = 90;

/** What is needed to reach a server; equal ones share their connections. */
type Route = Pick<HttpRequest, "tls" | "proxy" | "addresses" | "keepAliveIdle" | "family"> & { secure: boolean };

/** One exchange after the other over connections that stay open in between. */
export function httpClient(): (req: HttpRequest) => Promise<HttpResponse> {
  const agents = new Map<string, http.Agent>();
  return (req) => {
    const secure = req.url.startsWith("https:");
    const { tls, proxy, addresses, keepAliveIdle, family } = req;
    const route = { secure, tls, proxy, addresses, keepAliveIdle, family } as Route;
    const key = JSON.stringify(route);
    let agent = agents.get(key);
    if (!agent) agents.set(key, (agent = new Agent(route)));
    return exchange(req, agent, secure);
  };
}

const info = (o: http.ClientRequestArgs): ((text: string) => void) => (o as { onInfo?: HttpRequest["onInfo"] }).onInfo ?? (() => {});

class Agent extends http.Agent {
  constructor(private readonly route: Route) {
    super({ keepAlive: true });
  }
  override getName(o?: { host?: string | undefined; port?: number | undefined }): string {
    return `${o?.host}:${o?.port}`;
  }
  override createConnection(o: http.ClientRequestArgs, done?: (e: Error | null, s: net.Socket) => void): undefined {
    const { route } = this;
    this.reach(o)
      .then((s) => (route.secure ? secured(s, String(o.host), route.tls ?? {}) : s))
      .then(
        (s) => {
          s.setNoDelay(true);
          done!(null, s);
        },
        (e: Error) => done!(e, undefined as never),
      );
    return undefined;
  }

  /** A connection to the server itself, through the proxy if there is one. */
  private async reach(o: http.ClientRequestArgs): Promise<net.Socket> {
    const { route } = this;
    const { proxy } = route;
    const host = String(o.host);
    const port = Number(o.port);
    if (!proxy) return dial({ host, port, ...route }, info(o));
    let s = await dial({ host: proxy.host, port: proxy.port, path: proxy.path, viaProxy: true, keepAliveIdle: route.keepAliveIdle, family: route.family } as Target, info(o));
    if (proxy.kind === "http" || proxy.kind === "https") {
      if (proxy.kind === "https") s = await secured(s, proxy.host, proxy.tls ?? {});
      return route.secure ? tunnel(s, proxy, host, port) : s;
    }
    return greetSocks(s, proxy, host, port, info(o));
  }
}

interface Target extends Partial<Omit<Route, "secure" | "tls" | "proxy">> {
  host: string;
  port: number;
  path?: string | undefined;
  viaProxy?: boolean;
}

function dial(t: Target, tell: (text: string) => void): Promise<net.Socket> {
  const began = Date.now();
  const { host, port, addresses } = t;
  return new Promise((resolve, reject) => {
    let s: net.Socket;
    if (t.path !== undefined) s = net.connect({ path: toText(t.path) });
    else {
      s = net.connect({
        host: host.replace(/^\[(.*)\]$/, "$1"),
        port,
        family: t.family ?? 0,
        ...(addresses ? { lookup: (_h, o, cb) => {
          const all = addresses.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
          if (o.all) cb(null, all);
          else cb(null, all[0]!.address, all[0]!.family);
        } } : {}),
      });
      if (addresses) tell(`Hostname ${host} was found in DNS cache`);
      s.on("connectionAttempt", (ip: string, p: number, family: number) => tell(`  Trying ${family === 6 ? `[${ip}]` : ip}:${p}...`));
    }
    s.once("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN" || e.code === "ENODATA") return reject(new HttpError(`Could not resolve ${t.viaProxy ? "proxy" : "host"}: ${host}`, t.viaProxy ? 5 : 6));
      const why = e.code === "ETIMEDOUT" ? "Timeout was reached" : "Couldn't connect to server";
      reject(new HttpError(`Failed to connect to ${host} port ${port} after ${Date.now() - began} ms: ${why}`, COULD_NOT_CONNECT));
    });
    s.once("connect", () => {
      s.removeAllListeners("error");
      // Failures later on belong to the exchange that uses the connection.
      s.on("error", () => {});
      s.setKeepAlive(true, (t.keepAliveIdle ?? 60) * 1000);
      tell(`Connected to ${host} (${s.remoteAddress ?? host}) port ${port}`);
      resolve(s);
    });
  });
}

/** Ask a proxy to pass everything on, both ways. */
function tunnel(s: net.Socket, proxy: HttpProxy, host: string, port: number): Promise<net.Socket> {
  const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
  if (proxy.authorization !== undefined) lines.push(`Proxy-Authorization: ${proxy.authorization}`);
  s.write(`${lines.join("\r\n")}\r\nProxy-Connection: Keep-Alive\r\n\r\n`, "latin1");
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const stop = (): void => {
      s.off("data", take);
      s.off("close", closed);
    };
    const closed = (): void => {
      stop();
      reject(new HttpError("Proxy CONNECT aborted", RECEIVE_FAILED));
    };
    const take = (d: Buffer): void => {
      got = Buffer.concat([got, d]);
      const end = got.indexOf("\r\n\r\n");
      if (end < 0) return;
      stop();
      s.pause();
      const [first, ...rest] = got.toString("latin1", 0, end).split("\r\n");
      const status = Number(first!.split(" ")[1]);
      const rawHeaders = rest.map((l): [string, string] => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]);
      if (status >= 200 && status < 300) {
        if (got.length > end + 4) s.unshift(got.subarray(end + 4));
        return resolve(s);
      }
      s.destroy();
      reject(new HttpError(`CONNECT tunnel failed, response ${status}`, RECEIVE_FAILED, { status, rawHeaders }));
    };
    s.on("data", take);
    s.on("close", closed);
  });
}

/** Certificates to trust when none are named: those of the system and those that come with node. */
let defaultRoots: string[] | null = null;
const BUNDLES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];

function trusted(t: TlsOptions): string[] | undefined {
  if (t.caFile === undefined && t.caDir === undefined) {
    if (!defaultRoots) {
      defaultRoots = [...tls.rootCertificates];
      const own = process.env["SSL_CERT_FILE"];
      for (const f of own ? [own] : BUNDLES) {
        try {
          defaultRoots.push(fs.readFileSync(f, "latin1"));
          break;
        } catch {
          // Try the next place.
        }
      }
    }
    return defaultRoots;
  }
  const out: string[] = [];
  if (t.caFile !== undefined) {
    let text = "";
    try {
      text = fs.readFileSync(toText(t.caFile), "latin1");
    } catch {
      // Said below.
    }
    if (!text.includes("-----BEGIN")) throw new HttpError(`error setting certificate verify locations:  CAfile: ${toText(t.caFile)} CApath: ${t.caDir === undefined ? "none" : toText(t.caDir)}`, CA_FILE);
    out.push(text);
  }
  if (t.caDir !== undefined) {
    const dir = toText(t.caDir);
    try {
      for (const f of fs.readdirSync(dir)) if (/\.(?:[0-9]+|pem|crt)$/.test(f)) out.push(fs.readFileSync(`${dir}/${f}`, "latin1"));
    } catch {
      // As good as an empty one.
    }
  }
  return out;
}

function ownCertificate(t: TlsOptions): tls.SecureContextOptions {
  if (t.cert === undefined) return {};
  const file = (path: string, what: string): Buffer => {
    try {
      return fs.readFileSync(toText(path));
    } catch {
      throw new HttpError(`could not load ${what} file ${toText(path)}`, TLS_FILE);
    }
  };
  const pass = t.passphrase === undefined ? {} : { passphrase: toText(t.passphrase) };
  const cert = file(t.cert, "certificate");
  if (t.certType === "P12") return { pfx: cert, ...pass };
  const pem = t.certType === "DER" ? new crypto.X509Certificate(cert).toString() : cert;
  return { cert: pem, key: t.key === undefined ? cert : file(t.key, "private key"), ...pass };
}

function secured(raw: net.Socket, host: string, t: TlsOptions): Promise<tls.TLSSocket> {
  const name = host.replace(/^\[(.*)\]$/, "$1");
  return new Promise((resolve, reject) => {
    const s = tls.connect({
      socket: raw,
      ...(net.isIP(name) ? {} : { servername: name }),
      host: name,
      rejectUnauthorized: t.verify !== false,
      ALPNProtocols: ["http/1.1"],
      ca: trusted(t),
      ...ownCertificate(t),
      ...(t.minVersion ? { minVersion: t.minVersion, maxVersion: t.minVersion } : {}),
      ...(t.ciphers ? { ciphers: t.ciphers } : {}),
    });
    s.once("error", (e: NodeJS.ErrnoException) => reject(tlsError(e, host)));
    s.once("secureConnect", () => {
      if (t.pinnedKey !== undefined && !pinned(s, t.pinnedKey)) {
        s.destroy();
        return reject(new HttpError("SSL: public key does not match pinned public key", PIN_MISMATCH));
      }
      s.removeAllListeners("error");
      s.on("error", () => {});
      resolve(s);
    });
  });
}

function pinned(s: tls.TLSSocket, want: string): boolean {
  const raw = s.getPeerCertificate().raw as Buffer | undefined;
  if (!raw) return false;
  const key = new crypto.X509Certificate(raw).publicKey.export({ type: "spki", format: "der" });
  if (want.startsWith("sha256//")) return want.split(";").includes(`sha256//${crypto.createHash("sha256").update(key).digest("base64")}`);
  try {
    const given = fs.readFileSync(toText(want));
    return key.equals(given) || key.equals(crypto.createPublicKey(given).export({ type: "spki", format: "der" }));
  } catch {
    return false;
  }
}

function tlsError(e: NodeJS.ErrnoException, host: string): Error {
  if (e instanceof HttpError) return e;
  if (e.code === "ERR_TLS_CERT_ALTNAME_INVALID") return new HttpError(`SSL: no alternative certificate subject name matches target host name '${host}'`, NOT_VERIFIED);
  if (e.code && /CERT|SIGNATURE|ISSUER|CRL/.test(e.code)) return new HttpError(`SSL certificate problem: ${e.message}`, NOT_VERIFIED);
  if (e.code === "ECONNRESET") return new HttpError(`OpenSSL SSL_connect: Connection reset by peer in connection to ${host}`, TLS_FAILED);
  const reason = (e as { reason?: string }).reason;
  return new HttpError(`OpenSSL/3 error: ${/error:[0-9A-F]+:[^:]*:[^:]*:[^:]*/.exec(e.message)?.[0] ?? reason ?? e.message}`, TLS_FAILED);
}

function exchange(req: HttpRequest, agent: http.Agent, secure: boolean): Promise<HttpResponse> {
  const u = new URL(req.url);
  const throughProxy = !secure && (req.proxy?.kind === "http" || req.proxy?.kind === "https");
  const target = targetOf(req.url);
  return new Promise((resolve, reject) => {
    const q = http.request({
      agent,
      host: u.hostname,
      port: u.port || (secure ? 443 : 80),
      method: req.method,
      path: throughProxy ? `http://${u.host}${target}` : target,
      setHost: false,
      // Some servers fold long headers over several lines or end them with a bare newline.
      insecureHTTPParser: true,
      ...(req.signal ? { signal: req.signal } : {}),
      ...{ onInfo: req.onInfo },
    } as http.RequestOptions);
    setHeaders(q, req.headers);
    q.on("socket", () => {
      if (q.reusedSocket) req.onInfo?.(`Re-using existing connection with host ${u.hostname}`);
    });
    let answered = false;
    q.on("response", (r) => {
      answered = true;
      resolve(answer(req, r, u.hostname));
    });
    q.on("error", (e: NodeJS.ErrnoException) => {
      if (answered) return;
      // The server may close a connection that was kept open at any time.
      if (q.reusedSocket && (e.code === "ECONNRESET" || e.code === "EPIPE") && !(req.body && !(req.body instanceof Uint8Array))) {
        return void exchange(req, agent, secure).then(resolve, reject);
      }
      reject(described(e));
    });
    if (req.body === undefined) q.end();
    else if (req.body instanceof Uint8Array) q.end(req.body);
    else void upload(q, req.body).catch((e: Error) => q.destroy(e));
  });
}

/** The path as it stands in the URL, which the URL class would tidy up. */
function targetOf(url: string): string {
  const from = url.indexOf("/", url.indexOf("//") + 2);
  const path = from < 0 ? "/" : url.slice(from).replace(/#.*/s, "");
  return path.replace(/[^\x21-\x7e]/g, (c) => encodeURIComponent(c));
}

function setHeaders(q: http.ClientRequest, headers: readonly [string, string][]): void {
  const byName = new Map<string, string[]>();
  for (const [name, value] of headers) {
    const had = [...byName].find(([n]) => n.toLowerCase() === name.toLowerCase());
    if (had) had[1].push(value);
    else byName.set(name, [value]);
  }
  for (const [name, values] of byName) q.setHeader(name, values.length > 1 ? values : values[0]!);
  q.removeHeader("Connection");
}

async function upload(q: http.ClientRequest, body: ByteSource): Promise<void> {
  for (let c = await body.read(); c !== null; c = await body.read()) {
    if (q.destroyed) return;
    if (!q.write(c)) await new Promise<void>((resolve) => {
      const go = (): void => {
        q.off("drain", go);
        q.off("close", go);
        resolve();
      };
      q.on("drain", go);
      q.on("close", go);
    });
  }
  q.end();
}

function described(e: NodeJS.ErrnoException): Error {
  if (e instanceof HttpError || e.name === "AbortError") return e;
  if (e.code === "ECONNRESET") {
    return e.message === "socket hang up" ? new HttpError("Empty reply from server", EMPTY_REPLY) : new HttpError("Recv failure: Connection reset by peer", RECEIVE_FAILED);
  }
  if (e.code === "EPIPE") return new HttpError("Send failure: Broken pipe", 55);
  if (e.code === "HPE_INVALID_CONSTANT") return new HttpError("Received HTTP/0.9 when not allowed", 1);
  return new HttpError(e.message, RECEIVE_FAILED);
}

const DECODERS: Record<string, () => zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress> = {
  gzip: () => zlib.createGunzip(),
  "x-gzip": () => zlib.createGunzip(),
  // Told apart from its first bytes: some servers leave out the header of zlib.
  deflate: () => zlib.createUnzip(),
  br: () => zlib.createBrotliDecompress(),
  ...("createZstdDecompress" in zlib ? { zstd: () => (zlib as unknown as { createZstdDecompress(): zlib.Gunzip }).createZstdDecompress() } : {}),
};

function answer(req: HttpRequest, r: http.IncomingMessage, host: string): HttpResponse {
  const rawHeaders: [string, string][] = [];
  const headers = new Headers();
  for (let i = 0; i < r.rawHeaders.length; i += 2) {
    const name = r.rawHeaders[i]!;
    const value = r.rawHeaders[i + 1]!;
    rawHeaders.push([name, value]);
    headers.append(name, value);
  }
  let stream: Readable = r;
  let badEncoding: string | null = null;
  let decoding = false;
  let failure: Error | null = null;
  const bodyless = req.method === "HEAD" || r.statusCode === 204 || r.statusCode === 304;
  if (!bodyless) {
    for (const name of (headers.get("content-encoding") ?? "").toLowerCase().split(",").map((s) => s.trim()).reverse()) {
      if (name === "" || name === "identity") continue;
      const make = DECODERS[name];
      if (!make) {
        badEncoding = "Unrecognized content encoding type. libcurl understands deflate, gzip, br, zstd content encodings.";
        break;
      }
      decoding = true;
      const d = make();
      stream.on("error", (e) => {
        failure ??= e;
        d.destroy(e);
      });
      stream = stream.pipe(d);
    }
  }
  const want = headers.get("content-length");
  let raw = 0;
  const source = sourceOf(stream);
  r.on("data", (d: Buffer) => (raw += d.length));
  const guard = slowGuard(req, () => raw, (e) => {
    failure = e;
    r.destroy(e);
  });
  const said = (e: NodeJS.ErrnoException): Error => {
    if (failure instanceof HttpError) return failure;
    if (decoding && e.code !== "ECONNRESET" && !(failure && r.destroyed && !r.complete)) return new HttpError(`Error while processing content unencoding: ${e.message}`, BAD_ENCODING);
    if (want !== null) return new HttpError(`transfer closed with ${Number(want) - raw} bytes remaining to read`, PARTIAL);
    return new HttpError("transfer closed with outstanding read data remaining", PARTIAL);
  };
  return {
    status: r.statusCode!,
    statusText: r.statusMessage ?? "",
    version: r.httpVersion,
    url: req.url,
    headers,
    rawHeaders,
    body: {
      async read() {
        if (badEncoding) throw new HttpError(badEncoding, BAD_ENCODING);
        try {
          const c = await source.read();
          if (c === null) {
            guard.stop();
            if (!r.complete && !decoding) throw Object.assign(new Error("aborted"), { code: "ECONNRESET" });
            req.onInfo?.(`Connection #0 to host ${host} left intact`);
          }
          return c;
        } catch (e) {
          guard.stop();
          throw said(e as NodeJS.ErrnoException);
        }
      },
      close: () => {
        guard.stop();
        r.destroy();
      },
    },
  };
}

function slowGuard(req: HttpRequest, have: () => number, fail: (e: Error) => void): { stop(): void } {
  const { limit, time } = req.lowSpeed ?? { limit: 0, time: 0 };
  if (limit <= 0 || time <= 0) return { stop() {} };
  let before = have();
  let slow = 0;
  const timer = setInterval(() => {
    const now = have();
    slow = now - before < limit ? slow + 1 : 0;
    before = now;
    if (slow < time) return;
    clearInterval(timer);
    fail(new HttpError(`Operation too slow. Less than ${limit} bytes/sec transferred the last ${time} seconds`, TOO_SLOW));
  }, 1000);
  return { stop: () => clearInterval(timer) };
}

