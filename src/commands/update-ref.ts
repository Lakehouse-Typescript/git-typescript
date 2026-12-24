import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isNullOid } from "../objects/hash.js";
import type { UpdateOptions } from "../refs/transaction.js";
import { UpdateStream } from "../refs/update-commands.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isStepError } from "../util/errors.js";

const USAGE = [
  "git update-ref [<options>] -d <refname> [<old-oid>]",
  "git update-ref [<options>]    <refname> <new-oid> [<old-oid>]",
  "git update-ref [<options>] --stdin [-z] [--batch-updates]",
];

export function updateRef(c: Invocation): number {
  const { ctx } = c;
  let message: BStr | null = null;
  let remove = false;
  let noDeref = false;
  let nul = false;
  let stdin = false;
  let createReflog = false;
  let batch = false;
  const p = new Options(ctx, USAGE);
  p.str("m", "reason", "reason of the update", (v) => (message = v));
  p.flag("d", "delete the reference", () => (remove = true));
  p.bool("no-deref", "update <refname> not the one it points to", (v) => (noDeref = v));
  p.flag("z", "stdin has NUL-terminated arguments", () => (nul = true));
  p.bool("stdin", "read updates from stdin", (v) => (stdin = v));
  p.bool("create-reflog", "create a reflog", (v) => (createReflog = v));
  p.bool("0,batch-updates", "batch reference updates", (v) => (batch = v));
  const args = p.parse(c.args);
  if (message === "") throw fatal("Refusing to perform update with empty message.");

  const { repo } = c;
  const base: UpdateOptions = { noDeref, createReflog };
  if (message !== null) base.message = message;
  if (stdin) {
    if (remove || args.length) throw p.usageError();
    new UpdateStream(ctx, repo, { nul, batch, base }).run();
    return 0;
  }
  if (batch) throw fatal("--batch-updates can only be used with --stdin");
  if (nul) throw p.usageError();
  const zero = repo.algo.nullOid;
  let [name, value, old] = args as [BStr, BStr | undefined, BStr | undefined];
  if (remove) {
    if (args.length < 1 || args.length > 2) throw p.usageError();
    old = value;
    value = undefined;
  } else if (args.length < 2 || args.length > 3) throw p.usageError();
  const lookup = (text: BStr, what: string): BStr => {
    if (text.length === zero.length && isNullOid(text)) return zero;
    const oid = revisions(repo).find(text, { idsOnly: true })?.oid;
    if (oid === undefined) throw fatal(`${text}: not a valid ${what}`, "REVISION_NOT_FOUND");
    return oid;
  };
  const to = value === undefined ? zero : lookup(value, "SHA1");
  // An empty old value asks for a ref that is not there yet.
  const from = old === undefined ? undefined : old === "" ? (remove ? undefined : zero) : lookup(old, "old SHA1");
  const failed = (e: unknown): number => {
    if (!isStepError(e, "HOOK_REJECTED")) throw e;
    if (!remove && value !== undefined && !isNullOid(to)) throw fatal(`update_ref failed for ref '${name}': ${e.message}`, e.code);
    ctx.error(e.message, e.code);
    return 1;
  };
  try {
    if (remove || isNullOid(to)) repo.refs.delete(name, from !== undefined && isNullOid(from) ? undefined : from, base);
    else repo.refs.update(name, to, from, base);
  } catch (e) {
    return failed(e);
  }
  return 0;
}
