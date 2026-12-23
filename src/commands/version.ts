import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { versionText } from "../version.js";

export function version(c: Invocation): number {
  let build = false;
  const p = new Options(c.ctx, ["git version [--build-options]"]);
  p.bool("build-options", "also print build options", (v) => (build = v));
  p.parse(c.args);
  c.ctx.out(versionText(c.ctx, build));
  return 0;
}
