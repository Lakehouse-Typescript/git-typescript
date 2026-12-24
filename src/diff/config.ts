import { badVariable, missingValue, type Config, type ConfigEntry } from "../config/config.js";
import { diffColors } from "./colors.js";
import { algorithmName, movedMode, parseMovedWs, submoduleIgnore, wsHighlight } from "./options.js";

/** Bad settings end every diff command, also when the setting would not be used. */

type Check = (e: ConfigEntry, c: Config) => void;

const text: Check = (e) => {
  if (e.value === null) throw missingValue(e);
};
const truth: Check = (e, c) => void c.bool(e.key);
const count: Check = (e, c) => void c.int(e.key);
const positive: Check = (e, c) => {
  if (c.int(e.key)! < 0) throw badVariable(e);
};
const color: Check = (e, c) => {
  if (!/^(always|never|auto)$/i.test(e.value ?? "")) truth(e, c);
};
const known = (what: (v: string) => unknown): Check => (e) => {
  if (e.value === null) throw missingValue(e);
  if (!what(e.value)) throw badVariable(e, `unknown value for config '${e.key}': ${e.value}`);
};

const BASIC: Record<string, Check> = {
  "diff.renamelimit": count,
  "diff.dirstat": text,
  "diff.suppressblankempty": truth,
  "diff.indentheuristic": truth,
  "diff.wserrorhighlight": known((v) => typeof wsHighlight(v) !== "number"),
  "core.whitespace": text,
  "core.quotepath": truth,
};
const PORCELAIN: Record<string, Check> = {
  "color.diff": color,
  "diff.color": color,
  "diff.colormoved": (e) => {
    if (e.value !== null && movedMode(e.value) === null)
      throw badVariable(e, "color moved setting must be one of 'no', 'default', 'blocks', 'zebra', 'dimmed-zebra', 'plain'");
  },
  "diff.colormovedws": (e) => {
    if (e.value === null) throw missingValue(e);
    const problems: string[] = [];
    if (parseMovedWs(e.value, (p) => problems.push(p)) === null) throw badVariable(e, problems.join("\nerror: "));
  },
  "diff.context": positive,
  "diff.interhunkcontext": positive,
  "diff.renames": (e, c) => {
    if (!/^cop(y|ies)$/i.test(e.value ?? "")) truth(e, c);
  },
  "diff.autorefreshindex": truth,
  "diff.mnemonicprefix": truth,
  "diff.noprefix": truth,
  "diff.srcprefix": text,
  "diff.dstprefix": text,
  "diff.relative": truth,
  "diff.statnamewidth": count,
  "diff.statgraphwidth": count,
  "diff.external": text,
  "diff.trustexitcode": truth,
  "diff.wordregex": text,
  "diff.orderfile": text,
  "diff.ignoresubmodules": (e) => {
    if (e.value === null) throw missingValue(e);
    submoduleIgnore(e.value);
  },
  "diff.submodule": text,
  "diff.algorithm": known(algorithmName),
};
const DRIVER: Record<string, Check> = {
  funcname: text, xfuncname: text, textconv: text, command: text, wordregex: text, algorithm: text,
  binary: (e, c) => {
    if (e.value?.toLowerCase() !== "auto") truth(e, c);
  },
  cachetextconv: truth,
  trustexitcode: truth,
};

/** For commands that show a summary of what they did. */
export function checkSummaryConfig(c: Config): void {
  checkDiffConfig(c, true);
  const ui = c.entry("color.ui");
  if (ui) color(ui, c);
}

/** `porcelain`: for the commands people use, which honour more settings. */
export function checkDiffConfig(c: Config, porcelain: boolean): void {
  checkEach(c, porcelain ? { ...BASIC, ...PORCELAIN } : BASIC);
  diffColors(c, true);
}

/** For commands that match lines but do not show a diff. */
export function checkMatchConfig(c: Config): void {
  const names = ["diff.algorithm", "diff.indentheuristic"] as const;
  checkEach(c, Object.fromEntries(names.map((n) => [n, BASIC[n] ?? PORCELAIN[n]!])));
}

function checkEach(c: Config, checks: Record<string, Check>): void {
  for (const e of c.entries) {
    const { key } = e;
    if (!key.startsWith("diff.") && !key.startsWith("co")) continue;
    let check = checks[key];
    if (!check && key.startsWith("diff.")) {
      const dot = key.lastIndexOf(".");
      if (dot > 5) check = DRIVER[key.slice(dot + 1)];
    }
    check?.(e, c);
  }
}
