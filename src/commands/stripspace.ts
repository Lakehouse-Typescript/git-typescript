import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { commentLines, commentPrefix, stripSpace } from "../commit/message.js";
import { bin } from "../util/bytes.js";

export function stripspace(c: Invocation): number {
  const { ctx } = c;
  let how: "plain" | "strip" | "comment" = "plain";
  const p = new Options(ctx, ["git stripspace [-s | --strip-comments]", "git stripspace [-c | --comment-lines]"]);
  p.mode("s,strip-comments", "skip and remove all lines starting with comment character", () => (how = "strip"));
  p.mode("c,comment-lines", "prepend comment character and space to each line", () => (how = "comment"));
  if (p.parse(c.args).length) throw p.usageError();
  const mode = how as "plain" | "strip" | "comment";
  const prefix = mode === "plain" ? null : commentPrefix(c.maybeRepo);
  const text = bin(ctx.stdin.readAll());
  ctx.out(mode === "comment" ? commentLines(text, prefix!) : stripSpace(text, prefix));
  return 0;
}
