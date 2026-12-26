import { isValidRefName } from "../refs/names.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

export interface Refspec {
  /** As written. */
  raw: BStr;
  force: boolean;
  negative: boolean;
  /** Both sides hold a "*". */
  pattern: boolean;
  /** The ":" of push: every branch that both sides have. */
  matching: boolean;
  /** The source is a full object name (fetch only). */
  exact: boolean;
  src: BStr;
  /** null when no destination was given. */
  dst: BStr | null;
}

const NAME = { onelevel: true, pattern: true };

/** null when it breaks the rules. */
export function tryRefspec(raw: BStr, kind: "fetch" | "push"): Refspec | null {
  let s = raw;
  let force = false;
  let negative = false;
  if (s.startsWith("+")) {
    force = true;
    s = s.slice(1);
  } else if (s.startsWith("^")) {
    negative = true;
    s = s.slice(1);
  }
  const colon = s.lastIndexOf(":");
  if (negative && colon >= 0) return null;
  const r: Refspec = { raw, force, negative, pattern: false, matching: false, exact: false, src: s, dst: null };
  if (kind === "push" && s === ":") {
    r.matching = true;
    r.src = "";
    return r;
  }
  if (colon >= 0) {
    r.src = s.slice(0, colon);
    r.dst = s.slice(colon + 1);
  }
  const srcStar = r.src.includes("*");
  const dstStar = r.dst !== null && r.dst.includes("*");
  if (srcStar) {
    if (r.dst !== null ? !dstStar : kind === "fetch" && !negative) return null;
    r.pattern = true;
  } else if (dstStar) return null;
  if (r.src === "@") r.src = "HEAD";
  if (negative) {
    if (r.src === "" || isFullOid(r.src) || !isValidRefName(r.src, NAME)) return null;
    return r;
  }
  if (kind === "fetch") {
    if (r.src === "") r.src = "HEAD";
    else if (isFullOid(r.src)) r.exact = true;
    else if (!isValidRefName(r.src, NAME)) return null;
    if (r.dst === "") r.dst = null;
    else if (r.dst !== null && !isValidRefName(r.dst, NAME)) return null;
    return r;
  }
  if (r.dst === null) {
    if (!isValidRefName(r.src, NAME)) return null;
  } else {
    if (r.pattern && !isValidRefName(r.src, NAME)) return null;
    if (!isValidRefName(r.dst, NAME)) return null;
  }
  return r;
}

/** Put "tag <name>" into the form of a refspec. */
export function expandFetchTags(words: readonly BStr[]): BStr[] {
  const out: BStr[] = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] !== "tag") out.push(words[i]!);
    else {
      const tag = words[++i];
      if (tag === undefined) throw fatal("you need to specify a tag name", "INVALID_ARGUMENT");
      out.push(`refs/tags/${tag}:refs/tags/${tag}`);
    }
  }
  return out;
}

export function parseRefspec(raw: BStr, kind: "fetch" | "push"): Refspec {
  const r = tryRefspec(raw, kind);
  if (!r) throw fatal(`invalid refspec '${raw}'`, "INVALID_ARGUMENT");
  return r;
}

export function parseRefspecs(raws: Iterable<BStr>, kind: "fetch" | "push"): Refspec[] {
  return Array.from(raws, (r) => parseRefspec(r, kind));
}

function isFullOid(s: BStr): boolean {
  return (s.length === 40 || s.length === 64) && /^[0-9a-f]+$/i.test(s);
}

/** What "*" stands for when `pattern` covers `name`. */
export function globPart(pattern: BStr, name: BStr): BStr | null {
  const star = pattern.indexOf("*");
  const post = pattern.length - star - 1;
  if (name.length < star + post) return null;
  if (!name.startsWith(pattern.slice(0, star)) || !name.endsWith(pattern.slice(star + 1))) return null;
  return name.slice(star, name.length - post);
}

export function matchGlob(pattern: BStr, name: BStr): boolean {
  return pattern.includes("*") ? globPart(pattern, name) !== null : pattern === name;
}

export function fillGlob(pattern: BStr, part: BStr): BStr {
  const star = pattern.indexOf("*");
  return pattern.slice(0, star) + part + pattern.slice(star + 1);
}

/** Whether a negative refspec keeps `name` (on the source side) out. */
export function excluded(specs: readonly Refspec[], name: BStr): boolean {
  return specs.some((s) => s.negative && matchGlob(s.src, name));
}

/** Where `src` goes; null when nothing covers it. A spec without a destination yields "". */
export function applyRefspecs(specs: readonly Refspec[], src: BStr): { dst: BStr; spec: Refspec } | null {
  if (excluded(specs, src)) return null;
  for (const s of specs) {
    if (s.negative || s.matching) continue;
    if (s.pattern) {
      const part = globPart(s.src, src);
      if (part !== null) return { dst: s.dst === null ? "" : fillGlob(s.dst, part), spec: s };
    } else if (s.src === src) return { dst: s.dst ?? "", spec: s };
  }
  return null;
}

/**
 * The ref here that follows `ref` of a remote. Negative refspecs only count when another one names `ref` in full:
 * what an earlier fetch brought is still there.
 */
export function trackingRef(specs: readonly Refspec[], ref: BStr): BStr | null {
  const named = specs.some((s) => !s.negative && !s.pattern && s.src === ref);
  return applyRefspecs(named ? specs : specs.filter((s) => !s.negative), ref)?.dst || null;
}

/** Every source that ends up at `dst`. An empty one stands for HEAD without being its name, so that is never there. */
export function sourcesOf(specs: readonly Refspec[], dst: BStr): BStr[] {
  const out: BStr[] = [];
  for (const s of specs) {
    if (s.negative || s.matching || s.dst === null) continue;
    let src: BStr;
    if (s.pattern) {
      const part = globPart(s.dst, dst);
      if (part === null) continue;
      src = fillGlob(s.src, part);
    } else if (s.dst === dst) src = /^\+?:/.test(s.raw) ? "" : s.src;
    else continue;
    if (!excluded(specs, src)) out.push(src);
  }
  return out;
}
