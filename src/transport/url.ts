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
  /** "user@host[:port]" as written, null for files. */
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
  let host: BStr | null = rest.slice(0, cut);
  let path = rest.slice(sep === ":" && protocol === "ssh" ? cut + 1 : cut);
  if (protocol === "file") host = null;
  else if (path.startsWith("/~")) path = path.slice(1);
  if (path === "") throw fatal("no path specified; see 'git help pull' for valid url syntax", "INVALID_ARGUMENT");
  return { protocol, host, port: null, path };
}

/** Take the port off a host, understanding "[host]", "[host]:port", and for ssh also "[host:port]". */
export function splitHostPort(s: BStr, ssh: boolean): { host: BStr; port: BStr | null } {
  let user = "";
  let h = s;
  const at = s.startsWith("[") ? -1 : s.lastIndexOf("@");
  if (ssh && at >= 0) {
    user = s.slice(0, at + 1);
    h = s.slice(at + 1);
  }
  let port: BStr | null = null;
  const m = /^\[([^\]]*)\](?::(.*))?$/s.exec(h);
  if (m) {
    h = m[1]!;
    port = m[2] ?? null;
    if (port === null && ssh) {
      const only = /^([^:]*):(\d+)$/.exec(h);
      if (only) {
        h = only[1]!;
        port = only[2]!;
      }
    }
  } else {
    const c = h.indexOf(":");
    // More than one colon without brackets is a bare IPv6 address.
    if (c >= 0 && h.indexOf(":", c + 1) < 0) {
      port = h.slice(c + 1);
      h = h.slice(0, c);
    }
  }
  if (port === "") port = null;
  return { host: user + h, port };
}

/** The URL without a password, for messages, FETCH_HEAD and reflogs. */
export function anonymizeUrl(url: BStr): BStr {
  const at = url.indexOf("@");
  if (isLocalPath(url) || at < 0) return url;
  const s = url.indexOf("://");
  if (s < 0) {
    const colon = url.indexOf(":");
    // "user@host:path"
    return colon < at ? url : url.slice(at + 1);
  }
  const slash = url.indexOf("/", s + 3);
  if (slash >= 0 && slash < at) return url;
  return url.slice(0, s + 3) + url.slice(at + 1);
}

/** The scheme's name as used in protocol.<name>.allow. */
export function protocolOf(url: BStr): BStr {
  const h = helperPrefix(url);
  if (h) return h.name;
  if (isUrl(url)) {
    const s = url.slice(0, url.indexOf("://")).toLowerCase();
    return NATIVE[s] ?? s;
  }
  return isLocalPath(url) ? "file" : "ssh";
}
