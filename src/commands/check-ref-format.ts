import type { Invocation } from "../cli/command.js";
import { isValidRefName } from "../refs/names.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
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
  if (args.length === 1 && args[0] === "-h") {
    ctx.out(USAGE);
    return 0;
  }
  if (args.length === 2 && args[0] === "--branch") {
    ctx.out(branchName(c, args[1]!) + "\n");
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

/** Expand @{-1} and the like and make sure that a branch may have the name. */
function branchName(c: Invocation, text: BStr): BStr {
  const name = c.maybeRepo ? (revisions(c.maybeRepo).expandBranch(text, { local: true }) ?? text) : text;
  if (name.startsWith("-") || name === "HEAD" || !isValidRefName(`refs/heads/${name}`)) throw fatal(`'${text}' is not a valid branch name`, "REF_INVALID");
  return name;
}
