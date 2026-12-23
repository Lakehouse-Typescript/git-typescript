import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { parseTag } from "../objects/commit.js";
import { Fsck, FsckOptions } from "../objects/fsck.js";
import { fsckSettings } from "../objects/fsck-config.js";
import { fatal } from "../util/errors.js";

export function mktag(c: Invocation): number {
  const { ctx } = c;
  let strict = true;
  const p = new Options(ctx, ["git mktag"]);
  p.bool("strict", "enable more strict checking", (v) => (strict = v));
  p.parse(c.args);
  const { repo } = c;
  const data = ctx.stdin.readAll();
  const options = new FsckOptions();
  options.set("extraHeaderEntry", "warn");
  fsckSettings(repo, options);
  const checker = new Fsck(repo.algo, options, ({ severity, message }) => {
    const bad = strict || severity === "error";
    ctx.report(bad ? "error: " : "warning: ", `tag input does not pass fsck: ${message}`);
    return bad;
  });
  if (checker.object("tag", data, "")) throw fatal("tag on stdin did not pass our strict fsck check", "OBJECT_CORRUPT");

  const { object, type } = parseTag(data, "");
  const target = repo.odb.tryRead(object);
  if (!target) throw fatal(`could not read tagged object '${object}'`, "OBJECT_NOT_FOUND");
  if (target.type !== type) throw fatal(`object '${object}' tagged as '${type}', but is a '${target.type}' type`, "OBJECT_TYPE_MISMATCH");
  ctx.out(repo.odb.write("tag", data) + "\n");
  return 0;
}
