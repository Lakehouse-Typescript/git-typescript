import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { parseBool } from "../config/config.js";
import { DiffOptions } from "../diff/options.js";
import { PatchSeries } from "../mail/patch-series.js";
import { SeriesOptions } from "../mail/series-options.js";
import { RevisionQuery } from "../revision/rev-list.js";

export function formatPatch(c: Invocation): number {
  const { ctx, repo } = c;
  const { config } = repo;
  const diff = new DiffOptions(repo);
  diff.loadUiConfig(config);
  diff.color = "never";
  diff.extDiff = diff.textconv = diff.mnemonicPrefix = false;
  diff.srcPrefixSet = diff.dstPrefixSet = false;
  [diff.srcPrefix, diff.dstPrefix] = config.bool("format.noprefix", false) ? ["", ""] : ["a/", "b/"];
  const o = new SeriesOptions(repo);
  const rest = o.declare(new Options(ctx, ["git format-patch [<options>] [<since> | <revision-range>]"])).parse(c.args, { keepDashDash: true, keepUnknown: true });
  o.finish();

  const query = new RevisionQuery(repo, { fallback: "HEAD", diff });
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
