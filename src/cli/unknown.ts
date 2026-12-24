import { type Config, entryInt, parseBool, parseInteger } from "../config/config.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { askTerminal } from "../util/terminal.js";
import { aliasName, commonCommands, mainCommands, otherCommands } from "./listing.js";

/** Help for commands that do not exist: guess what was meant. */

/** Edit distance where swapping neighbours is free and leaving letters out is cheap. */
function distance(a: BStr, b: BStr): number {
  let before: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 0; i < a.length; i++) {
    const next = [(i + 1) * 3];
    for (let j = 0; j < b.length; j++) {
      let v = row[j]! + (a[i] === b[j] ? 0 : 2);
      if (i > 0 && j > 0 && a[i - 1] === b[j] && a[i] === b[j - 1]) v = Math.min(v, before[j - 1]!);
      next.push(Math.min(v, row[j + 1]! + 3, next[j]! + 1));
    }
    before = row;
    row = next;
  }
  return row[b.length]!;
}

/** Names further apart than this are no typing errors. */
const FAR = 5;

type Mode = "show" | "never" | "ask" | { delay: number };

function correctionMode(ctx: Context, config: Config): Mode {
  const e = config.entry("help.autocorrect");
  if (!e) return "show";
  const v = e.value;
  if (v === "never") return "never";
  if (v === "show") return "show";
  if (v === "immediate") return { delay: 0 };
  if (v === "prompt") return ctx.stdin.isTTY && ctx.stderr.isTTY ? "ask" : "never";
  const flag = v === null || typeof parseInteger(v) !== "number" ? parseBool(v) : null;
  if (flag !== null) return flag ? { delay: 0 } : "show";
  const n = entryInt(e);
  return n === 0 ? "show" : { delay: n > 1 ? n : 0 };
}

/** Says that a command does not exist. Returns a status, or the name of the command to run instead. */
export function unknownCommand(ctx: Context, config: Config, name: BStr): number | BStr {
  const mode = correctionMode(ctx, config);
  const lost = `git: '${name}' is not a git command. See 'git --help'.\n`;
  if (mode === "never") {
    ctx.because("USAGE");
    ctx.err(lost);
    return 1;
  }
  const common = new Set(commonCommands());
  const names = new Set([...mainCommands(ctx), ...otherCommands(ctx)]);
  for (const e of config.entries) {
    const alias = aliasName(e.key);
    if (alias !== null) names.add(alias);
  }
  const scored = [...names].map((n) => ({ n, far: common.has(n) && n.startsWith(name) ? -1 : distance(name, n) }));
  scored.sort((x, y) => x.far - y.far || (x.n < y.n ? -1 : 1));
  const starts = scored.filter((s) => s.far < 0);
  const rest = scored.slice(starts.length);
  const best = rest[0]?.far ?? Infinity;
  const near = best <= FAR ? [...starts, ...rest.filter((s) => s.far === best)].map((s) => s.n) : [];

  if (mode !== "show" && near.length === 1) {
    const [found] = near as [BStr];
    ctx.err(`WARNING: You called a Git command named '${name}', which does not exist.\n`);
    if (mode === "ask") {
      if (/^y/i.test(askTerminal(ctx, `Run '${found}' instead [y/N]? `, true))) return found;
      ctx.because("USAGE");
      return 1;
    }
    if (mode.delay === 0) ctx.err(`Continuing under the assumption that you meant '${found}'.\n`);
    else {
      ctx.err(`Continuing in ${(mode.delay / 10).toFixed(1)} seconds, assuming that you meant '${found}'.\n`);
      ctx.platform.sleep(mode.delay * 100);
    }
    return found;
  }
  ctx.because("USAGE");
  ctx.err(lost);
  if (near.length) ctx.err(`\nThe most similar command${near.length === 1 ? " is" : "s are"}\n${near.map((n) => `\t${n}\n`).join("")}`);
  return 1;
}
