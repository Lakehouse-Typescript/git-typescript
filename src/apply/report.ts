import { statSummary } from "../diff/stat.js";
import { modeStr } from "../objects/tree.js";
import type { BStr } from "../util/bytes.js";
import { quotePath } from "../util/quote.js";
import type { FilePatch } from "./types.js";

/** What a patch would do, without doing it. */

const NAME_WIDTH = 50;
const LINE_WIDTH = 70;

const pathOf = (p: FilePatch): BStr => p.newName ?? p.oldName!;

export function statText(patches: readonly FilePatch[]): BStr {
  const names = patches.map((p) => quotePath(pathOf(p)));
  // Old names count for the width though they are not shown.
  const all = patches.flatMap((p) => [p.oldName, p.newName]).filter((n) => n !== null);
  const width = Math.min(NAME_WIDTH, Math.max(0, ...all.map((n) => quotePath(n).length)));
  const most = Math.max(0, ...patches.map((p) => p.added + p.deleted));
  const room = Math.min(most, LINE_WIDTH - width);
  let out = "";
  let added = 0;
  let deleted = 0;
  patches.forEach((p, i) => {
    let name = names[i]!;
    if (name.length > width) {
      name = name.slice(name.length - width + 3);
      const slash = name.indexOf("/");
      name = "..." + (slash < 0 ? name : name.slice(slash));
    }
    out += ` ${name.padEnd(width)} |`;
    added += p.added;
    deleted += p.deleted;
    if (p.isBinary) {
      out += "  Bin\n";
      return;
    }
    let plus = p.added;
    let minus = p.deleted;
    if (most > 0) {
      const total = Math.floor(((plus + minus) * room + Math.floor(most / 2)) / most);
      plus = Math.floor((plus * room + Math.floor(most / 2)) / most);
      minus = total - plus;
    }
    out += `${String(p.added + p.deleted).padStart(5)} ${"+".repeat(plus)}${"-".repeat(minus)}\n`;
  });
  return `${out}${statSummary(patches.length, added, deleted)}\n`;
}

export function numstatText(patches: readonly FilePatch[], nul: boolean): BStr {
  return patches.map((p) => {
    const name = pathOf(p);
    return `${p.isBinary ? "-\t-" : `${p.added}\t${p.deleted}`}\t${nul ? `${name}\0` : `${quotePath(name)}\n`}`;
  }).join("");
}

function movedText(p: FilePatch, verb: string): BStr {
  const from = p.oldName!;
  const to = p.newName!;
  let common = 0;
  for (let i = 0; i < from.length && from[i] === to[i]; i++) if (from[i] === "/") common = i + 1;
  const names = common ? `${from.slice(0, common)}{${from.slice(common)} => ${to.slice(common)}}` : `${from} => ${to}`;
  return ` ${verb} ${names} (${p.score}%)\n`;
}

export function summaryText(patches: readonly FilePatch[]): BStr {
  let out = "";
  const made = (verb: string, mode: number, name: BStr): BStr => ` ${verb} ${mode ? `mode ${modeStr(mode).padStart(6, "0")} ` : ""}${name}\n`;
  for (const p of patches) {
    if (p.isNew !== false) {
      out += made("create", p.newMode, p.newName!);
      continue;
    }
    if (p.isDelete !== false) {
      out += made("delete", p.oldMode, p.oldName!);
      continue;
    }
    const moved = p.isRename || p.isCopy;
    if (moved) out += movedText(p, p.isRename ? "rename" : "copy");
    else if (p.score) out += ` rewrite ${p.newName} (${p.score}%)\n`;
    if (p.oldMode && p.newMode && p.oldMode !== p.newMode) out += ` mode change ${modeStr(p.oldMode)} => ${modeStr(p.newMode)}${moved || p.score ? "" : ` ${p.newName}`}\n`;
  }
  return out;
}
