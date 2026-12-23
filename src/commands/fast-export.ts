import type { Invocation } from "../cli/command.js";
import { Options, type ExitError } from "../cli/options.js";
import { parseBool } from "../config/config.js";
import { DiffOptions } from "../diff/options.js";
import { Exporter } from "../fast-export/exporter.js";
import { ExportMarks } from "../fast-export/marks.js";
import { FILTERED_MODES, SIGNATURE_MODES, type ExportSettings } from "../fast-export/settings.js";
import type { Oid } from "../objects/hash.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { parseRefspec, type Refspec } from "../transport/refspec.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

export function fastExport(c: Invocation): number {
  const { ctx, repo } = c;
  const kept = new Map<BStr, BStr>();
  let anonymize = false;
  let exportTo: BStr | null = null;
  let importFrom: BStr | null = null;
  let importIfThere: BStr | null = null;
  let refspecs: BStr[] = [];
  const s: ExportSettings = {
    progress: 0, signedTags: "abort", signedCommits: "strip", filteredTags: "abort", reencode: "abort", fakeTagger: false, fullTree: false,
    done: false, data: true, refspecs: [], anonymize: null, excludedParents: false, originalIds: false, markTags: false,
  };
  const o = new Options(ctx, ["git fast-export [<options>] [<revision-range>] [[--] <path>...]"]);
  const refuse = (what: string, v: BStr): ExitError => o.fail(`unknown ${what} mode: ${v}`);
  const pick = <T>(modes: ReadonlyMap<BStr, T>, what: string, v: BStr | null, fallback: T): T => {
    if (v === null) return fallback;
    const mode = modes.get(v);
    if (mode === undefined) throw refuse(what, v);
    return mode;
  };
  o.int("progress", "n", "show progress after <n> objects", (v) => (s.progress = v))
    .str("signed-tags", "mode", "select handling of signed tags", (v) => (s.signedTags = pick(SIGNATURE_MODES, "signed-tags", v, "abort")))
    .str("signed-commits", "mode", "select handling of signed commits", (v) => (s.signedCommits = pick(SIGNATURE_MODES, "signed-commits", v, "abort")))
    .str("tag-of-filtered-object", "mode", "select handling of tags that tag filtered objects", (v) => (s.filteredTags = pick(FILTERED_MODES, "tag-of-filtered", v, "abort")))
    .str("reencode", "mode", "select handling of commit messages in an alternate encoding", (v) => {
      const on = v === null ? null : parseBool(v);
      if (on === null && v !== null && v.toLowerCase() !== "abort") throw refuse("reencoding", v);
      s.reencode = on === null ? "abort" : on ? "yes" : "no";
    })
    .str("export-marks", "file", "dump marks to this file", (v) => (exportTo = v))
    .str("import-marks", "file", "import marks from this file", (v) => (importFrom = v))
    .str("import-marks-if-exists", "file", "import marks from this file if it exists", (v) => (importIfThere = v))
    .bool("fake-missing-tagger", "fake a tagger when tags lack one", (v) => (s.fakeTagger = v))
    .bool("full-tree", "output full tree for each commit", (v) => (s.fullTree = v))
    .bool("use-done-feature", "use the done feature to terminate the stream", (v) => (s.done = v))
    .bool("no-data", "skip output of blob data", (v) => (s.data = !v))
    .str("refspec", "refspec", "apply refspec to exported refs", (v) => (refspecs = v === null ? [] : [...refspecs, v]))
    .bool("anonymize", "anonymize output", (v) => (anonymize = v))
    .call("anonymize-map", "from:to", "convert <from> to <to> in anonymized output", (v) => {
      const colon = v.indexOf(":");
      const [from, to] = colon < 0 ? [v, v] : [v.slice(0, colon), v.slice(colon + 1)];
      if (from === "" || to === "") throw o.fail("--anonymize-map token cannot be empty");
      kept.set(from, to);
    }, { noNeg: true })
    .bool("reference-excluded-parents", "reference parents which are not in fast-export stream by object id", (v) => (s.excludedParents = v))
    .bool("show-original-ids", "show original object ids of blobs/commits", (v) => (s.originalIds = v))
    .bool("mark-tags", "label tags with mark ids", (v) => (s.markTags = v));
  if (!c.args.length) throw o.usageError();
  const rest = o.parse(c.args, { keepUnknown: true });
  if (kept.size && !anonymize) throw fatal("the option '--anonymize-map' requires '--anonymize'", "INVALID_ARGUMENT");
  if (anonymize) s.anonymize = kept;
  if (refspecs.length) s.refspecs = refspecs.map((r): Refspec => parseRefspec(r, "fetch"));
  o.exclusive([importFrom !== null, "--import-marks"], [importIfThere !== null, "--import-marks-if-exists"]);

  const marks = new ExportMarks();
  const source = importFrom ?? importIfThere;
  const known: Oid[] = source === null ? [] : marks.load(repo, source, importFrom === null);
  const before = marks.last;

  const diff = new DiffOptions(repo);
  diff.recursive = true;
  let strange = false;
  const query = new RevisionQuery(repo, { diff, unknown: () => ((strange = true), 1) });
  query.settings.limited = query.settings.ancestry = true;
  query.settings.sort = "topo";
  query.parse(rest);
  if (strange) throw o.usageError();
  query.settings.reverse = true;
  if (query.settings.prune && source !== null) s.fullTree = true;
  diff.pathspec = query.paths;

  new Exporter(repo, s, marks, diff).run(query, known);
  if (exportTo !== null && marks.last !== before) marks.save(ctx, exportTo, (oid) => repo.odb.info(oid).type === "commit");
  return 0;
}
