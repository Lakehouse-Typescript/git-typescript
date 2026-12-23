import { namedFile } from "../cli/filename.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { unquoteC } from "../util/quote.js";

/** Pathspecs from a file or, for "-", standard input: one per line, possibly quoted, or separated by NUL. */
export function readPathspecFile(repo: Repository, arg: BStr, nul: boolean): BStr[] {
  const { ctx } = repo;
  const file = namedFile(ctx, repo, arg);
  if (file === null || file.path === "") return [];
  let text: BStr;
  try {
    text = bin(file.path === "-" ? ctx.stdin.readAll() : ctx.fs.readFile(file.path));
  } catch (e) {
    throw fatal(`could not open '${file.shown}' for reading: ${strerror(e)}`);
  }
  const lines = text.split(nul ? "\0" : "\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (nul) return lines;
  return lines.map((l) => {
    const line = l.endsWith("\r") ? l.slice(0, -1) : l;
    if (line[0] !== '"') return line;
    const q = unquoteC(line);
    if (!q) throw fatal(`line is badly quoted: ${line}`);
    return q.value;
  });
}
