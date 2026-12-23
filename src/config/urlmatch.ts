import type { BStr } from "../util/bytes.js";
import { Config, type ConfigEntry } from "./config.js";

/** URLs in one canonical spelling, and the `<section>.<url>.<name>` settings that depend on them. */

export interface NormalUrl {
  url: BStr;
  scheme: BStr;
  /** null when absent; still percent-encoded. */
  user: BStr | null;
  password: BStr | null;
  host: BStr;
  /** "" for the scheme's default. */
  port: BStr;
  /** Begins with "/", without query and fragment. */
  path: BStr;
  /** Query and fragment. */
  rest: BStr;
}
export type NormalizeResult = NormalUrl | { error: string };

const UNRESERVED = /[A-Za-z0-9\-._~]/;
const DEFAULT_PORT: Record<string, string> = { http: "80", https: "443" };

/** Spell escapes one way: decode what never needs one, encode what always does, keep the rest in capitals. */
function escapes(s: BStr, reserved: RegExp, extra = ""): BStr | null {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    let c = s[i]!;
    let was = false;
    if (c === "%") {
      const h = s.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(h)) return null;
      c = String.fromCharCode(parseInt(h, 16));
      i += 2;
      was = true;
    }
    const code = c.charCodeAt(0);
    const always = code <= 0x20 || code >= 0x7f || extra.includes(c) || /["<>\\^`{|}%]/.test(c);
    if (always || (was && !UNRESERVED.test(c) && reserved.test(c))) out += "%" + code.toString(16).toUpperCase().padStart(2, "0");
    else out += c;
  }
  return out;
}

