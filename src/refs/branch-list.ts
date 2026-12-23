import type { Repository } from "../repository.js";
import { detachedAt } from "../revision/detached.js";
import { repoState } from "../worktree/status.js";
import type { BStr } from "../util/bytes.js";
import { BLUE, CYAN, GREEN, RED, RESET } from "../util/color.js";
import { formatColumns, type ColumnLayout } from "../util/column.js";
import { fatal } from "../util/errors.js";
import { displayWidth } from "../util/width.js";
import { AtomScope } from "./atoms.js";
import { byReach, listRefs, pointsAt, refMatcher, RefSort } from "./filter.js";
import { upstreamMatcher } from "./forked.js";
import { BadFormat, RefFormat } from "./format.js";
import { RefItem } from "./item.js";
import type { ListRequest } from "./options.js";
import { shortBranch } from "./tracking.js";
import { revisions } from "../revision/parse.js";

export interface BranchListRequest extends ListRequest {
  verbose: number;
  /** Digits of object names: null for as many as it takes, 0 for all. */
  abbrev: number | null;
  scope: "local" | "remote" | "all";
  /** Only branches whose upstream is one of these. */
  forked: BStr[];
  columns: ColumnLayout | null;
}

export function listBranches(repo: Repository, r: BranchListRequest, color: boolean): void {
  const { ctx } = repo;
  const f = r.filter;
  f.shortPatterns = true;
  f.under = r.scope === "local" ? ["refs/heads/"] : r.scope === "remote" ? ["refs/remotes/"] : ["refs/heads/", "refs/remotes/"];
  const upstream = r.forked.length ? upstreamMatcher(repo, r.forked) : null;
  const scope = new AtomScope(repo);
  scope.color = color;
  const sort = r.sort.length || f.ignoreCase ? new RefSort(scope, r.sort, f.ignoreCase) : null;

  let items = listRefs(repo, f);
  // There is nothing more to tell about refs that lead to no commit.
  if (r.verbose) items = items.filter((x) => x.findCommit() !== null);
  if (upstream) {
    items = items.filter((x) => {
      const up = x.kind === "branch" ? revisions(repo).tryUpstream(shortBranch(x.name)) : null;
      return up !== null && upstream(up);
    });
  }
  const here = r.scope === "remote" || upstream ? null : detachedItem(repo, r);
  const all = here ? [here, ...items] : items;
  const texts = r.format === null ? builtinFormats(repo, r, scope.color, all) : { local: r.format, remote: r.format };
  let formats: Record<"local" | "remote", RefFormat>;
  try {
    formats = { local: new RefFormat(texts.local, scope), remote: new RefFormat(texts.remote, scope) };
  } catch (e) {
    if (e instanceof BadFormat) throw fatal(e.message);
    throw e;
  }
  scope.prepare(all);
  const lines: BStr[] = [];
  for (const x of [...(here ? [here] : []), ...(sort ? sort.sort(items) : items)]) {
    const line = formats[x.kind === "remote" ? "remote" : "local"].format(x);
    if (line !== "" || !r.omitEmpty) lines.push(line);
  }
  ctx.out(r.columns ? formatColumns(ctx, lines, r.columns) : lines.map((l) => l + "\n").join(""));
}

/** The entry for a HEAD that is on no branch. */
function detachedItem(repo: Repository, r: BranchListRequest): RefItem | null {
  if (repo.headRef() !== null) return null;
  const oid = repo.head();
  if (oid === null) return null;
  const f = r.filter;
  if (f.patterns?.length && !refMatcher(f.patterns, { short: true, ignoreCase: f.ignoreCase ?? false })("HEAD")) return null;
  const x = new RefItem(repo, detachedName(repo), oid, null, "detached");
  if (f.pointsAt?.length && !pointsAt(x, new Set(f.pointsAt))) return null;
  return byReach(repo, [x], f)[0] ?? null;
}

function detachedName(repo: Repository): BStr {
  const s = repoState(repo);
  if (s.rebasing || s.interactiveRebase) return s.branch !== null ? `(no branch, rebasing ${s.branch})` : `(no branch, rebasing detached HEAD ${detachedAt(repo)?.name ?? ""})`;
  if (s.bisecting) return `(no branch, bisect started on ${s.bisectFrom ?? ""})`;
  const d = detachedAt(repo);
  return d ? `(HEAD detached ${d.at ? "at" : "from"} ${d.name})` : "(no branch)";
}

function builtinFormats(repo: Repository, r: BranchListRequest, color: boolean, items: readonly RefItem[]): { local: BStr; remote: BStr } {
  const paint = (slot: string, fallback: string): BStr => (color ? repo.config.color(`color.branch.${slot}`, fallback) : "");
  const reset = paint("reset", RESET);
  const prefix = r.scope === "all" ? "remotes/" : "";
  const local = `%(if)%(HEAD)%(then)* ${paint("current", GREEN)}%(else)%(if)%(worktreepath)%(then)+ ${paint("worktree", CYAN)}%(else)  ${paint("local", "")}%(end)%(end)`;
  const remote = `  ${paint("remote", RED)}${prefix}`;
  const pointer = "%(if)%(symref)%(then) -> %(symref:short)";
  if (r.verbose === 0) return { local: `${local}%(refname:lstrip=2)${reset}${pointer}%(end)`, remote: `${remote}%(refname:lstrip=2)${reset}${pointer}%(end)` };

  let width = 0;
  for (const x of items) {
    const w = displayWidth(x.kind === "detached" ? x.name : x.name.slice(x.name.indexOf("/", 5) + 1)) + (x.kind === "remote" ? prefix.length : 0);
    if (w > width) width = w;
  }
  const oid = r.abbrev === 0 ? "%(objectname)" : r.abbrev === null ? "%(objectname:short)" : `%(objectname:short=${r.abbrev})`;
  const name = (taken: number): BStr => `%(align:${Math.max(width - taken, 0)},left)%(refname:lstrip=2)%(end)${reset}`;
  const upstream =
    r.verbose > 1
      ? `%(if:notequals=*)%(HEAD)%(then)%(if)%(worktreepath)%(then)(${paint("worktree", CYAN)}%(worktreepath)${reset}) %(end)%(end)` +
        `%(if)%(upstream)%(then)[${paint("upstream", BLUE)}%(upstream:short)${reset}%(if)%(upstream:track)%(then): %(upstream:track,nobracket)%(end)] %(end)`
      : "%(if)%(upstream:track)%(then)%(upstream:track) %(end)";
  return {
    local: `${local}${name(0)} ${oid} ${upstream}%(contents:subject)`,
    remote: `${remote}${name(prefix.length)}${pointer}%(else) ${oid} %(contents:subject)%(end)`,
  };
}
