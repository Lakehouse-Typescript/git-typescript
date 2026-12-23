import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { GarbageCollection } from "../maintenance/gc.js";
import { GcSettings } from "../maintenance/settings.js";
import type { BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { fatal } from "../util/errors.js";

/** Tidy up everything there is. */
export async function gc(c: Invocation): Promise<void> {
  const { ctx } = c;
  const s = { quiet: false, auto: false, aggressive: false, force: false, keepLargest: false, skipForeground: false, background: false };
  let prune: BStr | null | undefined;
  let cruft: boolean | null = null;
  let maxCruftSize: number | null = null;
  let expireTo: BStr | null = null;
  let detach: boolean | null = null;
  const o = new Options(ctx, ["git gc [<options>]"])
    .bool("q,quiet", "suppress progress reporting", (v) => (s.quiet = v))
    .opt("prune", "date", "prune unreferenced objects", (v, off) => (prune = off ? null : (v ?? undefined)))
    .bool("cruft", "pack unreferenced objects separately", (v) => (cruft = v))
    .int("max-cruft-size", "n", "with --cruft, limit the size of new cruft packs", (v) => (maxCruftSize = v), { noNeg: true, unsigned: true })
    .bool("aggressive", "be more thorough (increased runtime)", (v) => (s.aggressive = v))
    .bool("auto", "enable auto-gc mode", (v) => (s.auto = v), { complete: "never" })
    .bool("detach", "perform garbage collection in the background", (v) => (detach = v))
    .bool("force", "force running gc even if there may be another gc running", (v) => (s.force = v), { complete: "never" })
    .bool("keep-largest-pack", "repack all other packs except the largest pack", (v) => (s.keepLargest = v))
    .str("expire-to", "dir", "pack prefix to store a pack containing pruned objects", (v) => (expireTo = v))
    .bool("skip-foreground-tasks", "skip maintenance tasks typically done in the foreground", (v) => (s.skipForeground = v), { hidden: true });
  // What a detached run starts for the rest of the work.
  if (c.args[0] === "--background") s.background = true;
  const args = s.background ? c.args.slice(1) : c.args;
  if (o.parse(args).length) throw o.usageError();
  const settings = new GcSettings(c.repo);
  const when = prune === undefined ? settings.prune : (prune as BStr | null);
  if (when !== null && parseExpiry(when, ctx.clock) === null) throw fatal(`failed to parse prune expiry value ${when}`, "INVALID_ARGUMENT");
  await new GarbageCollection(c.repo, settings, {
    ...s, expireTo, prune: when, cruft: cruft ?? settings.cruft, maxCruftSize: maxCruftSize ?? settings.maxCruftSize,
    detach: !s.background && (detach ?? (s.auto && settings.detach)), args,
  }).run();
}