const GEN_DELIMS = /[:/?#[\]@!$&'()*+,;=]/;

/** `globs` accepts "*" as a whole part of the host name. */
export function normalizeUrl(src: BStr, globs = false): NormalizeResult {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(src);
  if (!m) return { error: "invalid URL scheme name or missing '://' suffix" };
  const scheme = m[1]!.toLowerCase();
  const after = src.slice(m[0].length);
  const stop = after.search(/[/?#]/);
  let auth = stop < 0 ? after : after.slice(0, stop);
  let tail = stop < 0 ? "" : after.slice(stop);
  let user: BStr | null = null;
  let password: BStr | null = null;
  const at = auth.indexOf("@");
  if (at >= 0) {
    const who = auth.slice(0, at);
    auth = auth.slice(at + 1);
    const c = who.indexOf(":");
    const u = escapes(c < 0 ? who : who.slice(0, c), GEN_DELIMS);
    const p = c < 0 ? null : escapes(who.slice(c + 1), GEN_DELIMS);
    if (u === null || (c >= 0 && p === null)) return { error: "invalid %XX escape sequence" };
    if (u !== "" || c >= 0) user = u;
    password = p;
  }
  let port = "";
  if ((auth === "" || auth[0] === ":") && scheme !== "file") return { error: "missing host and scheme is not 'file:'" };
  if (auth.length > 1 && auth[0] === ":" && !auth.includes("]")) return { error: "a 'file:' URL may not have a port number" };
  const colon = auth.lastIndexOf(":");
  let host = auth;
  if (colon > auth.lastIndexOf("]")) {
    host = auth.slice(0, colon);
    port = auth.slice(colon + 1);
  }
  if (!(globs ? /^[A-Za-z0-9.\-_[\]:*]*$/ : /^[A-Za-z0-9.\-_[\]:]*$/).test(host)) return { error: "invalid characters in host name" };
  if (port !== "") {
    port = port.replace(/^0+/, "");
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) return { error: "invalid port number" };
    if (DEFAULT_PORT[scheme] === port) port = "";
  }
  host = host.toLowerCase();
  const cut = tail.search(/[?#]/);
  let rest = cut < 0 ? "" : tail.slice(cut);
  tail = cut < 0 ? tail : tail.slice(0, cut);
  const parts: BStr[] = [];
  const raw = tail === "" ? [""] : tail.slice(1).split("/");
  for (let i = 0; i < raw.length; i++) {
    const p = escapes(raw[i]!, GEN_DELIMS);
    if (p === null) return { error: "invalid %XX escape sequence" };
    const last = i === raw.length - 1;
    if (p === "." || p === "..") {
      if (p === "..") {
        if (!parts.length) return { error: "invalid '..' path segment" };
        parts.pop();
      }
      if (last && parts.length === 0) parts.push("");
      continue;
    }
    parts.push(p);
  }
  const path = "/" + parts.join("/");
  const r = escapes(rest, GEN_DELIMS);
  if (r === null) return { error: "invalid %XX escape sequence" };
  rest = r;
  const who = user === null ? "" : `${user}${password === null ? "" : `:${password}`}@`;
  return { url: `${scheme}://${who}${host}${port === "" ? "" : `:${port}`}${path}${rest}`, scheme, user, password, host, port, path, rest };
}

export interface UrlRank {
  host: number;
  path: number;
  user: boolean;
}

/** How well a setting's URL covers `url`; null when it does not. */
export function matchUrl(url: NormalUrl, pattern: NormalUrl): UrlRank | null {
  if (url.scheme !== pattern.scheme || url.port !== pattern.port) return null;
  if (pattern.user !== null && pattern.user !== url.user) return null;
  const a = url.host.split(".");
  const b = pattern.host.split(".");
  if (a.length !== b.length || !b.every((x, i) => x === "*" || x === a[i])) return null;
  const want = pattern.path + pattern.rest;
  const have = url.path + url.rest;
  const prefix = want.endsWith("/") ? want.slice(0, -1) : want;
  let len = 0;
  if (prefix !== "") {
    if (!have.startsWith(prefix)) return null;
    if (have.length !== prefix.length && have[prefix.length] !== "/") return null;
    len = prefix.length;
  }
  return { host: pattern.host.length, path: len + 1, user: pattern.user !== null };
}

export function betterRank(a: UrlRank, b: UrlRank): boolean {
  if (a.host !== b.host) return a.host > b.host;
  if (a.path !== b.path) return a.path > b.path;
  return a.user && !b.user;
}

export interface UrlSetting {
  entry: ConfigEntry;
  rank: UrlRank | null;
}

/** `<section>.<name>` settings in force for a URL, keyed by variable name. */
export function urlSettings(config: Config, section: BStr, url: BStr): Map<BStr, UrlSetting> {
  const out = new Map<BStr, UrlSetting>();
  for (const s of applying(config, section, url)) out.set(s.name, s);
  return out;
}

/** The settings of a section as they stand for one URL, without the URLs in their names. */
export function configFor(config: Config, section: BStr, url: BStr): Config {
  const out = new Config();
  for (const { entry, name } of applying(config, section, url)) out.add({ ...entry, key: `${section}.${name}` });
  return out;
}

/** What says something about a URL, in order; entries that match less well than an earlier one are left out. */
function* applying(config: Config, section: BStr, url: BStr): Generator<UrlSetting & { name: BStr }> {
  const best = new Map<BStr, UrlRank | null>();
  const n = normalizeUrl(url);
  const lead = section + ".";
  for (const entry of config.entries) {
    if (!entry.key.startsWith(lead)) continue;
    const last = entry.key.lastIndexOf(".");
    const name = entry.key.slice(last + 1);
    let rank: UrlRank | null = null;
    if (last >= lead.length) {
      if ("error" in n) continue;
      const p = normalizeUrl(entry.key.slice(lead.length, last), true);
      if ("error" in p) continue;
      rank = matchUrl(n, p);
      if (!rank) continue;
    }
    const had = best.get(name);
    if (had && (!rank || betterRank(had, rank))) continue;
    best.set(name, rank);
    yield { entry, rank, name };
  }
}
