import type { BStr } from "./bytes.js";

export const isAbs = (p: BStr): boolean => p.charCodeAt(0) === 47;

export function join(a: BStr, b: BStr): BStr {
  if (a === "" || a === ".") return b;
  if (b === "") return a;
  if (isAbs(b)) return b;
  return a.charCodeAt(a.length - 1) === 47 ? a + b : a + "/" + b;
}

/** Absolute, with "." and ".." and doubled slashes folded, without touching the disk. */
export function resolve(base: BStr, p: BStr): BStr {
  const full = isAbs(p) ? p : base + "/" + p;
  return normalizeAbs(full);
}

export function normalizeAbs(full: BStr): BStr {
  if (!/\/\/|\/\.{1,2}(\/|$)|\/$/.test(full)) return full === "" ? "/" : full;
  const out: BStr[] = [];
  for (const c of full.split("/")) {
    if (c === "" || c === ".") continue;
    if (c === "..") out.pop();
    else out.push(c);
  }
  return "/" + out.join("/");
}

export function dirname(p: BStr): BStr {
  let end = p.length;
  while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
  const i = p.lastIndexOf("/", end - 1);
  if (i < 0) return ".";
  if (i === 0) return "/";
  return p.slice(0, i);
}

export function basename(p: BStr): BStr {
  let end = p.length;
  while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
  const i = p.lastIndexOf("/", end - 1);
  return p.slice(i + 1, end);
}

/** Path of `to` as seen from directory `from`; both absolute and normalised. */
export function relative(from: BStr, to: BStr): BStr {
  if (from === to) return ".";
  const a = from === "/" ? [] : from.slice(1).split("/");
  const b = to === "/" ? [] : to.slice(1).split("/");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const up = a.length - i;
  const out = [...new Array<string>(up).fill(".."), ...b.slice(i)].join("/");
  return out === "" ? "." : out;
}

/** Whether `p` is `dir` itself or inside it. */
export function isInside(dir: BStr, p: BStr): boolean {
  if (dir === "/") return isAbs(p);
  return p === dir || (p.startsWith(dir) && p.charCodeAt(dir.length) === 47);
}
