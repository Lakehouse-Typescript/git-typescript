import type { Invocation } from "../cli/command.js";
import { CATEGORIES } from "../cli/command-list.js";
import { HTML_PATH, INFO_PATH, MAN_PATH } from "../cli/install.js";
import { aliasName, aliasWords, commandColumns, commonHelp, findAlias, mainCommands, MORE, otherCommands, table } from "../cli/listing.js";
import { childEnv, usageText } from "../cli/main.js";
import { Options } from "../cli/options.js";
import { userConfig } from "../cli/run.js";
import { badLine, type Config, missingValue } from "../config/config.js";
import { settingNames } from "../config/names.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { dirname } from "../util/paths.js";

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

type Action = "all" | "guides" | "user-interfaces" | "developer-interfaces" | "config" | "config-for-completion" | "config-sections-for-completion" | "aliases-for-completion";
type Format = "man" | "info" | "web";

function aliasesOf(config: Config): [BStr, BStr][] {
  const list: [BStr, BStr][] = [];
  for (const e of config.entries) {
    const name = aliasName(e.key);
    if (name === null) continue;
    if (e.value === null) throw missingValue(e);
    list.push([name, e.value]);
  }
  return list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function allCommands(ctx: Context, config: Config, o: { external: boolean; aliases: boolean }): string {
  const known = TITLES.flatMap(([cat]) => CATEGORIES[cat]!);
  const aliases = o.aliases ? aliasesOf(config) : [];
  const width = Math.max(...known.map((e) => e[0].length));
  let out = "See 'git help <command>' to read about a specific subcommand\n";
  for (const [cat, title] of TITLES) out += `\n${title}\n${table(CATEGORIES[cat]!.toSorted((a, b) => (a[0] < b[0] ? -1 : 1)), width)}`;
  const others = o.external ? otherCommands(ctx) : [];
  if (others.length) out += "\nExternal commands\n" + others.map((x) => `   ${x}\n`).join("");
  if (aliases.length) out += `\nCommand aliases\n${table(aliases, Math.max(width, ...aliases.map((a) => a[0].length)))}`;
  return out;
}

const upTo = (stop: RegExp): string[] => [...new Set(settingNames().map((n) => n.slice(0, (n + "<.").search(stop))))];

// ---- showing a manual page

/** Viewers `man.viewer` may name without saying how to call them. */
const VIEWERS: Record<string, (ctx: Context, page: string, path: BStr | null) => number | null> = {
  man: (ctx, page, path) => start(ctx, [path ?? "man", page]),
  woman: (ctx, page, path) => {
    const client = path ?? "emacsclient";
    const r = ctx.run([client, "--version"], { stderr: "pipe" });
    if (r.error) {
      ctx.error(`cannot run ${client}: ${strerror({ code: r.error })}`);
      ctx.error("Failed to start emacsclient.");
      return null;
    }
    const said = `${String.fromCharCode(...r.stdout)}${String.fromCharCode(...r.stderr)}`;
    if (!said.startsWith("emacsclient")) {
      ctx.error("Failed to parse emacsclient version.");
      return null;
    }
    const version = Number.parseInt(said.slice(11), 10) || 0;
    if (version < 22) {
      ctx.error(`emacsclient version '${version}' too old (< 22).`);
      return null;
    }
    return start(ctx, [client, "-e", `(woman "${page}")`]);
  },
  konqueror: (ctx, page, path) => {
    if (!ctx.env["DISPLAY"]) return null;
    const client = path === null ? "kfmclient" : path.endsWith("/konqueror") ? `${dirname(path)}/kfmclient` : path;
    return start(ctx, [client, "newTab", `man:${page}(1)`]);
  },
};

function start(ctx: Context, argv: BStr[], env: Record<string, BStr> = {}): number | null {
  const r = ctx.run(argv, { env: { ...ctx.env, ...env }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  if (!r.error) return r.status;
  ctx.warning(`failed to exec '${argv[0]}': ${strerror({ code: r.error })}`);
  return null;
}

function showMan(ctx: Context, config: Config, page: string): number {
  const wanted: BStr[] = [];
  const paths = new Map<BStr, BStr>();
  const programs = new Map<BStr, BStr>();
  for (const e of config.entries) {
    if (!e.key.startsWith("man.")) continue;
    const [, tool = "", what = ""] = /^man\.(?:([^]*)\.)?([^.]*)$/.exec(e.key) ?? [];
    if (e.key === "man.viewer") {
      if (e.value === null) throw missingValue(e);
      wanted.push(e.value);
    } else if (tool !== "" && (what === "path" || what === "cmd")) {
      if (e.value === null) throw missingValue(e);
      const known = tool in VIEWERS;
      if (what === "path" && known) paths.set(tool, e.value);
      else if (what === "cmd" && !known) programs.set(tool, e.value);
      else if (what === "path") ctx.warning(`'${tool}.path': path for unsupported man viewer.\nPlease consider using 'man.<tool>.cmd' instead.`);
      else ctx.warning(`'${tool}.cmd': cmd for supported man viewer.\nPlease consider using 'man.<tool>.path' instead.`);
    }
  }
  const fallback = ctx.env["GIT_MAN_VIEWER"];
  if (fallback) wanted.push(fallback);
  ctx.env["MANPATH"] = `${MAN_PATH}:${ctx.env["MANPATH"] ?? ""}`;
  for (const name of [...wanted, "man"]) {
    const program = programs.get(name);
    let status: number | null = null;
    if (VIEWERS[name]) status = VIEWERS[name](ctx, page, paths.get(name) ?? null);
    else if (program !== undefined) status = start(ctx, ["/bin/sh", "-c", `${program} ${page}`]);
    else ctx.warning(`'${name}': unknown man viewer.`);
    if (status !== null) return status;
  }
  throw fatal("no man viewer handled the request", "UNSUPPORTED");
}

function showWeb(ctx: Context, config: Config, page: string): number {
  const base = config.get("help.htmlpath") ?? HTML_PATH;
  const isFile = !base.includes("://");
  const path = `${base}/${page}.html`;
  if (isFile && !ctx.fs.stat(ctx.abs(path))) throw fatal(`'${path}': documentation file not found.`, "NOT_FOUND");
  return start(ctx, ["git", "web--browse", "-c", "help.browser", path], childEnv(ctx)) ?? 128;
}

function pageName(ctx: Context, topic: BStr): string {
  if (topic === "" || topic === "git") return "git";
  if (topic.startsWith("git")) return topic;
  if (mainCommands(ctx).includes(topic)) return `git-${topic}`;
  return topic === "scalar" ? topic : `git${topic}`;
}

/** Shows the page about a command or guide; `topic` may be an alias, whose first word then counts. */
function showPage(ctx: Context, topic: BStr, o: { format: Format | null; commandsOnly: boolean }): number {
  const config = userConfig(ctx).config;
  let name = topic;
  const alias = mainCommands(ctx).includes(topic) ? undefined : findAlias(config, topic);
  if (alias) {
    const { value } = alias;
    if (value === null) throw badLine(alias, `missing value for '${alias.key}'`);
    const text = `'${topic}' is aliased to '${value}'\n`;
    if (!o.commandsOnly || value.startsWith("!")) {
      ctx.out(text);
      return 0;
    }
    ctx.err(text);
    name = aliasWords(topic, value)[0] ?? "";
  } else if (o.commandsOnly && !mainCommands(ctx).includes(topic) && !otherCommands(ctx).includes(topic)) {
    ctx.err(`git: '${topic}' is not a git command. See 'git --help'.\n`);
    return 1;
  }
  const page = pageName(ctx, name);
  const f = config.entry("help.format");
  if (f && f.value === null) throw missingValue(f);
  let format = o.format;
  if (f?.value === "man" || f?.value === "info") format ??= f.value;
  else if (f?.value === "web" || f?.value === "html") format ??= "web";
  else if (f) throw fatal(`unrecognized help format '${f.value}'`, "CONFIG_INVALID");
  if (format === "web") return showWeb(ctx, config, page);
  if (format !== "info") return showMan(ctx, config, page);
  const r = ctx.run(["info", "gitman", page], { env: { ...ctx.env, INFOPATH: INFO_PATH }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  if (r.error) throw fatal("no info viewer handled the request", "UNSUPPORTED");
  return r.status;
}

export function help(c: Invocation): number {
  const { ctx } = c;
  let action = null as Action | null;
  let format = null as Format | null;
  let external: boolean | null = null;
  let aliases: boolean | null = null;
  let verbose = true;
  let commandsOnly = false;
  const p = new Options(ctx, [
    "git help [-a|--all] [--[no-]verbose] [--[no-]external-commands] [--[no-]aliases]",
    "git help [[-i|--info] [-m|--man] [-w|--web]] [<command>|<doc>]",
    "git help [-g|--guides]",
    "git help [-c|--config]",
    "git help [--user-interfaces]",
    "git help [--developer-interfaces]",
  ]);
  const listing = (spec: string, name: Action, text: string, hidden = false): unknown => p.mode(spec, text, () => (action = name), { hidden });
  const viewer = (spec: string, name: Format, text: string): unknown => p.bool(spec, text, (v) => (format = v ? name : null));
  listing("a,all", "all", "print all available commands");
  p.bool("external-commands", "show external commands in --all", (v) => (external = v));
  p.bool("aliases", "show aliases in --all", (v) => (aliases = v));
  p.bool("exclude-guides", "exclude guides", (v) => (commandsOnly = v), { hidden: true });
  viewer("m,man", "man", "show man page");
  viewer("w,web", "web", "show manual in web browser");
  viewer("i,info", "info", "show info page");
  p.bool("v,verbose", "print command description", (v) => (verbose = v));
  listing("g,guides", "guides", "print list of useful guides");
  listing("user-interfaces", "user-interfaces", "print list of user-facing repository, command and file interfaces");
  listing("developer-interfaces", "developer-interfaces", "print list of file formats, protocols and other developer interfaces");
  listing("c,config", "config", "print all configuration variable names");
  listing("config-for-completion", "config-for-completion", "", true);
  listing("config-sections-for-completion", "config-sections-for-completion", "", true);
  listing("aliases-for-completion", "aliases-for-completion", "", true);
  const rest = p.parse(c.args);
  if (action !== "all" && (external !== null || aliases !== null)) throw p.usageFatal("the '--no-[external-commands|aliases]' options can only be used with '--all'");
  if (action !== null && rest.length) throw p.usageFatal(`the '--${action}' option doesn't take any non-option arguments`);
  if (action !== null && format !== null) throw p.usageFatal(`options '--${action}' and '--${format}' cannot be used together`);
  switch (action) {
    case "all":
      if (verbose) {
        c.page();
        ctx.out(allCommands(ctx, userConfig(ctx).config, { external: external ?? true, aliases: aliases ?? true }));
        return 0;
      }
      ctx.out(`${usageText(ctx)}\n${commandColumns(ctx)}${MORE.slice(1)}`);
      break;
    case "guides":
      ctx.out(`The Git concept guides are:\n${table(CATEGORIES["guide"]!)}${MORE}`);
      return 0;
    case "user-interfaces":
      ctx.out(`User-facing repository, command and file interfaces:\n${table(CATEGORIES["userinterfaces"]!)}\n`);
      return 0;
    case "developer-interfaces":
      ctx.out(`File formats, protocols and other developer interfaces:\n${table(CATEGORIES["developerinterfaces"]!)}\n`);
      return 0;
    case "config":
      c.page();
      ctx.out(settingNames().join("\n") + "\n\n'git help config' for more information\n");
      return 0;
    case "config-for-completion":
      ctx.out(upTo(/[*<]/).map((n) => n + "\n").join(""));
      return 0;
    case "config-sections-for-completion":
      ctx.out(upTo(/\./).map((n) => n + "\n").join(""));
      return 0;
    case "aliases-for-completion":
      ctx.out(aliasesOf(userConfig(ctx).config).map(([name, value]) => `${name}\n${value}\0`).join(""));
      return 0;
    case null:
      if (rest.length) return showPage(ctx, rest[0]!, { format, commandsOnly });
  }
  ctx.out(`${usageText(ctx)}\n${commonHelp(ctx.programName)}`);
  return 0;
}
