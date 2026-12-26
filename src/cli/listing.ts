import type { Config, ConfigEntry } from "../config/config.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { formatColumns } from "../util/column.js";
import { fatal, type GitError } from "../util/errors.js";
import { splitCommand } from "../util/quote.js";
import { CATEGORIES } from "./command-list.js";
import { execPath } from "./install.js";
import { COMMANDS } from "./registry.js";
import { userConfig } from "./run.js";

/** What commands there are, for `git help`, `git --list-cmds` and guesses about typing errors. */

const COMMON: [group: string, title: string][] = [
  ["init", "start a working area (see also: git help tutorial)"],
  ["worktree", "work on the current change (see also: git help everyday)"],
  ["info", "examine the history and state (see also: git help revisions)"],
  ["history", "grow, mark and tweak your common history"],
  ["remote", "collaborate (see also: git help workflows)"],
];

export const MORE = `
'git help -a' and 'git help -g' list available subcommands and some
concept guides. See 'git help <command>' or 'git help <concept>'
to read about a specific subcommand or concept.
See 'git help git' for an overview of the system.
`;

type Entry = (typeof CATEGORIES)[string][number];

const everything = (): Entry[] => Object.values(CATEGORIES).flat();
/** In no category, but offered when names are completed. */
const EXTRA: Entry[] = [["stage", "Add file contents to the staging area", "complete"]];
const inGroup = (group: string): Entry[] => [...everything(), ...EXTRA].filter((e) => e[2]?.split(" ").includes(group)).sort((a, b) => (a[0] < b[0] ? -1 : 1));

/** Names with their summaries, the summaries aligned. */
export function table(entries: readonly (readonly [string, string, string?])[], width = Math.max(...entries.map((e) => e[0].length))): string {
  return entries.map(([name, text]) => `   ${name.padEnd(width)}   ${text}\n`).join("");
}

/** Names of the commands people use every day. */
export const commonCommands = (): string[] => COMMON.flatMap(([g]) => inGroup(g)).map((e) => e[0]);

/** What plain `git` and `git help` print after the usage. */
export function commonHelp(program = "git"): string {
  const width = Math.max(...commonCommands().map((n) => n.length));
  return "These are common Git commands used in various situations:\n" + COMMON.map(([g, title]) => `\n${title.replace("git help", program + " help")}\n${table(inGroup(g), width)}`).join("") + MORE.replaceAll("git help", program + " help");
}

function programsIn(ctx: Context, dir: BStr): BStr[] {
  try {
    return ctx.fs
      .readdir(dir)
      .filter((e) => e.name.startsWith("git-") && e.kind !== "dir" && ctx.fs.access(`${dir}/${e.name}`, 1))
      .map((e) => e.name.slice(4).replace(/\.exe$/, ""));
  } catch {
    return [];
  }
}

const sorted = (names: Iterable<BStr>): BStr[] => [...new Set(names)].sort((a, b) => (a < b ? -1 : 1));

/** Our own commands, built in or not. */
export function mainCommands(ctx: Context): BStr[] {
  return sorted([...Object.keys(COMMANDS).filter((c) => !COMMANDS[c]!.internal), ...programsIn(ctx, execPath(ctx))]);
}

/** Commands other people's programs on PATH provide. */
export function otherCommands(ctx: Context): BStr[] {
  const main = new Set(mainCommands(ctx));
  const dirs = (ctx.env["PATH"] ?? "").split(":").filter((d) => d !== "" && d !== execPath(ctx));
  return sorted(dirs.flatMap((d) => programsIn(ctx, d))).filter((p) => !main.has(p));
}

/** What a setting is an alias for: `alias.<name>` or `alias.<name>.command`; null for other settings. */
export function aliasName(key: BStr): BStr | null {
  return /^alias\.(?:\.(?![^]*\.))?([^]+?)(?:\.command)?$/.exec(key)?.[1] ?? null;
}

