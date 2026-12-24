import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { checkCommitSignature, checkSignature, reportSignature, splitTagSignature } from "../commit/signature.js";
import type { Oid } from "../objects/hash.js";
import { AtomScope } from "../refs/atoms.js";
import { RefFormat } from "../refs/format.js";
import { RefItem } from "../refs/item.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";

export interface VerifyFlags {
  verbose?: boolean;
  raw?: boolean;
  /** Say nothing, only return the verdict. */
  quiet?: boolean;
}

/** Check the signature of a tag object. Prints what went wrong, and by default what the program said. */
export function checkTag(repo: Repository, oid: Oid, name: BStr, o: VerifyFlags): boolean {
  const { ctx } = repo;
  const type = repo.odb.typeOf(oid);
  if (type !== "tag") {
    ctx.error(`${name}: cannot verify a non-tag object of type ${type}.`);
    return false;
  }
  const { payload, signature } = splitTagSignature(bin(repo.odb.read(oid, "tag").data));
  if (signature === "") {
    if (o.verbose) ctx.out(payload);
    ctx.stdout.flush();
    ctx.error("no signature found");
    return false;
  }
  const c = { ...checkSignature(repo, payload, signature), payload };
  if (!o.quiet) reportSignature(repo, c, o);
  return c.valid;
}

export function verifyTag(c: Invocation): number {
  const { ctx } = c;
  const o: VerifyFlags = {};
  let format: BStr | null = null;
  const p = new Options(ctx, ["git verify-tag [-v | --verbose] [--format=<format>] [--raw] <tag>..."]);
  p.bool("v,verbose", "print tag contents", (v) => (o.verbose = v));
  p.bool("raw", "print raw gpg status output", (v) => (o.raw = v));
  p.str("format", "format", "format to use for the output", (v) => (format = v));
  const names = p.parse(c.args);
  if (names.length === 0) throw p.usageError();
  const { repo } = c;
  const shape = format === null ? null : new RefFormat(format, new AtomScope(repo));
  if (shape) o.quiet = true;
  let failed = false;
  for (const name of names) {
    const oid = revisions(repo).find(name)?.oid ?? null;
    if (oid === null) {
      ctx.error(`tag '${name}' not found.`, "REF_NOT_FOUND");
      failed = true;
    } else if (!checkTag(repo, oid, name, o)) failed = true;
    else if (shape) ctx.out(shape.format(new RefItem(repo, name, oid)) + "\n");
  }
  return failed ? 1 : 0;
}

export function verifyCommit(c: Invocation): number {
  const { ctx } = c;
  const o: VerifyFlags = {};
  const p = new Options(ctx, ["git verify-commit [-v | --verbose] [--raw] <commit>..."]);
  p.bool("v,verbose", "print commit contents", (v) => (o.verbose = v));
  p.bool("raw", "print raw gpg status output", (v) => (o.raw = v));
  const names = p.parse(c.args);
  if (names.length === 0) throw p.usageError();
  const { repo } = c;
  let failed = false;
  for (const name of names) {
    const oid = revisions(repo).find(name)?.oid ?? null;
    if (oid === null) {
      ctx.error(`commit '${name}' not found.`, "REVISION_NOT_FOUND");
      failed = true;
      continue;
    }
    const obj = repo.odb.read(oid);
    if (obj.type !== "commit") {
      ctx.error(`${name}: cannot verify a non-commit object of type ${obj.type}.`);
      failed = true;
      continue;
    }
    const check = checkCommitSignature(repo, bin(obj.data));
    reportSignature(repo, check, o);
    if (!check.valid) failed = true;
  }
  return failed ? 1 : 0;
}
