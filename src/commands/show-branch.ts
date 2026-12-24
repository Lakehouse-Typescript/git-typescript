import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { missingValue } from "../config/config.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { colorOption, newRequest, wantsColor } from "../refs/options.js";
import { chart, type ChartTip } from "../revision/branch-chart.js";
import { LANE_COLORS } from "../revision/graph-text.js";
import { octopusBases, reduceHeads } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { PrettyPrinter } from "../revision/pretty.js";
import type { BStr } from "../util/bytes.js";
import { parseColor, RESET } from "../util/color.js";
import { approxidate, relativeDate } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { versionCompare } from "../util/versioncmp.js";
import { hasGlob, wildmatch } from "../util/wildmatch.js";

const USAGE = [
  `git show-branch [-a | --all] [-r | --remotes] [--topo-order | --date-order]
                [--current] [--color[=<when>] | --no-color] [--sparse]
                [--more=<n> | --list | --independent | --merge-base]
                [--no-name | --sha1-name] [--topics]
                [(<rev> | <glob>)...]`,
  "git show-branch (-g | --reflog)[=<n>[,<base>]] [--list] [<ref>]",
];
const MAX_TIPS = 27;

interface Tip extends ChartTip {
  /** Text for the list of tips; the subject when there is none. */
  about?: BStr;
}

/** The refs and revisions to compare, each name once. */
class Tips {
  readonly list: Tip[] = [];
  constructor(readonly repo: Repository) {}

  add(tip: Tip): boolean {
    if (this.list.some((t) => t.name === tip.name)) return false;
    if (this.list.length >= MAX_TIPS) {
      this.repo.ctx.warning(`ignoring ${tip.name}; cannot handle more than ${MAX_TIPS} refs`);
      return false;
    }
    this.list.push(tip);
    return true;
  }
  addRefs(prefix: BStr, wanted: (name: BStr) => boolean = () => true): number {
    const start = this.list.length;
    for (const r of this.repo.refs.list(prefix, { broken: true })) {
      if (r.broken && r.symref === undefined && r.oid === null && isValidRefName(r.name)) this.repo.ctx.warning(`ignoring broken ref ${r.name}`);
      const oid = r.oid === null || !wanted(r.name) ? null : this.repo.peelTo(r.oid, "commit", true);
      if (oid !== null) this.add({ name: r.name.replace(/^refs\/(heads\/|remotes\/)?/, ""), oid });
    }
    const added = this.list.splice(start).sort((a, b) => versionCompare(a.name, b.name));
    this.list.push(...added);
    return added.length;
  }
  /** A pattern is compared with as many path parts at the end of a ref as it has itself. */
  addPattern(glob: BStr): void {
    const parts = glob.split("/").length;
    const wanted = (name: BStr): boolean => wildmatch(glob, name.split("/").slice(-parts).join("/"), { pathname: true });
    if (!this.addRefs("refs/", wanted)) this.repo.ctx.error(`no matching refs with ${glob}`);
  }
}

