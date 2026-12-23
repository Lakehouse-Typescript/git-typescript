import type { Config } from "./config/config.js";
import type { Context } from "./context.js";
import { fromText, trimBytes, trimEndBytes, type BStr } from "./util/bytes.js";
import { approxidate, formatTz, parseDate, parseTz, type GitDate } from "./util/date.js";
import { fatal } from "./util/errors.js";

export interface Ident {
  name: BStr;
  email: BStr;
  date: GitDate;
}

/** "Name <email> time zone" as stored in commits, tags and reflogs. */
export function formatIdent(i: Ident): BStr {
  return `${i.name} <${i.email}> ${i.date.time} ${formatTz(i.date.tz)}`;
}

export interface SplitIdent {
  name: BStr;
  email: BStr;
  /** Missing when the line has no usable date. */
  date: GitDate | null;
  rawDate: BStr;
}

/** Split an ident line. Null when there is no "<...>" part. */
export function splitIdent(line: BStr): SplitIdent | null {
  const lt = line.indexOf("<");
  if (lt < 0) return null;
  const gt = line.indexOf(">", lt + 1);
  if (gt < 0) return null;
  const name = trimEndBytes(line.slice(0, lt));
  const email = line.slice(lt + 1, gt);
  // Garbage after the address is skipped by looking from the last ">".
  const tail = line.slice(line.lastIndexOf(">") + 1);
  const m = /^\s*(\d+)\s+([+-]\d+)/.exec(tail);
  if (!m) return { name, email, date: null, rawDate: "" };
  return { name, email, date: { time: Number(m[1]), tz: parseTz(m[2]!) }, rawDate: `${m[1]} ${m[2]}` };
}

/** Characters that cannot stand in a name or address, and trimming git applies at both ends. */
export function cleanIdentPart(s: BStr): BStr {
  const crud = /^[\x00-\x20,:;<>"\\']+|[\x00-\x20,:;<>"\\']+$/g;
  return s.replace(crud, "").replace(/[\n<>]/g, "");
}

export type IdentRole = "author" | "committer";

export interface IdentOptions {
  /** Fail instead of inventing an address from the user and host name. */
  strict?: boolean;
  name?: BStr;
  email?: BStr;
  date?: BStr;
}

const HELP = ` identity unknown

*** Please tell me who you are.

Run

  git config --global user.email "you@example.com"
  git config --global user.name "Your Name"

to set your account's default identity.
Omit --global to set the identity only in this repository.

`;

/** The address was not given by anyone, so the user should look at it. */
export function committerIsGuess(ctx: Context, config: Config): boolean {
  return ctx.env["GIT_COMMITTER_EMAIL"] === undefined && config.get("committer.email") === null && config.get("user.email") === null && ctx.env["EMAIL"] === undefined;
}

/** The person behind a commit, tag or reflog entry, from the environment and configuration. */
export function identFor(ctx: Context, config: Config, role: IdentRole, opts: IdentOptions = {}): Ident {
  const strict = opts.strict ?? true;
  const R = role.toUpperCase();
  const onlyConfig = config.bool("user.useconfigonly", false);
  const unknown = (why: string): Error => {
    ctx.err((role === "author" ? "Author" : "Committer") + HELP);
    return fatal(why);
  };
  let email = opts.email ?? ctx.env[`GIT_${R}_EMAIL`];
  let name: BStr | undefined = opts.name ?? ctx.env[`GIT_${R}_NAME`];
  if (email === undefined) {
    let known = config.get(`${role}.email`) ?? config.get("user.email");
    if (!(strict && onlyConfig)) known ??= ctx.env["EMAIL"] ?? null;
    if (known === null && (config.get("author.email") ?? config.get("committer.email")) !== null) known = "";
    if (known !== null) email = known;
    else {
      if (strict && onlyConfig) throw unknown("no email was given and auto-detection is disabled");
      const u = ctx.platform.user();
      const host = fromText(ctx.platform.hostname());
      const usable = host.includes(".");
      email = `${u?.name ?? "unknown"}@${usable ? host : host + ".(none)"}`;
      if (strict && (!usable || !u)) throw unknown(`unable to auto-detect email address (got '${email}')`);
    }
  }
  const chosen = name !== undefined;
  if (name === undefined) {
    name = config.get(`${role}.name`) ?? config.get("user.name") ?? undefined;
    if (name === undefined) {
      if (strict && onlyConfig) throw unknown("no name was given and auto-detection is disabled");
      const u = ctx.platform.user();
      name = u ? (u.gecos !== "" ? u.gecos : u.name) : "";
      if (strict && u === null) throw unknown("unable to auto-detect name (got '')");
    }
  }
  const cleanName = cleanIdentPart(name);
  if (strict && cleanName === "") {
    if (name === "") {
      const why = `empty ident name (for <${email}>) not allowed`;
      throw chosen ? fatal(why) : unknown(why);
    }
    throw fatal(`name consists only of disallowed characters: ${name}`);
  }
  return { name: cleanName, email: cleanIdentPart(email), date: dateFor(ctx, opts.date ?? ctx.env[`GIT_${R}_DATE`]) };
}

function dateFor(ctx: Context, text: BStr | undefined): GitDate {
  if (text !== undefined && text !== "") {
    const d = parseDate(text.trim(), ctx.clock);
    if (d) return d;
    const a = approxidate(text, ctx.clock);
    if (!a.ok) throw fatal(`invalid date format: ${text}`);
    return { time: a.time, tz: ctx.clock.offset(a.time) };
  }
  const now = Math.floor(ctx.platform.now() / 1000);
  return { time: now, tz: ctx.clock.offset(now) };
}
