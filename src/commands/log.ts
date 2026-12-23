import type { Invocation } from "../cli/command.js";
import { stub } from "../cli/stub.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { LogCommand } from "../revision/log-command.js";

export const formatPatch = stub("formatPatch");

export function log(c: Invocation): number {
  const l = new LogCommand(c, { merges: "off", always: true, follow: true });
  l.run();
  return l.status();
}

export function show(c: Invocation): number {
  const l = new LogCommand(c, { merges: "dense", always: true, format: "patch", noWalk: true, objects: true });
  l.runObjects();
  return l.status();
}

const FAREWELL = `'git whatchanged' will be removed soon.

hint: You can replace 'git whatchanged <opts>' with:
hint:	git log <opts> --raw --no-merges
hint: Or make an alias:
hint:	git config set --global alias.whatchanged 'log --raw --no-merges'

If you need a replacement:

- Read https://git-scm.com/docs/BreakingChanges.html.

- Check what others on the mailing list suggest as a replacement:
  https://lore.kernel.org/git/?q=git%20whatchanged

- Send an email to <git@vger.kernel.org> asking for help, only if
  suggestions by others do not work for you.

`;

export function whatchanged(c: Invocation): number {
  let kept = false;
  const own = (o: BStr): boolean => {
    const known = o === "--i-still-use-this" || o === "--no-i-still-use-this";
    if (known) kept = !o.startsWith("--no-");
    return known;
  };
  const l = new LogCommand(c, { merges: "off", always: false, format: "raw", own });
  if (!kept) {
    c.ctx.err(FAREWELL);
    throw fatal("refusing to run without --i-still-use-this", "INVALID_ARGUMENT");
  }
  l.run();
  return l.status();
}
