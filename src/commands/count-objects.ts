import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { looseUsage, packUsage } from "../packs/usage.js";
import { humanBytes } from "../util/human.js";
import { quotePath } from "../util/quote.js";

export function countObjects(c: Invocation): number {
  const { ctx } = c;
  let verbose = false;
  let human = false;
  const o = new Options(ctx, ["git count-objects [-v] [-H | --human-readable]"]);
  o.bool("v,verbose", "be verbose", (v) => (verbose = v));
  o.bool("H,human-readable", "print sizes in human readable format", (v) => (human = v));
  if (o.parse(c.args).length) throw o.usageError();
  const { repo } = c;
  const size = (bytes: number): string => (human ? humanBytes(bytes) : String(Math.floor(bytes / 1024)));
  const packs = verbose ? packUsage(repo) : null;
  const loose = looseUsage(repo, verbose);
  if (!packs) {
    ctx.out(`${loose.count} objects, ${human ? humanBytes(loose.bytes) : `${Math.floor(loose.bytes / 1024)} kilobytes`}\n`);
    return 0;
  }
  const rows: [string, string | number][] = [
    ["count", loose.count],
    ["size", size(loose.bytes)],
    ["in-pack", packs.objects],
    ["packs", packs.count],
    ["size-pack", size(packs.bytes)],
    ["prune-packable", loose.packed],
    ["garbage", packs.garbage + loose.garbage],
    ["size-garbage", size(packs.garbageBytes + loose.garbageBytes)],
  ];
  for (const [k, v] of rows) ctx.out(`${k}: ${v}\n`);
  for (const dir of repo.odb.directories().slice(1)) ctx.out(`alternate: ${quotePath(dir)}\n`);
  return 0;
}
