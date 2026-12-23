import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import { DiffOptions } from "../diff/options.js";
import { showDiff } from "../diff/output.js";
import type { DiffPair } from "../diff/types.js";
import { committerIsGuess, splitIdent } from "../ident.js";
import { splitMessage, type CommitData } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { globalSources } from "../setup.js";
import { outputEncoding } from "../revision/pretty.js";
import { revisions } from "../revision/parse.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { DATE_NORMAL, formatDate } from "../util/date.js";
import { exists } from "../util/fsutil.js";
import { shortBranch } from "../worktree/status-short.js";
import { reencode, sameEncoding } from "../worktree/convert.js";

const GUESSED_NO_CONFIG = `Your name and email address were configured automatically based
on your username and hostname. Please check that they are accurate.
You can suppress this message by setting them explicitly. Run the
following command and follow the instructions in your editor to edit
your configuration file:

    git config --global --edit

After doing this, you may fix the identity used for this commit with:

    git commit --amend --reset-author
`;
const GUESSED = `Your name and email address were configured automatically based
on your username and hostname. Please check that they are accurate.
You can suppress this message by setting them explicitly:

    git config --global user.name "Your Name"
    git config --global user.email you@example.com

After doing this, you may fix the identity used for this commit with:

    git commit --amend --reset-author
`;

/** The lines after a successful commit: "[branch id] subject", who and when if worth telling, and the size of the change. `plain` leaves settings for diffs out. */
export function printCommitSummary(repo: Repository, oid: Oid, o: { showDate?: boolean; amended?: boolean; plain?: boolean } = {}): void {
  const { ctx, config } = repo;
  const c = repo.commit(oid);
  const ref = repo.headRef();
  const root = c.parents.length === 0 && !o.amended ? " (root-commit)" : "";
  // The change is looked at first of all: what is wrong with its settings ends the line early.
  ctx.out(`[${ref === null ? "detached HEAD" : shortBranch(ref)}${root} `);
  const change = c.parents.length > 1 ? null : changeOf(repo, c, o.plain === true);
  const { encoding } = c;
  const message = encoding === null ? c.message : (reencode(c.message, encoding, "UTF-8") ?? c.message);
  let out = `${revisions(repo).abbrev(oid)}] ${splitMessage(message).subject}\n`;
  const author = splitIdent(c.author);
  const committer = splitIdent(c.committer);
  const person = (who: { name: BStr; email: BStr } | null): BStr => (who ? `${who.name} <${who.email}>` : "");
  if (person(author) !== person(committer)) out += ` Author: ${person(author)}\n`;
  if (o.showDate && author?.date) out += ` Date: ${formatDate(author.date, DATE_NORMAL, ctx.clock)}\n`;
  if (committerIsGuess(ctx, config)) {
    out += ` Committer: ${person(committer)}\n`;
    if (adviceOn(ctx, config, "implicitIdentity")) out += (globalSources(ctx, repo.workDir).some((s) => s.scope === "global" && exists(ctx.fs, s.path)) ? GUESSED : GUESSED_NO_CONFIG) + "\n";
  }
  // All in one go: names that are not in UTF-8 keep the subject from being converted.
  const to = outputEncoding(repo);
  ctx.out(sameEncoding(to, "UTF-8") ? out : (reencode(out, "UTF-8", to) ?? out));
  if (change?.pairs.length) showDiff(change.pairs, change.options, { out: ctx.stdout });
}

function changeOf(repo: Repository, c: CommitData, plain: boolean): { pairs: DiffPair[]; options: DiffOptions } {
  const { config } = repo;
  const d = new DiffOptions(repo);
  if (!plain) d.loadUiConfig(config);
  d.detectRename = "rename";
  d.recursive = true;
  d.ignoreSubmodules = config.get("diff.ignoresubmodules") === "all" ? "all" : null;
  d.addFormat("shortstat");
  d.addFormat("summary");
  d.relative = null;
  const parent = c.parents[0];
  return { pairs: diffcore(diffTrees(repo, parent === undefined ? null : repo.node(parent).tree, c.tree, d), d), options: d };
}
