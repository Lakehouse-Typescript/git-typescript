import { runGit } from "../cli/nested.js";
import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import { Describer, type DescribeOptions } from "../revision/describe.js";
import { firstAppearance } from "../revision/first-appearance.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { nameEach } from "./name-rev.js";

const USAGE = [
  "git describe [--all] [--tags] [--contains] [--abbrev=<n>] [<commit-ish>...]",
  "git describe [--all] [--tags] [--contains] [--abbrev=<n>] --dirty[=<mark>]",
  "git describe <blob>",
];

export async function describe(c: Invocation): Promise<number> {
  const { ctx, repo } = c;
  const match: BStr[] = [];
  const exclude: BStr[] = [];
  const o = { all: false, tags: false, long: false, firstParent: false, abbrev: null as number | null, candidates: 10, always: false };
  let contains = false;
  let debug = false;
  let dirty = null as BStr | null;
  let broken = null as BStr | null;
  const list = (to: BStr[]) => (v: BStr | null): void => {
    if (v === null) to.length = 0;
    else to.push(v);
  };
  const p = new Options(ctx, USAGE)
    .bool("contains", "find the tag that comes after the commit", (v) => (contains = v))
    .bool("debug", "debug search strategy on stderr", (v) => (debug = v))
    .bool("all", "use any ref", (v) => (o.all = v))
    .bool("tags", "use any tag, even unannotated", (v) => (o.tags = v))
    .bool("long", "always use long format", (v) => (o.long = v))
    .bool("first-parent", "only follow first parent", (v) => (o.firstParent = v))
    .abbrev((n) => (o.abbrev = n))
    .bool("exact-match", "only output exact matches", (v) => (o.candidates = v ? 0 : 10))
    .int("candidates", "n", "consider <n> most recent tags (default: 10)", (n) => (o.candidates = n))
    .str("match", "pattern", "only consider tags matching <pattern>", list(match))
    .str("exclude", "pattern", "do not consider tags matching <pattern>", list(exclude))
    .bool("always", "show abbreviated commit object as fallback", (v) => (o.always = v))
    .opt("dirty", "mark", 'append <mark> on dirty working tree (default: "-dirty")', (v, off) => (dirty = off ? null : (v ?? "-dirty")))
    .opt("broken", "mark", 'append <mark> on broken working tree (default: "-broken")', (v, off) => (broken = off ? null : (v ?? "-broken")));
  const args = p.parse(c.args);
  if (o.long && o.abbrev === 0) throw fatal("options '--long' and '--abbrev=0' cannot be used together", "USAGE");

  if (contains) {
    const kinds = o.all ? ["refs/heads/", "refs/remotes/", "refs/tags/"] : ["refs/tags/"];
    const spread = (l: BStr[]): BStr[] => l.flatMap((x) => kinds.map((k) => k + x));
    nameEach(repo, args.length ? args : ["HEAD"], {
      tags: !o.all, refs: spread(match), exclude: spread(exclude), bare: true, nameOnly: true, peel: true, unnamed: o.always ? "abbreviate" : "fail",
    });
    return 0;
  }

  const settings: DescribeOptions = { ...o, match, exclude, ...(debug ? { debug: (line) => ctx.err(line + "\n") } : {}) };
  const describer = new Describer(repo, settings);
  if (describer.empty && !o.always) throw fatal("No names found, cannot describe anything.", "NOT_FOUND");
  let suffix = "";
  if (args.length === 0) {
    const state = dirty === null && broken === null ? "clean" : await workTreeState(c, broken !== null);
    if (state === "dirty") suffix = dirty ?? "-dirty";
    else if (state === "broken") suffix = broken ?? "";
  } else if (dirty !== null) throw fatal("option '--dirty' and commit-ishes cannot be used together", "USAGE");
  else if (broken !== null) throw fatal("option '--broken' and commit-ishes cannot be used together", "USAGE");

  for (const arg of args.length ? args : ["HEAD"]) ctx.out(describeOne(c, describer, arg) + suffix + "\n");
  return 0;
}

function describeOne(c: Invocation, d: Describer, arg: BStr): BStr {
  const { repo } = c;
  const oid = revisions(repo).find(arg, { want: "committish" })?.oid;
  if (oid === undefined) throw fatal(`Not a valid object name ${arg}`, "REVISION_NOT_FOUND");
  const commit = repo.peelTo(oid, "commit");
  if (commit !== null) return d.describe(commit, arg);
  if (repo.odb.typeOf(oid) === "blob") return describeBlob(c, d, oid);
  throw fatal(`${arg} is neither a commit nor blob`, "OBJECT_TYPE_MISMATCH");
}

/** Name a blob by the first commit that has it: "v1.0:dir/file". */
function describeBlob(c: Invocation, d: Describer, blob: Oid): BStr {
  if (c.repo.head() === null) throw fatal(`cannot search for blob '${blob}' on an unborn branch`, "NOT_FOUND");
  const at = firstAppearance(c.repo, blob);
  if (at === null) throw fatal(`blob '${blob}' not reachable from HEAD`, "NOT_FOUND");
  return `${d.describe(at.commit)}:${at.path}`;
}

/** Whether files differ from HEAD. Trouble with a submodule counts as "broken" when that is allowed. */
async function workTreeState(c: Invocation, brokenToo: boolean): Promise<"clean" | "dirty" | "broken"> {
  const { ctx, repo } = c;
  const o = { cwd: repo.enterWorkTree(), stdout: "ignore" } as const;
  await runGit(ctx, ["update-index", "-q", "--refresh"], { ...o, stderr: brokenToo ? "inherit" : "ignore" });
  const { status } = await runGit(ctx, ["diff-index", "--quiet", "HEAD", "--"], { ...o, stderr: "inherit" });
  if (status <= 1) return status ? "dirty" : "clean";
  if (brokenToo) return "broken";
  throw new ExitError(status);
}
