import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { patchIds, type PatchIdKind } from "../diff/patch-id.js";
import { SHA1 } from "../objects/hash.js";
import { bin, type BStr } from "../util/bytes.js";
import { configOf } from "./apply.js";

export function patchId(c: Invocation): void {
  const { ctx } = c;
  const config = configOf(c);
  const verbatim = config.bool("patchid.verbatim") ?? false;
  const stable = config.bool("patchid.stable") ?? false;
  let kind: PatchIdKind | null = null;
  const choose = (wanted: PatchIdKind) => () => void (kind = wanted);
  const options = new Options(ctx, ["git patch-id [--stable | --unstable | --verbatim]"])
    .mode("unstable", "use the unstable patch ID algorithm", choose("unstable"))
    .mode("stable", "use the stable patch ID algorithm", choose("stable"))
    .mode("verbatim", "don't strip whitespace from the patch", choose("verbatim"));
  options.parse(c.args);
  kind ??= verbatim ? "verbatim" : stable ? "stable" : "unstable";
  const lines = bin(ctx.stdin.readAll()).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const algo = c.maybeRepo?.algo ?? SHA1;
  let out: BStr = "";
  for (const { id, commit } of patchIds(ctx, algo, lines, kind)) out += `${id} ${commit}\n`;
  ctx.out(out);
}
