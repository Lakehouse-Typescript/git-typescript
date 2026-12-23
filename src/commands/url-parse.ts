import type { Invocation } from "../cli/command.js";
import { Options, USAGE } from "../cli/options.js";
import { normalizeUrl, type NormalUrl } from "../config/urlmatch.js";
import { isLocalPath, isUrl, urlDecode } from "../transport/url.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isAbs } from "../util/paths.js";

const PARTS: Record<string, (u: NormalUrl) => BStr> = {
  scheme: (u) => u.scheme,
  user: (u) => u.user ?? "",
  password: (u) => u.password ?? "",
  host: (u) => u.host,
  port: (u) => u.port,
  path: (u) => ((u.scheme === "ssh" || u.scheme === "git") && u.path.startsWith("/~") ? u.path.slice(1) : u.path),
};

/** "host:path" written as a URL. */
function asUrl(s: BStr): BStr {
  if (s.includes("://")) return isUrl(s) ? urlDecode(s) : s;
  const from = s.indexOf("@") + 1;
  const user = s.slice(0, from);
  const where = s.slice(from);
  const close = where.startsWith("[") ? where.indexOf("]") : -1;
  const inner = where.slice(1, Math.max(close, 1));
  let host: BStr;
  let path: BStr;
  if (close >= 0 && inner.split(":").length <= 2) {
    // The brackets only protect "host:port".
    host = inner;
    path = where.slice(close + 2);
  } else {
    const c = where.indexOf(":", Math.max(close, 0));
    if (c < 0) return `ssh://${s}`;
    host = where.slice(0, c);
    path = where.slice(c + 1);
  }
  return `ssh://${user}${host}${path.startsWith("/") ? "" : "/"}${path}`;
}

export function urlParse(c: Invocation): number {
  let part: BStr | null = null;
  const o = new Options(c.ctx, ["git url-parse [-c <component>] [--] <url>..."]);
  o.str("c,component", "component", "which URL component to extract", (v) => (part = v));
  const urls = o.parse(c.args);
  if (!urls.length) {
    c.ctx.err(o.usage());
    return USAGE;
  }
  const get = part === null ? null : PARTS[part];
  if (get === undefined) throw fatal(`invalid git URL component '${part}'`, "INVALID_ARGUMENT");
  for (const url of urls) {
    if (isLocalPath(url)) {
      throw fatal(`'${url}' is not a URL; if you meant a local repository, use ${isAbs(url) ? `'file://${url}'` : "a 'file://' URL with an absolute path"}`, "INVALID_ARGUMENT");
    }
    const n = normalizeUrl(asUrl(url));
    if ("error" in n) throw fatal(`invalid git URL '${url}': ${n.error}`, "INVALID_ARGUMENT");
    if (get) c.ctx.out(get(n) + "\n");
  }
  return 0;
}
