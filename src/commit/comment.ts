import type { ConfigEntry } from "../config/config.js";
import type { Repository } from "../repository.js";
import { globalSources } from "../setup.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { resolve } from "../util/paths.js";
import { shQuotePretty } from "../util/quote.js";
import { commentIsAuto, commentPrefix } from "./message.js";
import { bodyEnd } from "./trailers.js";

/** The comment prefix for a message about to be edited: with core.commentChar=auto, one that no line of it starts with. */
export function commentFor(repo: Repository, text: BStr): BStr {
  return commentIsAuto(repo) ? chooseComment(text) : commentPrefix(repo);
}

/** Pick a comment character that starts no line of the message, for core.commentChar=auto. */
function chooseComment(message: BStr): BStr {
  // Comments at the very end do not count.
  const text = message.slice(0, bodyEnd(message, message.length, "#") || undefined);
  const free = new Set("#;@!$%^&|:");
  if (!text.includes("\n#") && text[0] !== "#") return "#";
  for (const l of text.split("\n")) free.delete(l.trimStart()[0] ?? "");
  const [first] = free;
  if (first === undefined) throw fatal("unable to select a comment character that is not used\nin the current commit message");
  return first;
}

const isComment = (e: ConfigEntry): boolean => e.key === "core.commentchar" || e.key === "core.commentstring";
const spelled = (e: ConfigEntry): string => (e.key === "core.commentchar" ? "core.commentChar" : "core.commentString");

/** Tell the user how to move away from core.commentChar=auto. */
export function warnAutoComment(repo: Repository): void {
  const { ctx } = repo;
  const all = repo.config.entries.filter(isComment);
  const used = all[all.length - 1];
  if (used?.value !== "auto") return;
  ctx.warning(`Support for '${spelled(used)}=auto' is deprecated and will be removed in Git 3.0`);
  const stored = all.filter((e) => e.origin !== "command line");
  const last = stored[stored.length - 1];
  if (!last) return;
  const groups = new Map<string, number>();
  for (const e of stored) {
    const how = `${where(repo, e)}\0${spelled(e)}`;
    groups.set(how, (groups.get(how) ?? 0) + 1);
  }
  const unset = [...groups].map(([how, n]) => {
    const [file, key] = how.split("\0");
    return `    git config unset ${file}${n > 1 ? "--all " : ""}${key}\n`;
  });
  ctx.hint(`
To use the default comment string (#) please run

${unset.join("")}
To set a custom comment string please run

    git config set ${where(repo, last)}${spelled(last)} <comment string>

where '<comment string>' is the string you wish to use.
`);
}

/** The options that make `git config` change the file of an entry, with a space behind. */
function where(repo: Repository, e: ConfigEntry): string {
  const { ctx } = repo;
  const file = resolve(repo.workDir, e.file);
  if (file === repo.configPath) return "";
  if (file === repo.gitDir + "/config.worktree") return "--worktree ";
  const g = globalSources(ctx, repo.workDir).find((s) => s.path === file);
  if (g) return `--${g.scope} `;
  const home = ctx.home();
  return `--file ${home !== null && file.startsWith(home + "/") ? "~/" + shQuotePretty(file.slice(home.length + 1)) : shQuotePretty(file)} `;
}
