import type { Context } from "../context.js";
import type { HttpProxy } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { urlDecode } from "../transport/url.js";

export interface NamedProxy extends HttpProxy {
  /** Host and port as the user wrote them. */
  written: BStr;
}

/** The proxy that configuration or environment name for an address; null to go there directly. */
export function proxyFor(ctx: Context, url: BStr, configured: BStr | null): NamedProxy | null {
  const m = /^([a-z]+):\/\/(?:[^/@]*@)?(\[[^\]]*\]|[^/:?#]*)(?::([0-9]*))?/i.exec(url);
  const scheme = (m?.[1] ?? "").toLowerCase();
  const address = configured ?? named(ctx, scheme);
  if (address === null || address === "") return null;
  const proxy = parseProxy(address);
  return proxy.host === "" || skipped(ctx.env["no_proxy"] ?? ctx.env["NO_PROXY"] ?? "", (m?.[2] ?? "").toLowerCase()) ? null : proxy;
}

function named({ env }: Context, scheme: string): BStr | null {
  // HTTP_PROXY is left out: web servers set it for what a client sends as a "Proxy" header.
  for (const name of [`${scheme}_proxy`, ...(scheme === "http" ? [] : [`${scheme.toUpperCase()}_PROXY`]), "all_proxy", "ALL_PROXY"]) {
    const address = env[name];
    if (address !== undefined && address !== "") return address;
  }
  return null;
}

/** Whether a list such as "localhost,.example.com,10.0.0.0/8" covers a host. */
function skipped(list: BStr, host: BStr): boolean {
  if (list.trim() === "*") return true;
  const bare = host.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  const address = numbers(bare);
  for (const raw of list.split(/[, \t]+/)) {
    const word = raw.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/^\.|\.$/g, "");
    if (word === "") continue;
    if (word === bare || (!address && bare.endsWith(`.${word}`))) return true;
    const slash = word.indexOf("/");
    if (!address || slash < 0) continue;
    const net = numbers(word.slice(0, slash));
    const bits = Number(word.slice(slash + 1));
    if (net && net.length === address.length && address.every((b, i) => sameBits(b, net[i]!, bits - i * 8))) return true;
  }
  return false;
}

function sameBits(a: number, b: number, bits: number): boolean {
  if (bits <= 0) return true;
  const mask = bits >= 8 ? 255 : (0xff00 >> bits) & 255;
  return (a & mask) === (b & mask);
}

/** The bytes of an IP address, null for names. */
function numbers(host: BStr): number[] | null {
  if (/^[0-9]+(?:\.[0-9]+){3}$/.test(host)) return host.split(".").map(Number);
  if (!host.includes(":")) return null;
  const [head = "", tail] = host.split("::");
  const part = (t: string): number[] => (t === "" ? [] : t.split(":").map((w) => parseInt(w, 16)));
  const a = part(head);
  const b = tail === undefined ? [] : part(tail);
  return [...a, ...new Array<number>(Math.max(0, 8 - a.length - b.length)).fill(0), ...b].flatMap((n) => [n >> 8, n & 255]);
}

const KINDS = ["http", "https", "socks4", "socks4a", "socks5", "socks5h"];

/** Take the address of a proxy apart. */
function parseProxy(address: BStr): NamedProxy {
  const bad = (why: string): Error => fatal(`Invalid proxy URL '${address}': ${why}`, "INVALID_ARGUMENT");
  const m = /^(?:([^:/]*):\/\/)?(?:([^/@]*)@)?(\[[^\]]*\]|[^/:?#]*)(?::([0-9]*))?([^]*)$/.exec(address)!;
  const kind = (m[1] ?? "http").toLowerCase();
  if (!KINDS.includes(kind)) throw bad(`unsupported proxy scheme '${m[1]}'`);
  const host = m[3]!;
  const proxy: NamedProxy = { kind: kind as HttpProxy["kind"], host, written: m[4] === undefined ? host : `${host}:${m[4]}`, port: Number(m[4] || (kind === "https" ? 443 : 1080)) };
  if (m[2] !== undefined) {
    const colon = m[2].indexOf(":");
    proxy.user = urlDecode(colon < 0 ? m[2] : m[2].slice(0, colon));
    if (colon >= 0) proxy.password = urlDecode(m[2].slice(colon + 1));
  }
  const path = urlDecode(m[5]!);
  if (path !== "" && path !== "/") {
    if (!kind.startsWith("socks")) throw bad("only SOCKS proxies support paths");
    if (host !== "localhost") throw bad("host must be localhost if a path is present");
    proxy.path = path;
  }
  return proxy;
}
