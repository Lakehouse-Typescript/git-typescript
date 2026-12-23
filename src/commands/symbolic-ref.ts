import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isValidRefName } from "../refs/names.js";
import { RefShortener } from "../refs/shorten.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

export function symbolicRef(c: Invocation): number {
  const { ctx } = c;
  let quiet = false;
  let remove = false;
  let short = false;
  let recurse = true;
  let message: BStr | null = null;
  const p = new Options(ctx, [
    "git symbolic-ref [-m <reason>] <name> <ref>",
    "git symbolic-ref [-q] [--short] [--no-recurse] <name>",
    "git symbolic-ref --delete [-q] <name>",
  ]);
  p.bool("q,quiet", "suppress error message for non-symbolic (detached) refs", (v) => (quiet = v));
  p.bool("d,delete", "delete symbolic ref", (v) => (remove = v));
  p.bool("short", "shorten ref output", (v) => (short = v));
  p.bool("recurse", "recursively dereference (default)", (v) => (recurse = v));
  p.str("m", "reason", "reason of the update", (v) => (message = v));
  const args = p.parse(c.args);
  if (message === "") throw fatal("Refusing to perform update with empty message");
  const { refs } = c.repo;
  const [name, target] = args as [BStr, BStr | undefined];

  /** Target of the ref, or a status when it has none. */
  const look = (deep: boolean, silent: boolean): BStr | number => {
    let to: BStr | null = null;
    try {
      const raw = refs.readRaw(name);
      const bad = !isValidRefName(raw === null ? name : (raw.symref ?? "HEAD"), { onelevel: true });
      if (bad) throw fatal(`No such ref: ${name}`, "REF_NOT_FOUND");
      to = raw?.symref ?? null;
      if (to !== null && deep) to = refs.resolve(name)!.name;
    } catch (e) {
      if (e instanceof GitError) throw fatal(`No such ref: ${name}`, "REF_NOT_FOUND");
      throw e;
    }
    if (to !== null) return to;
    if (!silent) throw fatal(`ref ${name} is not a symbolic ref`, "REF_INVALID");
    return 1;
  };

  if (remove) {
    if (args.length !== 1) throw p.usageError();
    if (typeof look(false, true) === "number") throw fatal(`Cannot delete ${name}, not a symbolic ref`, "REF_INVALID");
    if (name === "HEAD") throw fatal(`deleting '${name}' is not allowed`, "INVALID_ARGUMENT");
    return attempt(c, () => refs.transaction().symrefDelete(name).commit());
  }
  if (args.length === 1) {
    const to = look(recurse, quiet);
    if (typeof to === "number") return to;
    ctx.out((short ? new RefShortener(refs, false).shorten(to) : to) + "\n");
    return 0;
  }
  if (args.length !== 2 || target === undefined) throw p.usageError();
  if (name === "HEAD" && !target.startsWith("refs/")) throw fatal("Refusing to point HEAD outside of refs/", "INVALID_ARGUMENT");
  if (!isValidRefName(target, { onelevel: true })) throw fatal(`Refusing to set '${name}' to invalid ref '${target}'`, "REF_INVALID");
  return attempt(c, () => refs.setSymref(name, target, message === null ? {} : { message }));
}

function attempt(c: Invocation, f: () => void): number {
  try {
    f();
    return 0;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    c.ctx.error(e.message);
    return 1;
  }
}
