import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isNullOid, isOid, type Oid } from "../objects/hash.js";
import { migrateRefs, type MigrateOptions } from "../refs/migrate.js";
import { isValidRefName } from "../refs/names.js";
import type { UpdateOptions } from "../refs/transaction.js";
import { verifyRefs, type VerifyOptions } from "../refs/verify.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { list, LIST_SYNOPSIS } from "./for-each-ref.js";
import { optimize, PACK_SYNOPSIS } from "./pack-refs.js";
import { refExists } from "./show-ref.js";

const MIGRATE = "git refs migrate --ref-storage-format=<format> [--no-reflog] [--dry-run]";
const VERIFY = "git refs verify [--strict] [--verbose]";
const EXISTS = "git refs exists <ref>";
const CREATE = "git refs create [--message=<reason>] [--no-deref] [--create-reflog] <ref> <new-value>";
const DELETE = "git refs delete [--message=<reason>] [--no-deref] <ref> [<old-value>]";
const UPDATE = "git refs update [--message=<reason>] [--no-deref] [--create-reflog] <ref> <new-value> [<old-value>]";
const RENAME = "git refs rename [--message=<reason>] <old-ref> <new-ref>";

export function refs(c: Invocation): number {
  let run: ((args: BStr[]) => number | void) | null = null;
  const p = new Options(c.ctx, [MIGRATE, VERIFY, `git refs optimize ${PACK_SYNOPSIS}`, `git refs list ${LIST_SYNOPSIS}`, EXISTS, CREATE, DELETE, UPDATE, RENAME]);
  p.group("Reference database");
  p.sub("migrate", () => (run = (a) => migrate(c, a)), "migrate the reference database to a different format");
  p.sub("verify", () => (run = (a) => verify(c, a)), "verify the consistency of the reference database");
  p.sub("optimize", () => (run = (a) => optimize(c, "git refs optimize", a)), "optimize the reference database");
  p.group("Reading references");
  p.sub("list", () => (run = (a) => list(c, "git refs list", a)), "list references");
  p.sub("exists", () => (run = (a) => exists(c, a)), "check whether a reference exists");
  p.group("Writing references");
  p.sub("create", () => (run = (a) => create(c, a)), "create a new reference");
  p.sub("delete", () => (run = (a) => remove(c, a)), "delete a reference");
  p.sub("update", () => (run = (a) => update(c, a)), "update an existing reference");
  p.sub("rename", () => (run = (a) => rename(c, a)), "rename a reference");
  const rest = p.parse(c.args);
  return run!(rest) ?? 0;
}

function misuse(c: Invocation, text: string): ExitError {
  c.ctx.err(`usage: ${text}\n`);
  return new ExitError(129);
}

