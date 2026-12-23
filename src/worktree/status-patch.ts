import { diffcore } from "../diff/diffcore.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions, type SubmoduleIgnore } from "../diff/options.js";
import { showDiff } from "../diff/output.js";
import { DIRTY_COMMITS, DIRTY_UNTRACKED, type DiffPair } from "../diff/types.js";
import type { Index } from "../index/index.js";
import { MODE_GITLINK } from "../objects/tree.js";
import { S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { Pathspec } from "./pathspec.js";
import type { StatusLook } from "./status-look.js";
import type { WorkTree } from "./worktree.js";

const DIVIDER = "--------------------------------------------------";

/** The patches of `git status -v` and `git commit -v`: what is staged and, given twice, what is not. */
export function statusPatches(repo: Repository, look: StatusLook, ix: Index, wt: WorkTree, pathspec: Pathspec | null, o: { color?: "never" } = {}): void {
  const { out, prefix } = look;
  const title = (text: string): void => out.write((prefix === null ? text : `${prefix} ${text}`) + "\n");
  const both = look.verbose > 1;
  const options = (src: "c" | "i", dst: "i" | "w"): DiffOptions => {
    const d = new DiffOptions(repo);
    d.loadUiConfig(repo.config);
    d.itaInvisible = true;
    d.pathspec = pathspec && !pathspec.empty ? pathspec : null;
    d.formats.add("patch");
    if (o.color) d.color = o.color;
    if (both) {
      d.srcPrefix = `${src}/`;
      d.dstPrefix = `${dst}/`;
    } else d.nameSides(src, dst);
    d.extDiff = false;
    d.finish();
    return d;
  };
  let head = repo.head();
  if (look.amend && head !== null) head = repo.node(head).parents[0] ?? null;
  const tree = head === null ? null : repo.peelTo(head, "tree");
  const cached = options("c", "i");
  if (both && look.result.staged.length) {
    if (look.committing && prefix !== null) out.write(prefix + "\n");
    title("Changes to be committed:");
  }
  showDiff(diffcore(diffTreeIndex(repo, tree, ix, null, cached, { cached: true }), cached, { wt }), cached, { wt, out });
  if (!both || (look.result.unstaged.length === 0 && look.result.unmerged.size === 0)) return;
  title(DIVIDER);
  title("Changes not staged for commit:");
  const files = options("i", "w");
  const pairs = diffFiles(repo, ix, wt, files).filter((p) => noteworthy(p, look.ignoreSubmodules));
  showDiff(diffcore(pairs, files, { wt }), files, { wt, out });
}

/** Leave out submodules that the option for them ignores. With new commits, their other changes are not told. */
function noteworthy(p: DiffPair, ignored: SubmoduleIgnore | null): boolean {
  if ((p.two.mode & S_IFMT) !== MODE_GITLINK || !p.two.dirty) return true;
  if (p.two.dirty & DIRTY_COMMITS) p.two.dirty = DIRTY_COMMITS;
  else if (ignored === "dirty") return false;
  else if (ignored === "untracked") p.two.dirty &= ~DIRTY_UNTRACKED;
  return p.two.dirty !== 0 && ignored !== "all";
}
