import type { Repository } from "../repository.js";
import { badVariable } from "../config/config.js";
import type { BStr } from "../util/bytes.js";
import { fatal, type GitError } from "../util/errors.js";
import { findRefs } from "./push-match.js";
import { fillGlob, globPart } from "./refspec.js";
import { remotesOf, type Remote } from "./remote.js";

/** What push does when nobody says what to push, and how it completes a short name. */

export type PushDefault = "nothing" | "matching" | "simple" | "upstream" | "current" | "unset";

export function pushDefault(repo: Repository): PushDefault {
  const e = repo.config.entry("push.default");
  const v = e?.value;
  switch (v) {
    case undefined: return "unset";
    case "tracking": return "upstream";
    case "nothing":
    case "matching":
    case "simple":
    case "upstream":
    case "current": return v;
    default:
      repo.ctx.error(`malformed value for push.default: ${v ?? ""}`);
      repo.ctx.error("must be one of nothing, matching, simple, upstream or current");
      throw badVariable(e!);
  }
}

export interface DefaultSpecs {
  specs: BStr[];
  /** The branch has nothing to follow yet, and the user wants it to follow what it is pushed to. */
  setUpstream: boolean;
}

/** Refspecs for a push without any. An `address` is never the remote the branch follows by default. */
export function defaultPushSpecs(repo: Repository, remote: Remote, address: boolean): DefaultSpecs {
  const how = pushDefault(repo);
  if (how === "matching") return { specs: [":"], setUpstream: false };
  if (how === "nothing") throw fatal(`You didn't specify any refspecs to push, and push.default is "nothing".`);
  const all = remotesOf(repo);
  const branch = all.currentBranch();
  if (!branch) {
    throw fatal(`You are not currently on a branch.\nTo push the history leading to the current (detached HEAD)\nstate now, use\n\n    git push ${remote.name} HEAD:<name-of-remote-branch>\n`, "NO_UPSTREAM");
  }
  const { name } = branch;
  const elsewhere = remote.name !== all.defaultName(branch, address ? undefined : remote.name).name;
  const same: DefaultSpecs = { specs: [`refs/heads/${name}`], setUpstream: false };
  const auto = repo.config.bool("push.autosetupremote", false) && !elsewhere;
  if (how === "current" || ((how === "simple" || how === "unset") && elsewhere)) {
    return { ...same, setUpstream: how === "current" && auto && !branch.merge.length };
  }
  if (how === "upstream" && elsewhere) {
    throw fatal(`You are pushing to remote '${remote.name}', which is not the upstream of\nyour current branch '${name}', without telling me what to push\nto update which remote branch.`, "NO_UPSTREAM");
  }
  if (!branch.merge.length || branch.remote === null) {
    if (auto) return { ...same, setUpstream: true };
    throw fatal(
      `The current branch ${name} has no upstream branch.\nTo push the current branch and set the remote as upstream, use\n\n    git push --set-upstream ${remote.name} ${name}\n\nTo have this happen automatically for branches without a tracking\nupstream, see 'push.autoSetupRemote' in 'git help config'.\n`,
      "NO_UPSTREAM",
    );
  }
  if (branch.merge.length > 1) throw fatal(`The current branch ${name} has multiple upstream branches, refusing to push.`, "NO_UPSTREAM");
  const upstream = branch.merge[0]!;
  if (how !== "upstream" && upstream !== `refs/heads/${name}`) throw mismatch(repo, remote, upstream, how === "unset");
  return { specs: [`refs/heads/${name}:${upstream}`], setUpstream: false };
}

function mismatch(repo: Repository, remote: Remote, upstream: BStr, unset: boolean): GitError {
  const short = upstream.replace(/^refs\/heads\//, "");
  const choose = unset ? `\nTo choose either option permanently, see push.default in 'git help config'.\n` : "";
  const avoid = repo.config.get("branch.autosetupmerge") === "simple" ? "" : `\nTo avoid automatically configuring an upstream branch when its name\nwon't match the local branch, see option 'simple' of branch.autoSetupMerge\nin 'git help config'.\n`;
  return fatal(
    `The upstream branch of your current branch does not match\nthe name of your current branch.  To push to the upstream branch\non the remote, use\n\n    git push ${remote.name} HEAD:${short}\n\nTo push to the branch of the same name on the remote, use\n\n    git push ${remote.name} HEAD\n${choose}${avoid}`,
    "NO_UPSTREAM",
  );
}

/** Where the settings send a ref given by name alone. */
export function completeSpec(repo: Repository, remote: Remote, ref: BStr): BStr {
  if (ref.includes(":")) return ref;
  const found = findRefs(repo.refs.list("refs/"), ref);
  if (found.length !== 1) return ref;
  const { name } = found[0]!;
  const mapped = remote.pushSpecs;
  for (const s of mapped) {
    if (s.negative || s.matching || s.dst === null) continue;
    const part = s.pattern ? globPart(s.src, name) : s.src === name ? "" : null;
    if (part !== null) return `${s.force ? "+" : ""}${name}:${s.pattern ? fillGlob(s.dst, part) : s.dst}`;
  }
  if (!mapped.length && name.startsWith("refs/heads/") && pushDefault(repo) === "upstream") {
    const { merge } = remotesOf(repo).branch(name.slice(11));
    if (merge.length === 1) return `${ref}:${merge[0]!}`;
  }
  return ref;
}
