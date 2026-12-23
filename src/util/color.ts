import type { BStr } from "./bytes.js";

const NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
const ATTRS: Record<string, [on: number, off: number]> = {
  bold: [1, 22],
  dim: [2, 22],
  italic: [3, 23],
  ul: [4, 24],
  blink: [5, 25],
  reverse: [7, 27],
  strike: [9, 29],
};

export const RESET = "\x1b[m";
export const RED = "\x1b[31m";
export const GREEN = "\x1b[32m";
export const YELLOW = "\x1b[33m";
export const BLUE = "\x1b[34m";
export const MAGENTA = "\x1b[35m";
export const CYAN = "\x1b[36m";
export const BOLD = "\x1b[1m";

function colorCode(word: string, base: number): string | null {
  if (word === "default") return String(base + 9);
  const bright = word.startsWith("bright");
  const n = NAMES.indexOf(bright ? word.slice(6) : word);
  if (n >= 0) return String((bright ? base + 60 : base) + n);
  if (/^#[0-9a-f]{6}$/i.test(word)) {
    return `${base + 8};2;${parseInt(word.slice(1, 3), 16)};${parseInt(word.slice(3, 5), 16)};${parseInt(word.slice(5, 7), 16)}`;
  }
  if (/^#[0-9a-f]{3}$/i.test(word)) {
    return `${base + 8};2;${[1, 2, 3].map((i) => parseInt(word[i]! + word[i]!, 16)).join(";")}`;
  }
  if (/^-?\d+$/.test(word)) {
    const v = Number(word);
    if (v < -1 || v > 255) return null;
    if (v === -1) return "";
    if (v < 8) return String(base + v);
    if (v < 16) return String(base + 60 + v - 8);
    return `${base + 8};5;${v}`;
  }
  return null;
}

/** Escape sequence for a config color such as "bold red blue"; null when invalid. */
export function parseColor(value: string): BStr | null {
  const words = value.trim() === "" ? [] : value.trim().split(/\s+/);
  if (words.length === 1 && words[0]!.toLowerCase() === "reset") return RESET;
  let reset = false;
  let fg: string | null = null;
  let bg: string | null = null;
  const attrs: number[] = [];
  for (const w0 of words) {
    const w = w0.toLowerCase();
    if (w === "reset") {
      reset = true;
      continue;
    }
    const c = w === "normal" ? "" : colorCode(w, 30);
    if (c !== null) {
      if (fg === null) fg = c;
      else if (bg === null) bg = w === "normal" ? "" : colorCode(w, 40);
      else return null;
      continue;
    }
    let name = w;
    let off = false;
    if (name.startsWith("no")) {
      off = true;
      name = name.slice(2).replace(/^-/, "");
    }
    const a = ATTRS[name];
    if (!a) return null;
    const code = off ? a[1] : a[0];
    if (!attrs.includes(code)) attrs.push(code);
  }
  attrs.sort((x, y) => x - y);
  const parts = [...attrs.map(String), ...(fg ? [fg] : []), ...(bg ? [bg] : [])];
  if (parts.length === 0 && !reset) return "";
  return "\x1b[" + (reset ? ";" : "") + parts.join(";") + "m";
}

/** Wrap each line separately so that pagers do not lose the color. */
export function paint(color: BStr, s: BStr, reset: BStr = RESET): BStr {
  return color === "" || s === "" ? s : color + s + reset;
}
