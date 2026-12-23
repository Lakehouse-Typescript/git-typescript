import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { splitIdent } from "../ident.js";
import { Mailmap } from "../mailmap.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

export function checkMailmap(c: Invocation): number {
  const { ctx, repo } = c;
  let stdin = false;
  let file: BStr | null = null;
  let blob: BStr | null = null;
  const p = new Options(ctx, ["git check-mailmap [<options>] <contact>..."]);
  p.bool("stdin", "also read contacts from stdin", (v) => (stdin = v));
  p.str("mailmap-file", "file", "read additional mailmap entries from file", (v) => (file = v));
  p.str("mailmap-blob", "blob", "read additional mailmap entries from blob", (v) => (blob = v));
  const contacts = p.parse(c.args);
  if (!contacts.length && !stdin) throw fatal("no contacts specified");
  const map = Mailmap.load(repo);
  if (blob !== null) map.addBlob(repo, blob);
  if (file !== null) map.addFile(repo, ctx.abs(file), file, true);
  const show = (contact: BStr): void => {
    const id = splitIdent(contact);
    const m = map.map(id?.name ?? "", id?.email ?? contact);
    ctx.out(`${m.name === "" ? "" : m.name + " "}<${m.email}>\n`);
  };
  contacts.forEach(show);
  if (stdin) {
    for (const l of ctx.stdin.records()) {
      show(l);
      ctx.stdout.flush();
    }
  }
  return 0;
}
