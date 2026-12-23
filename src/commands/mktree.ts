import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isObjectType, isOid } from "../objects/hash.js";
import { compareTreeEntries, encodeTree, modeType, type TreeEntry } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { unquoteC } from "../util/quote.js";

export function mktree(c: Invocation): number {
  const { ctx } = c;
  let nul = false;
  let missing = false;
  let batch = false;
  const p = new Options(ctx, ["git mktree [-z] [--missing] [--batch]"]);
  p.flag("z", "input is NUL terminated", () => (nul = true));
  p.bool("missing", "allow missing objects", (v) => (missing = v));
  p.bool("batch", "allow creation of more than one tree", (v) => (batch = v));
  p.parse(c.args);
  const { repo } = c;

  let entries: TreeEntry[] = [];
  let open = !batch;
  const write = (): void => {
    ctx.out(repo.odb.write("tree", encodeTree(entries.sort(compareTreeEntries))) + "\n");
    ctx.stdout.flush();
    entries = [];
    open = false;
  };
  for (const line of ctx.stdin.records(nul)) {
    open = true;
    if (line !== "") entries.push(readEntry(repo, line, nul, missing));
    else if (batch) write();
    else throw fatal("input format error: (blank line only valid in batch mode)", "INVALID_ARGUMENT");
  }
  if (open) write();
  return 0;
}

/** A line as ls-tree prints it. */
function readEntry(repo: Repository, line: BStr, nul: boolean, missing: boolean): TreeEntry {
  const m = /^[ \t]*\+?([0-7]+) ([^ ]*) ([0-9a-fA-F]+)\t([^]*)$/.exec(line);
  const oid = m?.[3]!.toLowerCase() ?? "";
  if (!m || !isOid(oid, repo.algo)) throw fatal(`input format error: ${line}`, "INVALID_ARGUMENT");
  const mode = parseInt(m[1]!, 8) % 2 ** 32;
  const type = m[2]!;
  if (!isObjectType(type)) throw fatal(`invalid object type "${type}"`, "INVALID_ARGUMENT");
  let name = m[4]!;
  if (!nul && name.startsWith('"')) {
    const q = unquoteC(name, 0);
    if (!q) throw fatal("invalid quoting", "INVALID_ARGUMENT");
    name = q.value;
  }
  if (name.includes("/")) throw fatal(`path ${name} contains slash`, "INVALID_ARGUMENT");
  const wanted = modeType(mode);
  if (type !== wanted) throw fatal(`entry '${name}' object type (${type}) doesn't match mode type (${wanted})`, "OBJECT_TYPE_MISMATCH");
  // Only what is here counts; nothing is fetched for this.
  const found = repo.odb.has(oid) ? repo.odb.tryInfo(oid)?.type : undefined;
  if (found === undefined) {
    if (!missing && type !== "commit") throw fatal(`entry '${name}' object ${oid} is unavailable`, "OBJECT_NOT_FOUND");
  } else if (found !== type) {
    throw fatal(`entry '${name}' object ${oid} is a ${found} but specified type was (${type})`, "OBJECT_TYPE_MISMATCH");
  }
  return { mode, name, oid };
}
