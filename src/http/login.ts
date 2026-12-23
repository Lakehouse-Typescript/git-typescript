import type { Context } from "../context.js";
import { unbin, type BStr } from "../util/bytes.js";
import { md5 } from "./md5.js";

/** Ways to log in with a name and a password, best first. */
const METHODS = ["negotiate", "digest", "ntlm", "basic"] as const;
export type Method = (typeof METHODS)[number];

export interface Challenge {
  scheme: string;
  params: Map<string, BStr>;
}

/** Take WWW-Authenticate or Proxy-Authenticate values apart. One header may hold several challenges. */
export function challenges(values: readonly BStr[]): Challenge[] {
  const out: Challenge[] = [];
  for (const value of values) {
    const re = /[ \t,]*(?:([^ \t,="]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([^ \t,]*))|([^ \t,"]+))/gs;
    for (const m of value.matchAll(re)) {
      if (m[4] !== undefined) out.push({ scheme: m[4].toLowerCase(), params: new Map() });
      else out[out.length - 1]?.params.set(m[1]!.toLowerCase(), m[2]?.replace(/\\(.)/gs, "$1") ?? m[3]!);
    }
  }
  return out;
}

interface Digest {
  realm: BStr;
  nonce: BStr;
  opaque: BStr | null;
  algorithm: BStr | null;
  /** The server knows "auth", which counts requests. */
  qop: boolean;
  uses: number;
  cnonce: BStr;
}

/** Finds out how a server or proxy wants to be told a name and a password. */
export class Login {
  private name: BStr | null = null;
  private password: BStr = "";
  private readonly allowed: Set<Method>;
  private picked: Method | null = null;
  private digest: Digest | null = null;

  constructor(
    private readonly ctx: Context,
    methods: readonly Method[] = METHODS,
  ) {
    this.allowed = new Set(methods);
  }

  use(name: BStr | null, password: BStr): void {
    this.name = name;
    this.password = password;
    this.picked = null;
  }
  get active(): boolean {
    return this.name !== null;
  }
  /** Only use what was offered from now on. */
  narrow(offered: readonly Challenge[]): void {
    for (const m of this.allowed) if (!offered.some((c) => c.scheme === m)) this.allowed.delete(m);
  }
  without(m: Method): void {
    this.allowed.delete(m);
  }

  /** The value of the header for a request, null while it is not known what to say. */
  header(method: string, uri: BStr): BStr | null {
    if (this.name === null) return null;
    const how = this.picked ?? (this.allowed.size === 1 ? [...this.allowed][0]! : null);
    if (how === "basic") return `Basic ${btoa(`${this.name}:${this.password}`)}`;
    return how === "digest" && this.digest ? this.answer(this.digest, method, uri) : null;
  }

  /** Learn from a refusal. Whether it is worth asking once more. */
  refused(offered: readonly Challenge[], sent: BStr | null): boolean {
    if (this.name === null) return false;
    const how = METHODS.find((m) => this.allowed.has(m) && offered.some((c) => c.scheme === m));
    if (how === undefined) return false;
    if (how === "digest") {
      const { params } = offered.find((c) => c.scheme === "digest")!;
      const nonce = params.get("nonce");
      if (nonce === undefined || (sent !== null && !/^true$/i.test(params.get("stale") ?? ""))) return false;
      const random = this.ctx.platform.randomBytes(16);
      this.digest = {
        realm: params.get("realm") ?? "",
        nonce,
        opaque: params.get("opaque") ?? null,
        algorithm: params.get("algorithm") ?? null,
        qop: (params.get("qop") ?? "").split(/[ \t,]+/).includes("auth"),
        uses: 0,
        cnonce: btoa(Array.from(random, (b) => b.toString(16).padStart(2, "0")).join("")),
      };
    } else if (this.picked === how || sent !== null) return false;
    this.picked = how;
    return true;
  }

  private answer(d: Digest, method: string, uri: BStr): BStr {
    const sha = /^sha-256/i.test(d.algorithm ?? "");
    const h = (s: BStr): string => (sha ? this.ctx.platform.hash("sha256", unbin(s)) : md5(s));
    const nc = (++d.uses).toString(16).padStart(8, "0");
    let secret = h(`${this.name}:${d.realm}:${this.password}`);
    if (/-sess$/i.test(d.algorithm ?? "")) secret = h(`${secret}:${d.nonce}:${d.cnonce}`);
    const what = h(`${method}:${uri}`);
    const response = h(d.qop ? `${secret}:${d.nonce}:${nc}:${d.cnonce}:auth:${what}` : `${secret}:${d.nonce}:${what}`);
    const quoted = (s: BStr): BStr => `"${s.replace(/["\\]/g, "\\$&")}"`;
    return [
      `Digest username=${quoted(this.name!)}`,
      `realm=${quoted(d.realm)}`,
      `nonce=${quoted(d.nonce)}`,
      `uri="${uri}"`,
      ...(d.qop ? [`cnonce="${d.cnonce}"`, `nc=${nc}`, "qop=auth"] : []),
      `response="${response}"`,
      ...(d.opaque !== null ? [`opaque=${quoted(d.opaque)}`] : []),
      ...(d.algorithm !== null ? [`algorithm=${d.algorithm}`] : []),
    ].join(", ");
  }
}
