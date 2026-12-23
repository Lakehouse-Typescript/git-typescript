import { badVariable, entryColor, missingValue, type Config } from "../config/config.js";
import type { BStr } from "../util/bytes.js";

/** Escape sequences for the parts of what grep shows. */

const DEFAULTS = {
  context: "",
  filename: "\x1b[35m",
  function: "",
  lineNumber: "\x1b[32m",
  column: "\x1b[32m",
  matchContext: "\x1b[1;31m",
  matchSelected: "\x1b[1;31m",
  selected: "",
  separator: "\x1b[36m",
};
export type GrepColors = Record<keyof typeof DEFAULTS, BStr>;

const SLOTS = Object.keys(DEFAULTS) as (keyof GrepColors)[];

export function grepColors(config: Config): GrepColors {
  const c: GrepColors = { ...DEFAULTS };
  for (const e of config.entries) {
    const name = /^color\.grep\.(.*)$/.exec(e.key)?.[1];
    if (name === undefined) continue;
    if (name === "match") {
      if (e.value === null) throw badVariable(e, "missing value for 'color.grep.matchcontext'");
      c.matchContext = c.matchSelected = entryColor(e);
      continue;
    }
    const slot = SLOTS.find((s) => s.toLowerCase() === name);
    if (!slot) throw badVariable(e);
    if (e.value === null) throw missingValue(e);
    c[slot] = entryColor(e);
  }
  return c;
}
