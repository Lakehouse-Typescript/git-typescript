import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/** The many spellings of a repository's address. */

const HEX = /^[0-9A-Fa-f]{2}$/;

export function urlDecode(s: BStr, plus = false): BStr {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "%" && HEX.test(s.slice(i + 1, i + 3))) {
      const v = parseInt(s.slice(i + 1, i + 3), 16);
      if (v !== 0) {
        out += String.fromCharCode(v);
        i += 2;
        continue;
      }
    }
    out += plus && c === "+" ? " " : c;
  }
  return out;
}

/** Percent-encode everything but unreserved characters (and `keep`). */
export function urlEncode(s: BStr, keep = ""): BStr {
  return s.replace(/[^A-Za-z0-9\-._~]/g, (c) => (keep.includes(c) ? c : "%" + c.charCodeAt(0).toString(16).padStart(2, "0")));
}

/** Whether it starts with "<scheme>://". */
export function isUrl(s: BStr): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9+.-]*:\/\//.test(s);
}

/** "helper::address"; null for everything else. */
export function helperPrefix(url: BStr): { name: BStr; address: BStr } | null {
  const m = /^([A-Za-z0-9.+-]*)::([^]*)$/.exec(url);
  return m ? { name: m[1]!, address: m[2]! } : null;
}

/** A colon after the first slash belongs to a path, not to "host:path". */
export function isLocalPath(url: BStr): boolean {
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  return colon < 0 || (slash >= 0 && slash < colon);
}

/** Where `git` connects by itself, without a helper program. */
export interface Address {
  protocol: "file" | "ssh" | "git";
  /** "user@host[:port]" as written, null for plain paths. */
  host: BStr | null;
  /** Only with an explicit port. */
  port: BStr | null;
  path: BStr;
}

const NATIVE: Record<string, Address["protocol"]> = { ssh: "ssh", git: "git", "git+ssh": "ssh", "ssh+git": "ssh", file: "file" };

const unsupported = (scheme: BStr): Error => fatal(`protocol '${scheme}' is not supported`, "UNSUPPORTED");

/** Split an address that git serves natively; fails for other schemes. */
export function parseAddress(src: BStr): Address {
  let url = src;
  let protocol: Address["protocol"];
  let rest: BStr;
  let sep: "/" | ":" = "/";
  if (isUrl(src)) {
    url = urlDecode(src);
    const s = url.indexOf("://");
    const p = NATIVE[url.slice(0, s)];
    if (!p) throw unsupported(url.slice(0, s));
    protocol = p;
    rest = url.slice(s + 3);
  } else {
    // Even inside a path this can only be an attempt at a scheme.
    const s = url.indexOf("://");
    if (s >= 0) throw unsupported(url.slice(0, s));
    rest = url;
    protocol = "file";
    if (!isLocalPath(url)) {
      protocol = "ssh";
      sep = ":";
    }
  }
  if (protocol === "file" && !isUrl(src)) return { protocol, host: null, port: null, path: rest };
  // A bracketed host may hold the separator itself.
  let from = 0;
  const open = rest.startsWith("[") ? 0 : rest.indexOf("@[") + 1;
  if (open > 0 || rest.startsWith("[")) {
    const close = rest.indexOf("]", open);
    if (close >= 0) from = close;
  }
  const cut = protocol === "file" ? rest.indexOf("/") : rest.indexOf(sep, from);
  if (cut < 0) throw fatal("no path specified; see 'git help pull' for valid url syntax", "INVALID_ARGUMENT");
  const host = rest.slice(0, cut);
  let path = rest.slice(sep === ":" && protocol === "ssh" ? cut + 1 : cut);
  // Whatever stands before the ~ goes, as in the original.
  if (protocol !== "file" && path[1] === "~") path = path.slice(1);
  if (path === "") throw fatal("no path specified; see 'git help pull' for valid url syntax", "INVALID_ARGUMENT");
  return { protocol, host, port: null, path };
}

type HostPort = { host: BStr; port: BStr | null };

/** Take the port off a host, understanding "[host]", "[host]:port", and for ssh also "[host:port]". */
export function splitHostPort(s: BStr, ssh: boolean): HostPort {
  const open = s.includes("@[") ? s.indexOf("@[") + 1 : s.startsWith("[") ? 0 : -1;
  const close = open < 0 ? -1 : s.indexOf("]", open);
  if (close < 0) return cutPort(s);
  const host = s.slice(0, open) + s.slice(open + 1, close);
  const colon = s.indexOf(":", close);
  const port = colon < 0 ? "" : s.slice(colon + 1);
  if (isPort(port)) return { host, port };
  return ssh ? cutPort(host) : { host, port: null };
}

/** More than one colon without brackets is a bare IPv6 address. */
function cutPort(s: BStr): HostPort {
  const colon = s.indexOf(":");
  const port = s.slice(colon + 1);
  if (colon < 0 || port.includes(":") || !(port === "" || isPort(port))) return { host: s, port: null };
  return { host: s.slice(0, colon), port: port === "" ? null : port };
}

function isPort(s: BStr): boolean {
  const n = /^[ \t\n\v\f\r]*[-+]?\d+$/.test(s) ? Number(s.replace(/^[ \t\n\v\f\r]+/, "")) : -1;
  return n >= 0 && n < 65536;
}

/** The URL without a password, for messages, FETCH_HEAD and reflogs. */
export function anonymizeUrl(url: BStr): BStr {
  const at = url.indexOf("@");
  if (isLocalPath(url) || at < 0) return url;
  const s = url.indexOf("://");
  // "user@host:path"
  if (s < 0) return url.includes(":", at) ? url.slice(at + 1) : url;
  if (!/^[A-Za-z0-9+.-]*$/.test(url.slice(0, s))) return url;
  const slash = url.indexOf("/", s + 3);
  if (slash >= 0 && slash < at) return url;
  return url.slice(0, s + 3) + url.slice(at + 1);
}
