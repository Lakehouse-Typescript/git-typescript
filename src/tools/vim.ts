import type { BStr } from "../util/bytes.js";
import type { Launch, ToolFiles } from "./tool.js";

/** Vim and its relatives: windows laid out as the user describes them. */

/** Layouts of the variants with a number at the end. */
const FIXED: Record<string, BStr> = { 1: "@LOCAL, REMOTE", 2: "LOCAL, MERGED, REMOTE", 3: "MERGED" };
const DEFAULT = "(LOCAL,BASE,REMOTE)/MERGED";

/** The windows of a layout and how they share the screen; a name is a buffer. */
type Pane = string | { split: "leftabove split" | "leftabove vertical split"; next: string; first: Pane; second: Pane };

/** Where `text` has this separator for the first time outside of parentheses. */
function outside(text: string, separator: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === separator && depth === 0) return i;
  }
  return -1;
}

function readPane(text: string): Pane {
  for (const [separator, split, next] of [["/", "leftabove split", "wincmd j"], [",", "leftabove vertical split", "wincmd l"]] as const) {
    const at = outside(text, separator);
    if (at >= 0) return { split, next, first: readPane(text.slice(0, at)), second: readPane(text.slice(at + 1)) };
  }
  return text.startsWith("(") && text.endsWith(")") ? readPane(text.slice(1, -1)) : text;
}

function tabs(layout: string): string[] {
  const at = outside(layout, "+");
  return at < 0 ? [layout] : [layout.slice(0, at), ...tabs(layout.slice(at + 1))];
}

function commandsFor(pane: Pane, buffers: readonly (string | null)[]): string[] {
  if (typeof pane !== "string") return [pane.split, ...commandsFor(pane.first, buffers), pane.next, ...commandsFor(pane.second, buffers)];
  if (pane === "BASE" && !buffers.includes("BASE")) return ["quit"];
  const at = buffers.indexOf(pane);
  return [at < 0 ? `ERROR: >${pane}<` : `${at + 1}b`];
}

/** What to have the editor do for this layout. The buffers are LOCAL, BASE (when there is one), REMOTE and MERGED. */
export function layoutCommand(layout: BStr, hasBase: boolean): BStr {
  const buffers = hasBase ? ["LOCAL", "BASE", "REMOTE", "MERGED"] : ["LOCAL", "REMOTE", "MERGED"];
  const all = tabs(layout.replace(/[\s@]/g, "")).map((t) => {
    const pane = readPane(t);
    return [...(typeof pane === "string" ? ["silent execute 'bufdo diffthis'"] : []), ...commandsFor(pane, buffers)].join(" | ");
  });
  return `set hidden diffopt-=hiddenoff | echo | ${all.join(" | tabnew | ")} | execute 'tabdo windo diffthis' | tabfirst`;
}

/** The file that holds the outcome: the one marked with "@", if any. */
export function markedFile(layout: BStr, files: ToolFiles): BStr {
  const text = layout.replace(/\s/g, "");
  return text.includes("@LOCAL") ? files.local : text.includes("@REMOTE") ? files.remote : files.merged;
}

/** The layout for a variant like "gvimdiff" or "vimdiff2". */
function layoutFor(tool: string, setting: (key: string) => BStr | null): BStr {
  const fixed = FIXED[tool.slice(-1)];
  if (fixed !== undefined) return fixed;
  return setting(`mergetool.${tool}.layout`) || setting("mergetool.vimdiff.layout") || DEFAULT;
}

export async function mergeWithVim(tool: string, files: ToolFiles, { exec, setting, copy }: Launch): Promise<number> {
  const layout = layoutFor(tool, setting);
  const status = await exec(["-f", "-c", layoutCommand(layout, files.hasBase), files.local, ...(files.hasBase ? [files.base] : []), files.remote, files.merged]);
  const from = markedFile(layout, files);
  if (status === 0 && from !== files.merged) copy(from, files.merged);
  return status;
}

export const diffWithVim = (files: ToolFiles): BStr[] => ["-R", "-f", "-d", "-c", "wincmd l", "-c", "cd $GIT_PREFIX", files.local, files.remote];