/** The setting that makes `name` an alias; case matters only in the `alias.<name>.command` form. */
export function findAlias(config: Config, name: BStr): ConfigEntry | undefined {
  const plain = [`alias.${name}`.toLowerCase(), `alias..${name}`.toLowerCase()];
  return config.entries.findLast((e) => e.key === `alias.${name}.command` || (!e.key.endsWith(".command") && plain.includes(e.key.toLowerCase())));
}

/** The words an alias stands for. */
export function aliasWords(name: BStr, value: BStr): BStr[] {
  const words = splitCommand(value);
  if (words === null) throw fatal(`bad alias.${name} string: ${value.endsWith("\\") ? "cmdline ends with \\" : "unclosed quote"}`, "CONFIG_INVALID");
  return words;
}

/** All commands in columns, for `git help -a --no-verbose`. */
export function commandColumns(ctx: Context): BStr {
  const layout = { enabled: true, mode: "column", dense: false } as const;
  const others = otherCommands(ctx);
  const list = (names: BStr[]): BStr => formatColumns(ctx, names, layout, { indent: "  ", padding: 2 });
  const out = `available git commands in '${execPath(ctx)}'\n\n${list(mainCommands(ctx))}\n`;
  return others.length ? `${out}git commands available from elsewhere on your $PATH\n\n${list(others)}\n` : out;
}

export const DEPRECATED = ["pack-redundant", "whatchanged"];

/** Built-ins whose arguments are not described by an option table. */
const NO_OPTIONS = new Set([
  "check-ref-format", "credential", "diff", "diff-files", "diff-index", "diff-tree", "fetch-pack", "get-tar-commit-id", "index-pack", "mailsplit",
  "merge-index", "merge-ours", "merge-recursive", "merge-recursive-ours", "merge-recursive-theirs", "merge-subtree", "pack-redundant", "remote-ext",
  "remote-fd", "rev-list", "rev-parse", "unpack-file", "unpack-objects", "upload-archive", "upload-archive--writer",
]);

const builtins = (): string[] => Object.keys(COMMANDS).filter((c) => !COMMANDS[c]!.program);

/** `git --list-cmds=a,b,c` */
export function listCommands(ctx: Context, spec: string): string {
  if (spec === "parseopt") {
    return builtins().filter((c) => !NO_OPTIONS.has(c)).map((c) => c + " ").join("");
  }
  let list: BStr[] = [];
  let rest = spec;
  while (rest !== "") {
    const comma = rest.indexOf(",");
    const s = comma < 0 ? rest : rest.slice(0, comma);
    const unknown = (what: string): GitError => fatal(`unsupported command listing type '${what}'`);
    if (s === "builtins") list.push(...builtins());
    else if (s === "main") list.push(...mainCommands(ctx));
    else if (s === "others") list.push(...otherCommands(ctx));
    else if (s === "alias") list.push(...userConfig(ctx).config.entries.map((e) => aliasName(e.key)).filter((n) => n !== null));
    else if (s === "nohelpers") list = list.filter((c) => !c.includes("--"));
    else if (s === "deprecated") list.push(...DEPRECATED);
    else if (s === "config") list = userChanges(userConfig(ctx).config, list);
    else if (s.startsWith("list-")) {
      const g = s.slice(5);
      const found = CATEGORIES[g] ?? inGroup(g);
      if (!found.length) throw unknown(g);
      list.push(...found.map((e) => e[0]));
    } else throw unknown(rest);
    rest = comma < 0 ? "" : rest.slice(comma + 1);
  }
  return list.map((l) => l + "\n").join("");
}

/** Apply completion.commands: names to add, and with a "-" names to leave out. */
function userChanges(config: Config, list: BStr[]): BStr[] {
  const words = config.get("completion.commands")?.match(/[^ \t\n]+/g);
  if (!words) return list;
  const out = new Set(list);
  for (const w of words) {
    if (w.startsWith("-")) out.delete(w.slice(1));
    else out.add(w);
  }
  return sorted(out);
}
