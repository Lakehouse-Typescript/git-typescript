import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { parseBool, type Config } from "../config/config.js";
import { DiffOptions } from "../diff/options.js";
import { PatchSeries } from "../mail/patch-series.js";
import { SeriesOptions } from "../mail/series-options.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

function withoutPrefix(config: Config): boolean {
  const e = config.entry("format.noprefix");
  const on = e === null ? false : parseBool(e.value);
  if (on !== null) return on;
  throw new GitError("CONFIG_INVALID", `bad boolean config value '${e!.value}' for 'format.noprefix'`, {
    advice: "'format.noprefix' used to accept any value and treat that as 'true'.\nNow it only accepts boolean values, like what 'diff.noprefix' does.",
  });
}

export function formatPatch(c: Invocation): Promise<number> {
  const { ctx, repo } = c;
  const { config } = repo;
  const diff = new DiffOptions(repo);
  diff.loadUiConfig(config, true);
  diff.color = "never";
  diff.extDiff = diff.textconv = diff.mnemonicPrefix = false;
  diff.srcPrefixSet = diff.dstPrefixSet = false;
  // Patches have to apply.
  diff.submodule = "short";
  diff.statGraphWidth = diff.statNameWidth = 0;
  const prefix = (key: BStr, usual: BStr): BStr => (config.bool("diff.mnemonicprefix", false) ? null : config.get(key)) ?? usual;
  [diff.srcPrefix, diff.dstPrefix] = withoutPrefix(config) ? ["", ""] : [prefix("diff.srcprefix", "a/"), prefix("diff.dstprefix", "b/")];
  const o = new SeriesOptions(repo);
  const rest = o.declare(new Options(ctx, ["git format-patch [<options>] [<since> | <revision-range>]"])).parse(c.args, { keepDashDash: true, keepUnknown: true });
  o.finish();

  const query = new RevisionQuery(repo, { fallback: "HEAD", diff, want: "committish" });
  query.settings.maxParents = 1;
  for (const e of config.entries.filter((x) => x.key === "format.notes")) {
    const on = parseBool(e.value);
    if (on === null) query.log.notes.add(e.value!);
    else if (on) query.log.notes.addStandard();
    else query.log.notes.clear();
  }
  query.parse(rest);
  if (query.items.length === 1 && query.settings.maxCount < 0 && !query.log.root) query.rangeFromOnly();
  if (o.stdout) c.page(true);
  const series = new PatchSeries(c, query, o);
  series.prepareDirectory();
  return series.run();
}
