import type { Repository } from "../repository.js";
import { BOLD, CYAN, GREEN, RED, RESET, YELLOW } from "../util/color.js";
import type { BStr } from "../util/bytes.js";

const DEFAULTS = {
  context: "",
  meta: BOLD,
  frag: CYAN,
  func: "",
  old: RED,
  new: GREEN,
  commit: YELLOW,
  whitespace: "\x1b[41m",
  oldMoved: "\x1b[1;35m",
  oldMovedAlternative: "\x1b[1;34m",
  oldMovedDimmed: "\x1b[2m",
  oldMovedAlternativeDimmed: "\x1b[2;3m",
  newMoved: "\x1b[1;36m",
  newMovedAlternative: "\x1b[1;33m",
  newMovedDimmed: "\x1b[2m",
  newMovedAlternativeDimmed: "\x1b[2;3m",
  contextDimmed: "\x1b[2m",
  oldDimmed: "\x1b[2;31m",
  newDimmed: "\x1b[2;32m",
  contextBold: BOLD,
  oldBold: "\x1b[1;31m",
  newBold: "\x1b[1;32m",
  reset: RESET,
};
export type DiffSlot = keyof typeof DEFAULTS;
/** Escape sequences for the parts of a diff; all empty when color is off. */
export type DiffColors = Record<DiffSlot, BStr>;

const SLOTS = Object.keys(DEFAULTS) as DiffSlot[];
export const NO_COLORS = Object.fromEntries(SLOTS.map((s) => [s, ""])) as DiffColors;

const cache = new WeakMap<object, DiffColors>();

export function diffColors(repo: Repository | null, on: boolean): DiffColors {
  if (!on) return NO_COLORS;
  if (!repo) return DEFAULTS;
  const { config } = repo;
  let c = cache.get(config);
  if (!c) {
    c = { ...DEFAULTS };
    for (const s of SLOTS) if (s !== "reset") c[s] = config.color(`color.diff.${s.toLowerCase()}`, s === "context" ? config.color("color.diff.plain", "") : DEFAULTS[s]);
    cache.set(config, c);
  }
  return c;
}
