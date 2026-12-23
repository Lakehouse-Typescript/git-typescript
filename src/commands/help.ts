import type { Invocation } from "../cli/command.js";
import { CATEGORIES } from "../cli/command-list.js";
import { execPath, USAGE_TEXT } from "../cli/main.js";
import { Options, USAGE } from "../cli/options.js";
import { COMMANDS } from "../cli/registry.js";
import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { protectedConfig } from "../setup.js";
import { toText, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";

const COMMON: [group: string, title: string][] = [
  ["init", "start a working area (see also: git help tutorial)"],
  ["worktree", "work on the current change (see also: git help everyday)"],
  ["info", "examine the history and state (see also: git help revisions)"],
  ["history", "grow, mark and tweak your common history"],
  ["remote", "collaborate (see also: git help workflows)"],
];
const TITLES: [category: string, title: string][] = [
  ["mainporcelain", "Main Porcelain Commands"],
  ["ancillarymanipulators", "Ancillary Commands / Manipulators"],
  ["ancillaryinterrogators", "Ancillary Commands / Interrogators"],
  ["foreignscminterface", "Interacting with Others"],
  ["plumbingmanipulators", "Low-level Commands / Manipulators"],
  ["plumbinginterrogators", "Low-level Commands / Interrogators"],
  ["synchingrepositories", "Low-level Commands / Syncing Repositories"],
  ["purehelpers", "Low-level Commands / Internal Helpers"],
  ["userinterfaces", "User-facing repository, command and file interfaces"],
  ["developerinterfaces", "Developer-facing file formats, protocols and other interfaces"],
];
const MORE = `
'git help -a' and 'git help -g' list available subcommands and some
concept guides. See 'git help <command>' or 'git help <concept>'
to read about a specific subcommand or concept.
See 'git help git' for an overview of the system.
`;

/** What plain `git` and `git help` print. */
export function commonHelp(): string {
  const width = Math.max(...Object.values(CATEGORIES).flat().filter((e) => COMMON.some(([g]) => e[2]?.split(" ").includes(g))).map((e) => e[0].length));
  let out = "These are common Git commands used in various situations:\n";
  for (const [g, title] of COMMON) {
    out += `\n${title}\n`;
    for (const e of Object.values(CATEGORIES).flat()) if (e[2]?.split(" ").includes(g)) out += `   ${e[0].padEnd(width + 2)} ${e[1]}\n`.replace(/^( {3}\S+ *) (?=\S)/, "$1 ");
  }
  return out + MORE;
}

function programsIn(ctx: Context, dir: BStr): BStr[] {
  try {
    return ctx.fs.readdir(dir).filter((e) => e.name.startsWith("git-") && e.kind !== "dir" && ctx.fs.access(`${dir}/${e.name}`, 1)).map((e) => e.name.slice(4).replace(/\.exe$/, ""));
  } catch {
    return [];
  }
}

const DEPRECATED = ["pack-redundant", "whatchanged"];

function allMain(ctx: Context): BStr[] {
  return [...new Set([...Object.keys(COMMANDS), ...programsIn(ctx, execPath(ctx))])].sort();
}
function others(ctx: Context): BStr[] {
  const main = new Set(allMain(ctx));
  const out = new Set<BStr>();
  for (const d of (ctx.env["PATH"] ?? "").split(":")) if (d && d !== execPath(ctx)) for (const p of programsIn(ctx, d)) if (!main.has(p)) out.add(p);
  return [...out].sort();
}

/** `git --list-cmds=a,b,c` */
export function listCommands(ctx: Context, spec: string): string {
  let list: BStr[] = [];
  const config = (): Config => protectedConfig(ctx);
  for (const s of spec.split(",")) {
    if (s === "builtins") list.push(...Object.keys(COMMANDS));
    else if (s === "main") list.push(...allMain(ctx));
    else if (s === "others") list.push(...others(ctx));
    else if (s === "parseopt") return Object.keys(COMMANDS).filter((c) => !NO_OPTIONS.has(c)).join(" ");
    else if (s === "alias") list.push(...config().entries.filter((e) => e.key.startsWith("alias.")).map((e) => e.key.slice(6)));
    else if (s === "nohelpers") list = list.filter((c) => !c.includes("--"));
    else if (s === "deprecated") list.push(...DEPRECATED);
    else if (s === "config") {
      for (const w of (config().get("completion.commands") ?? "").split(/\s+/)) {
        if (w.startsWith("-")) list = list.filter((c) => c !== w.slice(1));
        else if (w) list.push(w);
      }
    } else if (s.startsWith("list-")) {
      const g = s.slice(5);
      if (CATEGORIES[g]) list.push(...CATEGORIES[g]!.map((e) => e[0]));
      else {
        const m = Object.values(CATEGORIES).flat().filter((e) => e[2]?.split(" ").includes(g));
        if (!m.length) throw fatal(`unsupported command listing type '${g}'`);
        list.push(...m.map((e) => e[0]));
      }
    } else throw fatal(`unsupported command listing type '${s}'`);
  }
  return list.map((l) => l + "\n").join("");
}
/** Built-ins whose arguments are not described by an option table. */
const NO_OPTIONS = new Set(["check-ref-format", "credential", "diff", "diff-files", "diff-index", "diff-tree", "fetch-pack", "get-tar-commit-id", "index-pack", "mailsplit", "merge-index", "merge-ours", "merge-recursive", "merge-recursive-ours", "merge-recursive-theirs", "merge-subtree", "pack-redundant", "remote-ext", "remote-fd", "rev-list", "rev-parse", "submodule--helper", "unpack-file", "unpack-objects", "upload-archive", "upload-archive--writer"]);

/** Edit distance with cheap swaps and insertions, for "did you mean". */
function distance(a: string, b: string, swap: number, subst: number, insert: number, del: number): number {
  let row0: number[] = [];
  let row1 = Array.from({ length: b.length + 1 }, (_, j) => j * insert);
  for (let i = 0; i < a.length; i++) {
    const row2 = [(i + 1) * del];
    for (let j = 0; j < b.length; j++) {
      let v = row1[j]! + (a[i] === b[j] ? 0 : subst);
      if (i > 0 && j > 0 && a[i - 1] === b[j] && a[i] === b[j - 1]) v = Math.min(v, row0[j - 1]! + swap);
      v = Math.min(v, row1[j + 1]! + del, row2[j]! + insert);
      row2.push(v);
    }
    row0 = row1;
    row1 = row2;
  }
  return row1[b.length]!;
}

/** Explain an unknown command. Returns a status, or the command to run instead. */
export function unknownCommand(ctx: Context, config: Config, name: BStr): number | BStr {
  const raw = config.get("help.autocorrect");
  let delay = 0;
  let mode: "off" | "never" | "now" | "prompt" | "delay" = "off";
  if (raw !== null) {
    if (raw === "immediate") mode = "now";
    else if (raw === "never") mode = "never";
    else if (raw === "prompt") mode = "prompt";
    else if (raw === "show") mode = "off";
    else if (/^-?\d+$/.test(raw)) {
      delay = Number(raw);
      mode = delay < 0 || delay === 1 ? "now" : delay === 0 ? "off" : "delay";
    } else {
      const b = config.bool("help.autocorrect", false);
      mode = b ? "now" : "off";
    }
  }
  if (mode !== "never") {
    const common = new Set(Object.values(CATEGORIES).flat().filter((e) => COMMON.some(([g]) => e[2]?.split(" ").includes(g))).map((e) => e[0]));
    const names = new Set([...allMain(ctx), ...others(ctx), ...config.entries.filter((e) => /^alias\.[^.]+$/.test(e.key)).map((e) => e.key.slice(6))]);
    const scored = [...names].filter((n) => !n.includes("--")).sort().map((n) => ({ n, d: common.has(n) && n.startsWith(name) ? 0 : distance(name, n, 0, 2, 1, 3) + 1 }));
    scored.sort((x, y) => x.d - y.d || (x.n < y.n ? -1 : 1));
    const prefixed = scored.filter((s) => s.d === 0);
    const best = prefixed.length ? 0 : (scored[0]?.d ?? 99);
    const near = best < 7 ? scored.filter((s) => s.d === best) : [];
    if (near.length === 1 && mode !== "off") {
      ctx.err(`WARNING: You called a Git command named '${name}', which does not exist.\n`);
      if (mode === "now") {
        ctx.err(`Continuing under the assumption that you meant '${near[0]!.n}'.\n`);
        return near[0]!.n;
      }
      if (mode === "prompt") {
        ctx.err(`Run '${near[0]!.n}' instead [y/N]? `);
        const a = ctx.stdin.readLine() ?? "";
        if (!/^y/i.test(a)) return 1;
        return near[0]!.n;
      }
      ctx.err(`Continuing in ${(delay / 10).toFixed(1)} seconds, assuming that you meant '${near[0]!.n}'.\n`);
      ctx.platform.sleep(delay * 100);
      return near[0]!.n;
    }
    ctx.err(`git: '${name}' is not a git command. See 'git --help'.\n`);
    if (near.length) {
      ctx.err(`\nThe most similar command${near.length === 1 ? " is" : "s are"}\n`);
      for (const s of near) ctx.err(`\t${s.n}\n`);
    }
    return 1;
  }
  ctx.err(`git: '${name}' is not a git command. See 'git --help'.\n`);
  return 1;
}

function listing(cat: string, width?: number): string {
  const l = CATEGORIES[cat]!;
  const w = width ?? Math.max(...l.map((e) => e[0].length));
  return l.map((e) => `   ${e[0].padEnd(w)}   ${e[1]}\n`).join("");
}

export async function help(c: Invocation): Promise<number> {
  const { ctx } = c;
  let action = "";
  let format: "man" | "info" | "web" | null = null;
  let external = true;
  let aliases = true;
  let verbose = true;
  const p = new Options(ctx, [
    "git help [-a|--all] [--[no-]verbose] [--[no-]external-commands] [--[no-]aliases]",
    "git help [[-i|--info] [-m|--man] [-w|--web]] [<command>|<doc>]",
    "git help [-g|--guides]",
    "git help [-c|--config]",
    "git help [--user-interfaces]",
    "git help [--developer-interfaces]",
  ]);
  p.mode("a,all", "print all available commands", () => (action = "all"));
  p.bool("external-commands", "show external commands in --all", (v) => (external = v));
  p.bool("aliases", "show aliases in --all", (v) => (aliases = v));
  p.flag("m,man", "show man page", () => (format = "man"));
  p.flag("w,web", "show manual in web browser", () => (format = "web"));
  p.flag("i,info", "show info page", () => (format = "info"));
  p.bool("v,verbose", "print command description", (v) => (verbose = v));
  p.mode("g,guides", "print list of useful guides", () => (action = "guides"));
  p.mode("user-interfaces", "print list of user-facing repository, command and file interfaces", () => (action = "user"));
  p.mode("developer-interfaces", "print list of file formats, protocols and other developer interfaces", () => (action = "developer"));
  p.mode("c,config", "print all configuration variable names", () => (action = "config"));
  p.mode("config-for-completion", "", () => (action = "config-completion"), { hidden: true });
  p.mode("config-sections-for-completion", "", () => (action = "config-sections"), { hidden: true });
  const rest = p.parse(c.args);
  if (action !== "" && action !== "all" && (rest.length || format)) {
    const flag = { guides: "--guides", user: "--user-interfaces", developer: "--developer-interfaces", config: "--config", "config-completion": "--config-for-completion", "config-sections": "--config-sections-for-completion" }[action];
    if (format) throw p.usageFatal(`'${flag}' cannot be combined with -i, -m or -w`);
    throw p.usageFatal(`the '${flag}' option doesn't take any non-option arguments`);
  }
  if (action !== "all" && (!external || !aliases)) throw p.usageFatal("the '--no-[external-commands|aliases]' options can only be used with '--all'");
  if (action === "all") {
    if (rest.length) throw p.usageFatal("the '--all' option doesn't take any non-option arguments");
    if (format) throw p.usageFatal("'--all' cannot be combined with -i, -m or -w");
    if (verbose) {
      let out = "See 'git help <command>' to read about a specific subcommand\n";
      const merged = new Map<string, [string, string, string?][]>();
      for (const [cat, title] of TITLES) merged.set(title, [...(merged.get(title) ?? []), ...CATEGORIES[cat]!]);
      const w = Math.max(...[...merged.values()].flat().map((e) => e[0].length));
      for (const [title, l] of merged) out += `\n${title}\n` + l.sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((e) => `   ${e[0].padEnd(w)}   ${e[1]}\n`).join("");
      if (external) {
        const o = others(ctx);
        if (o.length) out += "\nExternal commands\n" + o.map((x) => `   ${x}\n`).join("");
      }
      if (aliases) {
        const a = protectedConfig(ctx).entries.filter((e) => e.key.startsWith("alias."));
        if (a.length) {
          const aw = Math.max(...a.map((e) => e.key.length - 6));
          out += "\nCommand aliases\n" + a.map((e) => `   ${e.key.slice(6).padEnd(aw)}   ${e.value}\n`).join("");
        }
      }
      ctx.out(out);
      return 0;
    }
    ctx.out(USAGE_TEXT + `\navailable git commands in '${execPath(ctx)}'\n\n` + allMain(ctx).map((x) => `  ${x}\n`).join("") + MORE);
    return 0;
  }
  if (action === "guides") {
    ctx.out(`\nThe Git concept guides are:\n${listing("guide")}${MORE}`.slice(1).replace("See 'git help git' for an overview of the system.\n", ""));
    return 0;
  }
  if (action === "user") {
    ctx.out(`User-facing repository, command and file interfaces:\n${listing("userinterfaces")}\n`);
    return 0;
  }
  if (action === "developer") {
    ctx.out(`File formats, protocols and other developer interfaces:\n${listing("developerinterfaces")}\n`);
    return 0;
  }
  if (action.startsWith("config")) {
    ctx.out("");
    return 0;
  }
  if (rest.length === 0) {
    ctx.out(USAGE_TEXT + "\n" + commonHelp());
    return 0;
  }
  const topic = rest[0]!;
  const conf = protectedConfig(ctx);
  const alias = conf.entry(`alias.${topic.toLowerCase()}`);
  if (alias && !COMMANDS[topic]) {
    ctx.err(`'${topic}' is aliased to '${alias.value}'\n`);
    return 0;
  }
  const known = Object.values(CATEGORIES).flat().some((e) => e[0] === topic);
  const page = topic === "git" ? "git" : COMMANDS[topic] || CATEGORIES["purehelpers"]!.some((e) => e[0] === topic) || !known ? `git-${topic}` : `git${topic}`;
  const fromConfig = conf.get("help.format");
  const use = format ?? (fromConfig === "info" ? "info" : fromConfig === "web" || fromConfig === "html" ? "web" : "man");
  if (!ctx.canSpawn) throw new GitError("UNSUPPORTED", "manual pages need a terminal");
  if (use === "web") {
    const base = conf.get("help.htmlpath") ?? "https://git-scm.com/docs";
    const r = ctx.run(["git", "web--browse", "-c", "help.browser", `${base}/${page}${base.includes("://") ? "" : ".html"}`], { stdout: "inherit" });
    return r.status;
  }
  const r = ctx.run(use === "info" ? ["info", "gitman", page] : ["man", page], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  if (r.error) throw fatal(`no man viewer handled the request: ${strerror({ code: r.error })}`);
  if (r.status !== 0) throw new ExitError(r.status);
  return 0;
}

export { toText, USAGE };