function migrate(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  const o: MigrateOptions = {};
  let format: BStr | null = null;
  const p = new Options(ctx, [MIGRATE]);
  p.str("ref-storage-format", "format", "specify the reference storage format to convert to", (v) => (format = v), { noNeg: true });
  p.str("ref-format", "format", "deprecated name of --ref-storage-format", (v) => (format = v), { noNeg: true, hidden: true });
  p.bool("dry-run", "perform a non-destructive dry-run", (v) => (o.dryRun = v));
  p.bool("no-reflog", "drop reflogs entirely during the migration", (v) => (o.noReflog = v));
  if (p.parse(args).length) throw misuse(c, "too many arguments");
  if (format === null) throw misuse(c, "missing --ref-storage-format=<format>");
  if (format !== "files" && format !== "reftable") {
    ctx.error(`unknown ref storage format '${format as BStr}'`);
    return 255;
  }
  try {
    const place = migrateRefs(c.repo, format, o);
    if (place !== null) ctx.out(`Finished dry-run migration of refs, the result can be found at '${c.repo.show(place)}'\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.error(e.message);
    return 255;
  }
}

function verify(c: Invocation, args: BStr[]): number {
  const o: VerifyOptions = {};
  const p = new Options(c.ctx, [VERIFY]);
  p.bool("verbose", "be verbose", (v) => (o.verbose = v));
  p.bool("strict", "enable strict checking", (v) => (o.strict = v));
  if (p.parse(args).length) throw misuse(c, "'git refs verify' takes no arguments");
  return verifyRefs(c.repo, o) ? 0 : 255;
}

function exists(c: Invocation, args: BStr[]): number {
  const rest = new Options(c.ctx, [EXISTS]).parse(args);
  if (rest.length !== 1) throw fatal("'git refs exists' requires a reference");
  return refExists(c, rest[0]!);
}

// ---- writing

/** The options shared by the commands that change a ref. */
class Change {
  readonly o: UpdateOptions = {};
  readonly p: Options;
  constructor(
    private readonly c: Invocation,
    usage: string,
    which: { deref?: boolean; log?: boolean },
  ) {
    this.p = new Options(c.ctx, [usage]);
    this.p.str("message", "reason", "reason of the update", (v) => {
      if (v === null) delete this.o.message;
      else this.o.message = v;
    });
    if (which.deref) this.p.bool("no-deref", "update <refname> not the one it points to", (v) => (this.o.noDeref = v));
    if (which.log) this.p.bool("create-reflog", "create a reflog", (v) => (this.o.createReflog = v));
  }

  parse(args: BStr[], min: number, max: number, needs: string): BStr[] {
    const rest = this.p.parse(args);
    if (rest.length < min || rest.length > max) throw misuse(this.c, needs);
    if (this.o.message === "") throw fatal("refusing to perform update with empty message");
    return rest;
  }

  object(spec: BStr, what: string): Oid {
    const { repo } = this.c;
    const oid = isOid(spec, repo.algo) ? spec : revisions(repo).find(spec)?.oid;
    if (oid === undefined) throw fatal(`invalid ${what}object ID: '${spec}'`);
    return oid;
  }

  /** Report failures as errors, with or without naming the ref. */
  attempt(name: BStr | null, run: () => void): number {
    try {
      run();
      return 0;
    } catch (e) {
      if (!(e instanceof GitError) || e.code === "HOOK_REJECTED") throw e;
      this.c.ctx.error((name === null ? "" : `update_ref failed for ref '${name}': `) + e.message);
      return 1;
    }
  }
}

function create(c: Invocation, args: BStr[]): number {
  const w = new Change(c, CREATE, { deref: true, log: true });
  const [name, value] = w.parse(args, 2, 2, "create requires reference name and an object ID") as [BStr, BStr];
  const to = w.object(value, "");
  if (isNullOid(to)) throw fatal("cannot create reference with null new object ID");
  return w.attempt(name, () => c.repo.refs.update(name, to, null, w.o));
}

function update(c: Invocation, args: BStr[]): number {
  const w = new Change(c, UPDATE, { deref: true, log: true });
  const [name, value, old] = w.parse(args, 2, 3, "update requires reference name, new value and an optional old value") as [BStr, BStr, BStr?];
  const to = w.object(value, "new ");
  const from = old === undefined ? undefined : w.object(old, "old ");
  return w.attempt(name, () => c.repo.refs.update(name, to, from, w.o));
}

function remove(c: Invocation, args: BStr[]): number {
  const w = new Change(c, DELETE, { deref: true });
  const [name, old] = w.parse(args, 1, 2, "delete requires reference name and an optional old object ID") as [BStr, BStr?];
  const from = old === undefined ? undefined : w.object(old, "old ");
  if (from !== undefined && isNullOid(from)) throw fatal("cannot delete reference with null old object ID");
  return w.attempt(null, () => c.repo.refs.delete(name, from, w.o));
}

function rename(c: Invocation, args: BStr[]): number {
  const w = new Change(c, RENAME, {});
  const [from, to] = w.parse(args, 2, 2, "rename requires old and new reference name") as [BStr, BStr];
  for (const n of [from, to]) if (!isValidRefName(n)) throw fatal(`invalid ref format: '${n}'`);
  const store = c.repo.refs;
  if (!store.exists(from)) throw fatal(`reference does not exist: '${from}'`);
  if (store.exists(to)) throw fatal(`reference already exists: '${to}'`);
  return w.attempt(null, () => store.move(from, to, w.o));
}
