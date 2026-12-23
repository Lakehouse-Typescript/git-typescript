import { colorWhen, wantsAutoColor, type SubmoduleIgnore } from "../diff/options.js";
import type { Repository } from "../repository.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { GREEN, RED } from "../util/color.js";
import type { ColumnLayout } from "../util/column.js";
import type { Output } from "../util/io.js";
import type { RepoState, StatusOptions, StatusResult } from "./status.js";

export type Slot = "header" | "added" | "changed" | "untracked" | "unmerged" | "nobranch" | "branch" | "localbranch" | "remotebranch";
export type Slots = Record<Slot, BStr>;

const NO_COLORS: Slots = { header: "", added: "", changed: "", untracked: "", unmerged: "", nobranch: "", branch: "", localbranch: "", remotebranch: "" };

/** Everything the printers of status need besides the lists of files. */
export interface StatusLook {
  out: Output;
  colors: Slots;
  result: StatusResult;
  state: RepoState;
  /** Set for the comment style: text such as "#" before each line. */
  prefix: BStr | null;
  hints: boolean;
  /** Paths relative to the user's directory. */
  relative: boolean;
  showBranch: boolean;
  showStash: boolean;
  aheadBehind: boolean;
  untracked: "no" | "normal" | "all";
  column: ColumnLayout | null;
  verbose: number;
  /** How patches look for renames. */
  renames: Pick<StatusOptions, "renames" | "renameScore">;
  /** Written by `git commit` rather than `git status`. */
  committing: boolean;
  /** Suggest a pull when the branch and its upstream went different ways. */
  advise: boolean;
  amend: boolean;
  /** The commit being compared with does not exist. */
  initial: boolean;
  /** Leave out the closing remark. */
  quiet: boolean;
  /** Why a commit would be made: decides which hints make sense. */
  whence: "commit" | "merge" | "cherry-pick" | "rebase";
  /** Lines per submodule in the summary: 0 for none, -1 for no limit. */
  submoduleSummary: number;
  ignoreSubmodules: SubmoduleIgnore | null;
  /** Milliseconds spent looking for untracked files. */
  untrackedMs: number;
}

export function plainColors(): Slots {
  return { ...NO_COLORS };
}

/** Colors for `out`, by color.status, color.ui and color.status.<slot>. */
export function statusColors(repo: Repository, out: Output): Slots {
  const c = repo.config;
  const ui = c.entry("color.status") ?? c.entry("color.ui");
  const when = ui ? colorWhen(ui.value, ui.key) : "auto";
  if (when === "never" || (when === "auto" && !wantsAutoColor(repo, out))) return plainColors();
  const slot = (names: string[], fallback: BStr): BStr => {
    for (const e of [...c.entries].reverse()) if (names.some((n) => e.key === `color.status.${n}` || e.key === `status.color.${n}`)) return c.color(e.key, fallback);
    return fallback;
  };
  const header = slot(["header"], "");
  return {
    header,
    added: slot(["added", "updated"], GREEN),
    changed: slot(["changed"], RED),
    untracked: slot(["untracked"], RED),
    unmerged: slot(["unmerged"], RED),
    nobranch: slot(["nobranch"], RED),
    branch: slot(["branch"], header),
    localbranch: slot(["localbranch"], GREEN),
    remotebranch: slot(["remotebranch"], RED),
  };
}

export function statusHints(repo: Repository): boolean {
  return adviceOn(repo.ctx, repo.config, "statusHints");
}
