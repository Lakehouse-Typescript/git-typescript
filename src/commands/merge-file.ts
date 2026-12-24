import { shownName } from "../cli/filename.js";
import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { Config } from "../config/config.js";
import { algorithmName } from "../diff/options.js";
import { blobToMerge } from "../merge/driver.js";
import { merge3, type Merge3Options } from "../merge/merge3.js";
import { conflictStyle } from "../merge/options.js";
import { isDir } from "../platform/types.js";
import { revisions } from "../revision/parse.js";
import { globalSources } from "../setup.js";
import { bin, type BStr } from "../util/bytes.js";
import { isBinary } from "../worktree/convert.js";

const MOST_CONFLICTS = 127;
const FAILED = 255;

export function mergeFile(c: Invocation): number {
  const { ctx } = c;
  const o: Merge3Options = { level: "zealous-alnum" };
  let config = c.maybeRepo?.config;
  if (!config) {
    config = new Config();
    for (const s of globalSources(ctx)) config.loadFile(s, ctx, {});
  }
  o.style = conflictStyle(config);
  const labels: BStr[] = [];
  let stdout = false;
  let quiet = false;
  let byId = false;
  const favor = (f: "ours" | "theirs" | "union") => (v: boolean) => void (o.favor = v ? f : null);
  const p = new Options(ctx, ["git merge-file [<options>] [-L <name1> [-L <orig> [-L <name2>]]] <file1> <orig-file> <file2>"])
    .bool("p,stdout", "send results to standard output", (v) => (stdout = v))
    .bool("object-id", "use object IDs instead of filenames", (v) => (byId = v))
    .bool("diff3", "use a diff3 based merge", (v) => (o.style = v ? "diff3" : "merge"))
    .bool("zdiff3", "use a zealous diff3 based merge", (v) => (o.style = v ? "zdiff3" : "merge"))
    .bool("ours", "for conflicts, use our version", favor("ours"))
    .bool("theirs", "for conflicts, use their version", favor("theirs"))
    .bool("union", "for conflicts, use a union version", favor("union"))
    .call("diff-algorithm", "algorithm", "choose a diff algorithm", (v) => {
      const a = algorithmName(v);
      if (!a) throw p.fail('option diff-algorithm accepts "myers", "minimal", "patience" and "histogram"');
      o.algorithm = a;
    }, { noNeg: true })
    .int("marker-size", "n", "for conflicts, use this marker size", (v) => (o.markerSize = v > 0 ? v : undefined))
    .bool("q,quiet", "do not warn about conflicts", (v) => (quiet = v))
    .call("L", "name", "set labels for file1/orig-file/file2", (v) => {
      if (labels.length === 3) throw p.fail("too many labels on the command line");
      labels.push(v);
    }, { noNeg: true });
  const names = p.parse(c.args);
  if (names.length !== 3) throw p.usageError();
  const error = (msg: BStr): number => {
    if (!quiet) ctx.error(msg);
    return FAILED;
  };
  const texts: Uint8Array[] = [];
  for (const name of names) {
    let data: Uint8Array;
    if (byId) {
      const found = revisions(c.repo).find(name);
      if (!found) return error(`object '${name}' does not exist`);
      data = blobToMerge(c.repo, found.oid);
    } else {
      const st = ctx.fs.stat(ctx.abs(name));
      if (!st) return error(`Could not stat ${shownName(c.maybeRepo, name)}: No such file or directory`);
      if (isDir(st.mode)) return error(`Could not open ${shownName(c.maybeRepo, name)}: Is a directory`);
      data = ctx.fs.readFile(ctx.abs(name));
    }
    if (isBinary(data)) return error(`Cannot merge binary files: ${name}`);
    texts.push(data);
  }
  const label = (i: number): BStr => labels[i] ?? names[i]!;
  const r = merge3(texts[1]!, texts[0]!, texts[2]!, { ...o, labels: { ours: label(0), base: label(1), theirs: label(2) } });
  if (stdout) ctx.out(bin(r.text));
  else if (byId) ctx.out(`${c.repo.odb.write("blob", r.text)}\n`);
  else ctx.fs.writeFile(ctx.abs(names[0]!), r.text);
  return Math.min(r.conflicts, MOST_CONFLICTS);
}