export function showBranch(c: Invocation): number {
  const { ctx, repo } = c;
  const want = newRequest();
  const o = { all: false, remotes: false, more: 0, name: true, current: false, ids: false, mergeBase: false, independent: false, topics: false, sparse: false, byDate: false };
  let log = null as { count: number; base: BStr | null } | null;
  const p = new Options(ctx, USAGE)
    .bool("a,all", "show remote-tracking and local branches", (v) => (o.all = v))
    .bool("r,remotes", "show remote-tracking branches", (v) => (o.remotes = v));
  colorOption(p, want, "color '*!+-' corresponding to the branch");
  p.opt("more", "n", "show <n> more commits after the common ancestor", (v, off, how) => (o.more = off ? 0 : v === null ? 1 : p.number(v, how)))
    .bool("list", "synonym to more=-1", (v) => (o.more = v ? -1 : 0))
    .bool("no-name", "suppress naming strings", (v) => (o.name = !v))
    .bool("current", "include the current branch", (v) => (o.current = v))
    .bool("sha1-name", "name commits with their object names", (v) => (o.ids = v))
    .bool("merge-base", "show possible merge bases", (v) => (o.mergeBase = v))
    .bool("independent", "show refs unreachable from any other ref", (v) => (o.independent = v))
    .flag("topo-order", "show commits in topological order", () => (o.byDate = false))
    .bool("topics", "show only commits not on the first branch", (v) => (o.topics = v))
    .bool("sparse", "show merges reachable from only one tip", (v) => (o.sparse = v))
    .flag("date-order", "topologically sort, maintaining date order where possible", () => (o.byDate = true))
    .opt("g,reflog", "<n>[,<base>]", "show <n> most recent ref-log entries starting at base", (v) => {
      const m = /^([-+]?\d*)(?:,([^]*))?$/.exec(v ?? "");
      if (!m) throw p.fail(`unrecognized reflog param '${v}'`);
      log = { count: Number(m[1]) > 0 ? Number(m[1]) : 4, base: m[2] ?? null };
    }, { noNeg: true, hint: "<n>[,<base>]" });
  const settings = repo.config.all("showbranch.default");
  for (const e of settings) if (e.value === null) throw missingValue(e);
  const given = c.args.length ? c.args : settings.map((e) => e.value!);
  const args = p.parse(given, { stopAtNonOption: true });

  if ((o.more !== 0 || log) && (o.independent || o.mergeBase)) throw p.usageError();
  if (log && (o.all || o.remotes || o.more > 0)) throw fatal("options '--reflog' and '--all/--remotes/--independent/--merge-base' cannot be used together", "USAGE");
  if (log && o.current) throw fatal("options '--reflog' and '--current' cannot be used together", "USAGE");

  const tips = new Tips(repo);
  const head = repo.refs.resolve("HEAD");
  if (log) addLog(tips, args, log);
  else {
    for (const a of args) {
      if (hasGlob(a)) {
        tips.addPattern(a);
        continue;
      }
      const oid = revisions(repo).find(a)?.oid;
      if (oid === undefined) throw fatal(`bad sha1 reference ${a}`, "REVISION_NOT_FOUND");
      const commit = repo.peelTo(oid, "commit");
      if (commit !== null) tips.add({ name: a, oid: commit });
    }
    if (args.length <= Number(o.topics) || o.all || o.remotes) {
      if (o.all || !o.remotes) tips.addRefs("refs/heads/");
      if (o.all || o.remotes) tips.addRefs("refs/remotes/");
    }
  }
  const here = (t: Tip): boolean => !log && head !== null && (t.name === head.name || "refs/" + t.name === head.name || "refs/heads/" + t.name === head.name);
  if (o.current && head?.oid && !tips.list.some(here)) tips.add({ name: head.name.replace(/^refs\/heads\//, ""), oid: head.oid });
  const { list } = tips;
  if (!list.length) {
    ctx.err("No revs to be shown.\n");
    return 0;
  }

  if (o.mergeBase) {
    const bases = list.length === 1 ? [list[0]!.oid] : octopusBases(repo, list.map((t) => t.oid));
    for (const b of bases) ctx.out(b + "\n");
    return bases.length ? 0 : 1;
  }
  if (o.independent) {
    const left = new Set(reduceHeads(repo, list.map((t) => t.oid)));
    for (const oid of new Set(list.map((t) => t.oid))) if (left.has(oid)) ctx.out(oid + "\n");
    return 0;
  }

  const color = wantsColor(repo, want, ["color.showbranch", "color.ui"]);
  const paint = (i: number, sign: string): BStr => (color && sign !== " " ? parseColor(LANE_COLORS[i % LANE_COLORS.length]!) + sign + RESET : sign);
  const pretty = new PrettyPrinter(repo, { kind: "user", text: "%s" }, {});
  const subject = (oid: BStr): BStr => pretty.print(oid).replace(/^\[PATCH\] /, "");
  if (list.length > 1 || o.more < 0) {
    list.forEach((t, i) => {
      const sign = o.more < 0 ? (here(t) ? "*" : " ") : " ".repeat(i) + paint(i, here(t) ? "*" : "!");
      ctx.out(`${sign} [${t.name}] ${t.about ?? subject(t.oid)}\n`);
    });
    if (o.more < 0) return 0;
    ctx.out("-".repeat(list.length) + "\n");
  }
  for (const row of chart(repo, list, o)) {
    if (list.length > 1) {
      const merge = row.commit.parents.length > 1;
      const signs = list.map((t, i) => paint(i, row.tips & (1 << i) ? (merge ? "-" : here(t) ? "*" : "+") : " "));
      ctx.out(signs.join("") + " ");
    }
    const name = !o.name ? "" : `[${o.ids ? revisions(repo).abbrev(row.commit.oid) : row.name}] `;
    ctx.out(`${name}${subject(row.commit.oid)}\n`);
  }
  return 0;
}

/** Entries of one reflog take the place of branches. */
function addLog(tips: Tips, args: readonly BStr[], o: { count: number; base: BStr | null }): void {
  const { repo } = tips;
  const { ctx } = repo;
  if (args.length > 1) throw fatal("--reflog option needs one branch name", "USAGE");
  if (o.count > MAX_TIPS) throw fatal(`only ${MAX_TIPS} entries can be shown at one time.`, "INVALID_ARGUMENT");
  const name = args[0] ?? repo.refs.resolve("HEAD")?.name ?? "HEAD";
  const ref = revisions(repo).findRef(name);
  if (!ref) throw fatal(`no such ref ${name}`, "REF_NOT_FOUND");
  const entries = repo.refs.hasReflog(ref.ref) ? [...repo.refs.reflog(ref.ref)].reverse() : [];
  let first = 0;
  if (o.base !== null && o.base !== "") {
    if (/^\d+$/.test(o.base)) first = Number(o.base);
    else {
      const { time } = approxidate(o.base, ctx.clock);
      first = entries.findIndex((e) => e.time <= time);
      if (first < 0) first = entries.length;
    }
  }
  entries.slice(first, first + o.count).forEach((e, i) => {
    const text = e.message.replace(/\n$/, "");
    const entry = `${name}@{${first + i}}`;
    // HEAD is described with the log of its branch, but means its own entries.
    tips.add({ name: entry, oid: revisions(repo).find(entry)?.oid ?? e.new, about: `(${relativeDate(e.time, ctx.clock.now())}) ${text}` });
  });
}
