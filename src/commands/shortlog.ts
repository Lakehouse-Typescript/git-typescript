import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { DiffOptions } from "../diff/options.js";
import { diffOutput } from "../diff/run.js";
import { Mailmap, mailmap } from "../mailmap.js";
import { SHA1 } from "../objects/hash.js";
import { Repository } from "../repository.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { collectLog, CommitCollector, Shortlog, type ShortlogGroup } from "../revision/shortlog.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

const USAGE = ["git shortlog [<options>] [<revision-range>] [[--] <path>...]", "git log --pretty=short | git shortlog [<options>]"];

/** Lets options be read where there is no repository. */
const nowhere = (c: Invocation): Repository => {
  const gitDir = c.ctx.cwd + "/.git";
  return new Repository(c.ctx, {
    gitDir, commonDir: gitDir, workTree: c.ctx.cwd, shownGitDir: ".git", prefix: "", algo: SHA1, refFormat: "files",
    refPayload: null, objectPayload: null, bare: false, version: 0, extensions: new Map(), explicit: false,
  });
};

/** `<width>,<first>,<rest>`; parts that are missing keep their default. */
function parseWrap(v: BStr | null): { width: number; first: number; rest: number } | null {
  const [width = 76, first = 6, rest = 9, ...more] = (v ?? "").split(",").map((p) => (p === "" ? undefined : /^\d+$/.test(p) ? Number(p) : NaN));
  if (more.length || Number.isNaN(width + first + rest)) return null;
  return width && (first >= width || rest >= width) ? null : { width, first, rest };
}

export function shortlog(c: Invocation): number {
  const { ctx } = c;
  const repo = c.maybeRepo ?? nowhere(c);
  const o = { groups: [] as ShortlogGroup[], email: false, summary: false, numbered: false, wrap: null as ReturnType<typeof parseWrap> };
  const by = (g: ShortlogGroup | null): void => {
    if (!g) o.groups.length = 0;
    else if (g.by === "trailer" || g.by === "format" || !o.groups.some((x) => x.by === g.by)) o.groups.push(g);
  };
  const p = new Options(ctx, USAGE)
    .bool("c,committer", "group by committer rather than author", (v) => by(v ? { by: "committer" } : null))
    .bool("n,numbered", "sort output according to the number of commits per author", (v) => (o.numbered = v))
    .bool("s,summary", "suppress commit descriptions, only provides commit count", (v) => (o.summary = v))
    .bool("e,email", "show the email address of each author", (v) => (o.email = v))
    .opt("w", "w", "linewrap output", (v) => {
      o.wrap = parseWrap(v);
      if (!o.wrap) refuse("-w[<width>[,<indent1>[,<indent2>]]]");
    }, { noNeg: true, hint: "<w>[,<i1>[,<i2>]]" })
    .call("group", "field", "group by field", (v, off) => {
      if (off) by(null);
      else if (v === "author" || v === "committer") by({ by: v });
      else if (v.startsWith("trailer:")) by({ by: "trailer", key: v.slice(8) });
      else if (v.startsWith("format:") || v.includes("%")) by({ by: "format", format: v });
      else refuse(`unknown group type: ${v}`);
    });
  const refuse = (message: string): never => {
    ctx.error(message);
    throw new ExitError(129);
  };
  const rest = p.parse(c.args, { keepDashDash: true, keepUnknown: true, noHelp: false });
  c.page();
  if (!c.maybeRepo && rest.some((a) => !a.startsWith("-") || a === "--")) throw p.usageError("too many arguments given outside repository");

  const diff = new DiffOptions(repo);
  const query = new RevisionQuery(repo, {
    diff,
    unknown: (args, i) => {
      throw p.usageError(`unknown option \`${args[i]}'`);
    },
  });
  if (c.maybeRepo && ctx.stdin.isTTY && !rest.length) rest.push("HEAD");
  query.parse(rest);
  const out = diffOutput(ctx, diff);
  if (!o.groups.length) o.groups.push({ by: "author" });

  const log = new Shortlog(o, c.maybeRepo ? mailmap(repo) : Mailmap.load(repo, true));
  if (query.given && !query.walkReflogs) {
    const { log: l } = query;
    const collector = new CommitCollector(repo, log, l.format, {
      ...(l.date ? { date: l.date } : {}), ...(l.abbrev !== undefined ? { abbrev: l.abbrev } : {}), ...(l.encoding !== undefined ? { encoding: l.encoding } : {}),
    });
    for (const w of query.walk()) collector.add(w.oid);
  } else {
    const [group, ...more] = o.groups;
    if (more.length) throw fatal("using multiple --group options with stdin is not supported", "UNSUPPORTED");
    if (group!.by === "trailer" || group!.by === "format") throw fatal(`using --group=${group!.by} with stdin is not supported`, "UNSUPPORTED");
    if (ctx.stdin.isTTY) ctx.err("(reading log message from standard input)\n");
    collectLog(ctx, log, group!.by);
  }
  for (const line of log.lines()) out.write(line);
  return 0;
}
