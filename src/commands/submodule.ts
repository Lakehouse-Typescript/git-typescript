import type { Invocation } from "../cli/command.js";
import { execPath } from "../cli/install.js";
import { runGit } from "../cli/nested.js";
import { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";

const USAGE = `usage: git submodule [--quiet] [--cached]
   or: git submodule [--quiet] add [-b <branch>] [-f|--force] [--name <name>] [--reference <repository>] [--] <repository> [<path>]
   or: git submodule [--quiet] status [--cached] [--recursive] [--] [<path>...]
   or: git submodule [--quiet] init [--] [<path>...]
   or: git submodule [--quiet] deinit [-f|--force] (--all| [--] <path>...)
   or: git submodule [--quiet] update [--init [--filter=<filter-spec>]] [--remote] [-N|--no-fetch] [-f|--force] [--checkout|--merge|--rebase] [--[no-]recommend-shallow] [--reference <repository>] [--recursive] [--[no-]single-branch] [--] [<path>...]
   or: git submodule [--quiet] set-branch (--default|--branch <branch>) [--] <path>
   or: git submodule [--quiet] set-url [--] <path> <newurl>
   or: git submodule [--quiet] summary [--cached|--files] [--summary-limit <n>] [commit] [--] [<path>...]
   or: git submodule [--quiet] foreach [--recursive] <command>
   or: git submodule [--quiet] sync [--recursive] [--] [<path>...]
   or: git submodule [--quiet] absorbgitdirs [--] [<path>...]
`;

interface Table {
  flags: string[];
  values: string[];
}
/**
 * Options per subcommand, as "s,long". Nothing else is accepted here, not even
 * abbreviations.
 */
const TABLES: Record<string, Table> = {
  add: {
    flags: ["f,force", "q,quiet", "progress", "dissociate"],
    values: ["b,branch", "reference", "name", "depth", "ref-format", "ref-storage-format", "object-storage-format"],
  },
  status: { flags: ["q,quiet", "cached", "recursive"], values: [] },
  init: { flags: ["q,quiet"], values: [] },
  deinit: { flags: ["f,force", "q,quiet", "all"], values: [] },
  update: {
    flags: [
      "q,quiet", "progress", "i,init", "remote", "N,no-fetch", "f,force", "recursive", "r,rebase", "m,merge", "checkout", "dissociate", "require-init",
      "single-branch", "no-single-branch", "recommend-shallow", "no-recommend-shallow",
    ],
    values: ["reference", "depth", "j,jobs", "filter", "ref-format", "ref-storage-format", "object-storage-format"],
  },
  "set-branch": { flags: ["q,quiet", "d,default"], values: ["b,branch"] },
  "set-url": { flags: ["q,quiet"], values: [] },
  summary: { flags: ["cached", "files", "for-status"], values: ["n,summary-limit"] },
  foreach: { flags: ["q,quiet", "recursive"], values: [] },
  sync: { flags: ["q,quiet", "recursive"], values: [] },
  absorbgitdirs: { flags: [], values: [] },
};

/** The part people use: a strict parser in front of `submodule--helper`. */
export async function submodule(c: Invocation): Promise<number> {
  const { ctx } = c;
  // Addresses come from .gitmodules, that is from somebody else.
  ctx.env["GIT_PROTOCOL_FROM_USER"] = "0";
  const usage = (): ExitError => {
    ctx.err(USAGE);
    return new ExitError(1);
  };
  let quiet = false;
  let cached = false;
  let i = 0;
  for (; i < c.args.length; i++) {
    const a = c.args[i]!;
    if (a === "-q" || a === "--quiet") quiet = true;
    else if (a === "--cached") cached = true;
    else break;
  }
  const sub = c.args[i++] ?? "status";
  if (c.args[0] === "-h") {
    ctx.out(USAGE);
    return 0;
  }
  const repo = Repository.discover(ctx, { enter: true });
  if (repo.workTree === null || repo.layout.prefix === null) {
    ctx.err(`fatal: ${execPath(ctx)}/git-submodule cannot be used without a working tree.\n`);
    return 1;
  }
  const table = Object.hasOwn(TABLES, sub) ? TABLES[sub]! : null;
  if (!table || (cached && sub !== "status" && sub !== "summary")) throw usage();

  const args = c.args.slice(i);
  const call: BStr[] = ["submodule--helper", sub];
  if (sub === "absorbgitdirs") call.push(...args);
  else {
    const p = parse(table, args, sub !== "foreach");
    if (!p || (sub === "add" && (p.rest[0] ?? "") === "")) throw usage();
    if (quiet && sub !== "summary") p.options.set("quiet", "--quiet");
    if (cached) p.options.set("cached", "--cached");
    call.push(...p.options.values(), "--", ...p.rest);
  }
  return (await runGit(ctx, call, { stdin: "inherit", stdout: "inherit" })).status;
}

const longName = (spec: string): string => spec.slice(spec.indexOf(",") + 1);

/** What to pass on, by long name: the last of each option. Null when something is not known or incomplete. */
function parse(table: Table, args: readonly BStr[], dashDash: boolean): { options: Map<string, BStr>; rest: readonly BStr[] } | null {
  const options = new Map<string, BStr>();
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a[0] !== "-") break;
    if (a === "--" && dashDash) return { options, rest: args.slice(i + 1) };
    const long = a.startsWith("--");
    const eq = a.indexOf("=");
    const name = !long ? a.slice(1, 2) : a.slice(2, eq < 0 ? undefined : eq);
    const whole = long ? eq < 0 : a.length === 2;
    const known = (spec: string): boolean => name !== "" && (long ? longName(spec) === name : spec.startsWith(`${name},`));
    const flag = whole ? table.flags.find(known) : undefined;
    if (flag !== undefined) {
      const n = longName(flag);
      options.delete(n.startsWith("no-") ? n.slice(3) : `no-${n}`);
      options.set(n, `--${n}`);
      continue;
    }
    const spec = table.values.find(known);
    if (spec === undefined) return null;
    const v = whole ? args[++i] : null;
    if (v === undefined || v === "") return null;
    options.set(longName(spec), v === null ? a : `--${longName(spec)}=${v}`);
  }
  return { options, rest: args.slice(i) };
}
