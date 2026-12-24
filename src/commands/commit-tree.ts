import { fileFromTop } from "../cli/filename.js";
import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { createCommit } from "../commit/create.js";
import { SigningError } from "../commit/signature.js";
import type { Oid } from "../objects/hash.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";

export function commitTree(c: Invocation): number {
  const { ctx } = c;
  const parents: Oid[] = [];
  let message: BStr | null = null;
  let sign: BStr | false = false;

  const lookUp = (name: BStr, type: "commit" | "tree"): Oid => {
    const oid = revisions(c.repo).find(name, { want: type })?.oid;
    if (oid === undefined) throw fatal(`not a valid object name ${name}`, "REVISION_NOT_FOUND");
    if (c.repo.odb.typeOf(oid) !== type) throw fatal(`${oid} is not a valid '${type}' object`, "OBJECT_TYPE_MISMATCH");
    return oid;
  };
  const addText = (t: BStr): void => {
    message = (message ? message + "\n" : "") + t;
  };

  const p = new Options(ctx, ["git commit-tree <tree> [(-p <parent>)...]", "git commit-tree [(-p <parent>)...] [-S[<keyid>]] [(-m <message>)...]\n                [(-F <file>)...] <tree>"]);
  p.str("p", "parent", "id of a parent commit object", (v) => {
    const oid = lookUp(v!, "commit");
    if (parents.includes(oid)) ctx.error(`duplicate parent ${oid} ignored`);
    else parents.push(oid);
  }, { noNeg: true });
  p.str("m", "message", "commit message", (v) => addText(v!.endsWith("\n") || v === "" ? v! : v + "\n"), { noNeg: true });
  p.str("F", "file", "read commit log message from file", (v) => {
    let data: BStr;
    try {
      data = bin(v === "-" ? ctx.stdin.readAll() : ctx.fs.readFile(fileFromTop(c.repo, v!)));
    } catch (e) {
      throw fatal(`could not open '${v}' for reading: ${strerror(e)}`);
    }
    addText(data);
  }, { noNeg: true });
  p.opt("S,gpg-sign", "key-id", "GPG sign commit", (v, off) => (sign = off ? false : (v ?? "")));
  const rest = p.parse(c.args);
  if (rest.length !== 1) throw fatal("must give exactly one tree");
  const tree = lookUp(rest[0]!, "tree");
  message ??= bin(ctx.stdin.readAll());
  try {
    ctx.out(createCommit(c.repo, { tree, parents, message, sign }) + "\n");
  } catch (e) {
    if (e instanceof SigningError) return 1;
    throw e;
  }
  return 0;
}
