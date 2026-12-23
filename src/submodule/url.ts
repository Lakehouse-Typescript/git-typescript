import { normalizeUrl } from "../config/urlmatch.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { isAbs } from "../util/paths.js";

export const looksLikeOption = (v: BStr): boolean => v.startsWith("-");
export const isRelativeUrl = (u: BStr): boolean => u.startsWith("./") || u.startsWith("../");

/** A path on this machine rather than a URL or host:path. */
function isLocalPath(u: BStr): boolean {
  const colon = u.indexOf(":");
  const slash = u.indexOf("/");
  return colon < 0 || (slash >= 0 && slash < colon);
}

/**
 * Resolve "./x" and "../x" against the URL of the superproject. `up` leads
 * from the place the result will be used to the one `base` is relative to.
 */
export function resolveRelativeUrl(base: BStr, url: BStr, up: BStr | null = null): BStr {
  if (!isRelativeUrl(url) || isAbs(url)) return url;
  let at = base.length > 1 ? base.replace(/\/$/, "") : base;
  const relative = isLocalPath(at) && !isAbs(at);
  if (relative && !isRelativeUrl(at)) at = "./" + at;
  let sep = "/";
  let rest = url;
  for (;;) {
    if (rest.startsWith("./")) rest = rest.slice(2);
    else if (rest.startsWith("../")) {
      rest = rest.slice(3);
      const slash = at.lastIndexOf("/");
      const colon = at.lastIndexOf(":");
      if (slash >= 0) at = at.slice(0, slash);
      else if (colon >= 0) {
        at = at.slice(0, colon);
        sep = ":";
      } else if (relative || at === ".") throw fatal(`cannot strip one component off url '${at}'`, "INVALID_ARGUMENT");
      else at = ".";
    } else break;
  }
  let out = at + sep + rest;
  if (rest.endsWith("/")) out = out.slice(0, -1);
  if (out.startsWith("./")) out = out.slice(2);
  return relative && up !== null ? up + out : out;
}

function decode(u: BStr): BStr {
  return u.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

/** Refuse URLs from .gitmodules that could smuggle options or a second host into other programs. */
export function checkSubmoduleUrl(url: BStr): boolean {
  if (looksLikeOption(url)) return false;
  if (/^\.\.?[/\\]/.test(url)) {
    if (decode(url).includes("\n")) return false;
    // Resolving enough "../" would leave a host or protocol of the URL's choosing.
    let ups = 0;
    let rest = url;
    for (let m = /^(\.\.?)[/\\]/.exec(rest); m; m = /^(\.\.?)[/\\]/.exec(rest)) {
      if (m[1] === "..") ups++;
      rest = rest.slice(m[0].length);
    }
    return !(ups > 0 && (rest[0] === ":" || rest[0] === "/"));
  }
  if (url.startsWith("git://")) return !decode(url).includes("\n");
  const web = /^(?:https?|ftps?):(:|\/\/)/.exec(url);
  if (!web) return true;
  const n = normalizeUrl(web[1] === ":" ? url.slice(web[0].length) : url);
  return !("error" in n) && !decode(n.url).includes("\n");
}
