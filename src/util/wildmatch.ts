import type { BStr } from "./bytes.js";

export interface WildOptions {
  /** `*` and `?` stop at "/", and `**` between slashes crosses directories. */
  pathname?: boolean;
  ignoreCase?: boolean;
}

const cache = new Map<string, RegExp | null>();

const CLASSES: Record<string, string> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "\\x21-\\x7e",
  lower: "a-z",
  print: "\\x20-\\x7e",
  punct: "!-\\/:-@\\[-`{-~",
  space: "\\t-\\r ",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f",
};

const lit = (c: string): string => {
  const n = c.charCodeAt(0);
  return "\\x" + (n < 16 ? "0" : "") + n.toString(16);
};

/** Translate a glob to a regular expression; null when it can never match. */
function translate(p: BStr, pathname: boolean, icase: boolean): string | null {
  let out = "^";
  let i = 0;
  const any = pathname ? "[^/]" : "[^]";
  while (i < p.length) {
    const c = p[i]!;
    if (c === "\\") {
      if (i + 1 >= p.length) return null;
      out += lit(p[i + 1]!);
      i += 2;
    } else if (c === "?") {
      out += any;
      i++;
    } else if (c === "*") {
      let j = i;
      while (p[j] === "*") j++;
      if (!pathname) {
        out += "[^]*";
      } else if (j - i >= 2 && (i === 0 || p[i - 1] === "/") && (j === p.length || p[j] === "/" || (p[j] === "\\" && p[j + 1] === "/"))) {
        if (j === p.length) {
          out += "[^]*";
        } else {
          // "**/" also matches nothing at all.
          out += "(?:[^]*/)?";
          j += p[j] === "\\" ? 2 : 1;
        }
      } else {
        out += "[^/]*";
      }
      i = j;
    } else if (c === "[") {
      let j = i + 1;
      let neg = false;
      if (p[j] === "!" || p[j] === "^") {
        neg = true;
        j++;
      }
      let body = "";
      let first = true;
      for (;;) {
        if (j >= p.length) return null;
        if (p[j] === "]" && !first) break;
        first = false;
        if (p[j] === "[" && p[j + 1] === ":") {
          const end = p.indexOf("]", j + 2);
          if (end < 0) return null;
          if (p[end - 1] === ":" && end - 1 >= j + 2) {
            const name = p.slice(j + 2, end - 1);
            const cls = CLASSES[name];
            if (!cls) return null;
            body += icase && (name === "upper" || name === "lower") ? "A-Za-z" : cls;
            j = end + 1;
            continue;
          }
        }
        let lo = p[j]!;
        if (lo === "\\") {
          j++;
          if (j >= p.length) return null;
          lo = p[j]!;
        }
        j++;
        if (p[j] === "-" && j + 1 < p.length && p[j + 1] !== "]") {
          j++;
          let hi = p[j]!;
          if (hi === "\\") {
            j++;
            if (j >= p.length) return null;
            hi = p[j]!;
          }
          j++;
          if (lo <= hi) body += lit(lo) + "-" + lit(hi);
        } else {
          body += lit(lo);
        }
      }
      const guard = pathname ? "(?!/)" : "";
      out += body === "" ? (neg ? any : "(?!)") : `${guard}[${neg ? "^" : ""}${body}]`;
      i = j + 1;
    } else {
      out += /[A-Za-z0-9_/]/.test(c) ? c : lit(c);
      i++;
    }
  }
  return out + "$";
}

export function wildRegExp(pattern: BStr, opts: WildOptions = {}): RegExp | null {
  const key = (opts.pathname ? "p" : "-") + (opts.ignoreCase ? "i" : "-") + pattern;
  let re = cache.get(key);
  if (re === undefined) {
    const src = translate(pattern, !!opts.pathname, !!opts.ignoreCase);
    re = src === null ? null : new RegExp(src, opts.ignoreCase ? "i" : "");
    if (cache.size > 5000) cache.clear();
    cache.set(key, re);
  }
  return re;
}

export function wildmatch(pattern: BStr, text: BStr, opts: WildOptions = {}): boolean {
  const re = wildRegExp(pattern, opts);
  return re !== null && re.test(text);
}

const GLOB = /[*?[\\]/;
export function hasGlob(s: BStr): boolean {
  return GLOB.test(s);
}
