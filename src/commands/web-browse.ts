import type { Invocation } from "../cli/command.js";
import { userConfig } from "../cli/run.js";
import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { dirname } from "../util/paths.js";

/** Opens pages in whatever browser there is. */

const USAGE = "usage: git web--browse [--browser=browser|--tool=browser] [--config=conf.var] url/file ...\n";

const ON_A_DESKTOP = ["firefox", "iceweasel", "google-chrome", "chrome", "chromium", "chromium-browser", "konqueror", "opera", "seamonkey", "iceape", "dillo", "xdg-open"];
const IN_A_TERMINAL = ["w3m", "elinks", "links", "lynx"];
const BY_SYSTEM = ["open", "start", "cygstart"];
const KNOWN = new Set([...ON_A_DESKTOP, ...IN_A_TERMINAL, ...BY_SYSTEM]);
const TABS = new Set(["firefox", "iceweasel", "seamonkey", "iceape"]);

function onPath(ctx: Context, program: BStr): boolean {
  const dirs = program.includes("/") ? [""] : (ctx.env["PATH"] ?? "").split(":").map((d) => `${d || "."}/`);
  return dirs.some((d) => {
    const st = ctx.fs.stat(ctx.abs(d + program));
    return st !== null && (st.mode & 0o170000) === 0o100000 && ctx.fs.access(ctx.abs(d + program), 1);
  });
}

function programFor(ctx: Context, config: Config, tool: string): BStr {
  const path = config.get(`browser.${tool}.path`);
  if (path !== null) return path;
  // Some systems have it under one name, some under the other.
  if (tool === "chromium" && onPath(ctx, "chromium-browser")) return "chromium-browser";
  if (tool === "chrome" && onPath(ctx, "google-chrome")) return "google-chrome";
  return tool;
}

function defaultTool(ctx: Context, config: Config): string | null {
  const { env } = ctx;
  let list = IN_A_TERMINAL;
  if (env["DISPLAY"] || env["WAYLAND_DISPLAY"]) list = [...ON_A_DESKTOP, ...list];
  if (env["DISPLAY"] && env["KDE_FULL_SESSION"] === "true") list = ["konqueror", ...list];
  if (env["SECURITYSESSIONID"] || env["TERM_PROGRAM"]) list = ["open", ...list];
  if (env["MSYSTEM"] || env["SYSTEMROOT"]) list = ["start", "cygstart", ...list];
  return list.find((t) => onPath(ctx, t === "konqueror" ? "kfmclient" : programFor(ctx, config, t))) ?? null;
}

export function webBrowse(c: Invocation): number {
  const { ctx } = c;
  let tool: BStr | null = null;
  let setting: BStr | null = null;
  const args = [...c.args];
  if (args.length === 1 && args[0] === "-h") {
    ctx.out(USAGE);
    return 0;
  }
  while (args[0]?.startsWith("-") && args[0] !== "--") {
    const m = /^(-[btc]|--browser|--tool|--config)(?:=([^]*))?$/.exec(args.shift()!);
    const value = m?.[2] ?? (m ? args.shift() : undefined);
    if (!m || value === undefined) args.length = 0;
    else if (m[1] === "-c" || m[1] === "--config") setting = value;
    else tool = value;
  }
  if (args.length === 0) {
    ctx.err(USAGE);
    return 1;
  }
  const { config } = userConfig(ctx);
  const valid = (t: BStr): boolean => KNOWN.has(t) || config.get(`browser.${t}.cmd`) !== null;
  if (tool !== null && !valid(tool)) {
    ctx.err(`Unknown browser '${tool}'.\n`);
    return 1;
  }
  for (const key of [setting, "web.browser"]) {
    if (key === null || tool !== null) continue;
    tool = config.get(key);
    if (tool === null || valid(tool)) continue;
    ctx.err(`git config option ${key} set to unknown browser: ${tool}\nResetting to default...\n`);
    tool = null;
    break;
  }
  tool ??= defaultTool(ctx, config);
  if (tool === null) {
    ctx.err("No known browser available.\n");
    return 1;
  }
  const run = (argv: BStr[]): number => ctx.run(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).status;
  if (!KNOWN.has(tool)) return run(["/bin/sh", "-c", `${config.get(`browser.${tool}.cmd`)} "$@"`, tool, ...args]);
  let program = programFor(ctx, config, tool);
  if (!onPath(ctx, program)) {
    ctx.err(`The browser ${tool} is not available as '${program}'.\n`);
    return 1;
  }
  const first: BStr[] = [];
  if (tool === "konqueror" && program.endsWith("konqueror")) {
    program = program.includes("/") ? `${dirname(program)}/kfmclient` : "kfmclient";
    first.push("newTab");
  } else if (TABS.has(tool)) first.push("-new-tab");
  if (tool === "start") return run(["cmd", "/c", "start", '""', ...args]);
  // Nobody wants to wait for a window to be closed.
  if (ON_A_DESKTOP.includes(tool)) return run(["/bin/sh", "-c", '"$0" "$@" &', program, ...first, ...args]);
  return run([program, ...args]);
}
