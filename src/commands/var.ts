import { pagerCommand } from "../cli/pager.js";
import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { editorCommand } from "../commit/editor.js";
import { commentPrefix } from "../commit/message.js";
import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { formatIdent, identFor, type Ident, type IdentRole } from "../ident.js";
import { defaultBranch } from "../init.js";
import { globalSources, protectedConfig } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { formatTz } from "../util/date.js";
import { attributeFiles } from "../worktree/attributes.js";

interface Place {
  ctx: Context;
  config: Config;
  workTree: BStr | null;
}

/** A value, several of them, or null when there is none. `strict` refuses made-up identities. */
type Variable = (p: Place, strict: boolean) => BStr | BStr[] | null;

const person = (role: IdentRole, show: (i: Ident) => BStr): Variable => ({ ctx, config }, strict) => show(identFor(ctx, config, role, { strict }));
const configFiles = (scope: "system" | "global"): Variable => ({ ctx }) => globalSources(ctx).filter((s) => s.scope === scope).map((s) => s.shown);

function people(role: IdentRole): [string, Variable][] {
  const name = `GIT_${role.toUpperCase()}_`;
  return [
    [`${name}IDENT`, person(role, formatIdent)],
    [`${name}NAME`, person(role, (i) => i.name)],
    [`${name}EMAIL`, person(role, (i) => i.email)],
    [`${name}DATE`, person(role, (i) => `${i.date.time} ${formatTz(i.date.tz)}`)],
  ];
}

const VARIABLES = new Map<BStr, Variable>([
  ...people("committer"),
  ...people("author"),
  ["GIT_EDITOR", (p) => editorCommand(p)],
  ["GIT_SEQUENCE_EDITOR", (p) => editorCommand(p, "sequence")],
  ["GIT_PAGER", ({ ctx, config }) => pagerCommand(ctx, config)],
  ["GIT_DEFAULT_BRANCH", ({ ctx, config }) => defaultBranch(ctx, config, true)],
  ["GIT_SHELL_PATH", ({ ctx }) => (ctx.canSpawn ? "/bin/sh" : null)],
  ["GIT_ATTR_SYSTEM", ({ ctx, config }) => attributeFiles(ctx, config).system],
  ["GIT_ATTR_GLOBAL", ({ ctx, config }) => attributeFiles(ctx, config).user],
  ["GIT_CONFIG_SYSTEM", configFiles("system")],
  ["GIT_CONFIG_GLOBAL", configFiles("global")],
  ["GIT_COMMENT_STRING", (p) => commentPrefix(p)],
  ["GIT_HOSTNAME", ({ ctx }) => ctx.hostname()],
]);

export function gitVar(c: Invocation): number {
  const { ctx } = c;
  let nul = false;
  let list = false;
  const p = new Options(ctx, ["git var [-z] -l", "git var [-z] <variable>..."]);
  p.flag("l", "list all variables", () => (list = true));
  p.flag("z", "terminate entries with NUL", () => (nul = true));
  const names = p.parse(c.args, { stopAtNonOption: true });
  if (list ? names.length > 0 : names.length === 0) throw p.usageError();

  const place: Place = c.maybeRepo ?? { ctx, config: protectedConfig(ctx), workTree: null };
  const end = nul ? "\0" : "\n";
  const valuesOf = (name: BStr): BStr[] => {
    const find = VARIABLES.get(name);
    if (!find) throw p.usageError();
    const v = find(place, !list);
    return v === null ? [] : typeof v === "string" ? [v] : v;
  };
  if (names.length === 1) {
    const values = valuesOf(names[0]!);
    for (const v of values) ctx.out(v + end);
    return values.length ? 0 : 1;
  }
  const show = (name: BStr, value: BStr | null): void => ctx.out(name + (value === null ? "" : (nul ? "\n" : "=") + value) + end);
  if (list) for (const e of place.config.entries) show(e.key, e.value);
  for (const name of list ? VARIABLES.keys() : names) for (const v of valuesOf(name)) show(name, v);
  return 0;
}
