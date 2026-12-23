import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { branchName } from "../refs/branch.js";
import { isValidRefName } from "../refs/names.js";
import { Repository } from "../repository.js";
import { ExitError, fatal } from "../util/errors.js";

const USAGE = `usage: git check-ref-format [--normalize] [<options>] <refname>
   or: git check-ref-format --branch <branchname-shorthand>
`;

export function checkRefFormat(c: Invocation): number {
  const { ctx, args } = c;
  const usage = (): ExitError => {
    ctx.err(USAGE);
    return new ExitError(129);
  };
  if (isUsageRequest(args)) {
    ctx.out(USAGE);
    return 0;
  }
  if (args.length === 2 && args[0] === "--branch") {
    const name = branchName(Repository.discover(ctx, { gently: true }), args[1]!);
    if (name === null) throw fatal(`'${args[1]!}' is not a valid branch name`, "REF_INVALID");
    ctx.out(name + "\n");
    return 0;
  }
  let normalize = false;
  let onelevel = false;
  let pattern = false;
  let i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const a = args[i]!;
    if (a === "--normalize" || a === "--print") normalize = true;
    else if (a === "--allow-onelevel") onelevel = true;
    else if (a === "--no-allow-onelevel") onelevel = false;
    else if (a === "--refspec-pattern") pattern = true;
    else throw usage();
  }
  if (i !== args.length - 1) throw usage();
  let name = args[i]!;
  if (normalize) name = name.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  if (!isValidRefName(name, { onelevel, pattern })) return 1;
  if (normalize) ctx.out(name + "\n");
  return 0;
}
