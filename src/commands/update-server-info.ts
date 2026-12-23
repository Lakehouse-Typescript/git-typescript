import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { updateServerInfo as update } from "../packs/server-info.js";

const USAGE = "git update-server-info [-f | --force]";

export function updateServerInfo(c: Invocation): number {
  let force = false;
  const o = new Options(c.ctx, [USAGE]);
  o.bool("f,force", "update the info files from scratch", (v) => (force = v));
  if (o.parse(c.args).length > 0) throw o.usageError();
  return update(c.repo, force) ? 0 : 1;
}
