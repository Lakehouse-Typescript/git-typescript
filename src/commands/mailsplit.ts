import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { MailSplitter } from "../mail/mailbox.js";
import { unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";

const USAGE = "usage: git mailsplit [-d<prec>] [-f<n>] [-b] [--keep-cr] -o<directory> [(<mbox>|<Maildir>)...]\n";

export function mailsplit(c: Invocation): number {
  const { ctx } = c;
  const usage = (): ExitError => {
    ctx.err(USAGE);
    return new ExitError(129);
  };
  if (isUsageRequest(c.args)) {
    ctx.out(USAGE);
    return 0;
  }
  const rules = { bare: false, keepCr: false, mboxrd: false };
  let nr = 0;
  let width = 4;
  let dir: BStr | null = null;
  const args = [...c.args];
  while (args.length && args[0]!.startsWith("-")) {
    const a = args.shift()!;
    if (a === "--") break;
    if (a.startsWith("-d")) {
      width = parseInt(a.slice(2), 10) || 0;
      if (width < 3 || width > 9) throw usage();
    } else if (a.startsWith("-f")) nr = parseInt(a.slice(2), 10) || 0;
    else if (a.startsWith("-b") && a.length === 2) rules.bare = true;
    else if (a === "--keep-cr") rules.keepCr = true;
    else if (a.startsWith("-o") && a.length > 2) dir = a.slice(2);
    else if (a === "--mboxrd") rules.mboxrd = true;
    else throw fatal(`unknown option: ${a}`);
  }
  if (dir === null) {
    // The directory used to come last.
    if (args.length === 1) {
      dir = args[0]!;
      args.pop();
    } else if (args.length === 2) dir = args.pop()!;
    else throw usage();
  }

  const to = dir;
  let total = 0;
  const splitter = new MailSplitter(ctx, rules, (message) => {
    const file = `${to}/${String(++nr).padStart(width, "0")}`;
    try {
      ctx.fs.writeFile(ctx.abs(file), unbin(message), { flag: "wx" });
    } catch (e) {
      throw fatal(`unable to create '${file}': ${strerror(e)}`);
    }
    total++;
  });
  for (const input of args.length ? args : ["-"]) if (!splitter.input(input)) return 1;
  ctx.out(`${total}\n`);
  return 0;
}
