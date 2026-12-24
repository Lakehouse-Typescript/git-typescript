import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { Options } from "../cli/options.js";
import { splitSignature } from "../commit/signature.js";
import { isValidRefName } from "../refs/names.js";
import { mergeBasesMany } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { formatCommit } from "../revision/pretty.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";

const RULE = "-".repeat(64) + "\n";

/** What is asked to be pulled, as it is known here. */
interface Offer {
  /** Full name of the ref, or the revision itself. */
  name: BStr;
  /** The object the ref points to, maybe a tag. */
  oid: BStr;
  commit: BStr;
  branch: BStr | null;
  tag: BStr | null;
}

export async function requestPull(c: Invocation): Promise<number> {
  const { ctx, repo } = c;
  let patch = false;
  const p = new Options(ctx, ["git request-pull [options] start url [end]"]).bool("p", "show patch text as well", (v) => (patch = v), { noNeg: true });
  const [start = "", place = "", end = ""] = p.parse(c.args);
  if (start === "" || place === "") {
    ctx.out(p.usage());
    return 1;
  }
  const colon = end.lastIndexOf(":");
  const there = end.slice(colon + 1);
  const from = known(c, start + "^0");
  if (from === undefined) return refuse(c, `Not a valid revision: ${start}`);
  const offer = findOffer(c, (colon < 0 ? end : end.slice(0, colon)) || "HEAD");
  if (!offer) return 1;
  const [base] = mergeBasesMany(repo, offer.commit, [from]);
  if (base === undefined) return refuse(c, `No commits in common between ${start} and ${offer.name}`);

  const url = (await runGit(ctx, ["ls-remote", "--get-url", place])).stdout.replace(/\n$/, "");
  const { found, shown } = await findThere(c, url, there, offer);
  if (found !== "same") {
    ctx.err(found === "other" ? `warn: ${offer.name} found at ${place} but points to a different object\n` : `warn: No match for commit ${offer.commit} found at ${place}\n`);
    ctx.err(`warn: Are you sure you pushed '${there || "HEAD"}' there?\n`);
  }
  const titled = (oid: BStr): BStr => `${oid}:\n\n  ${formatCommit(repo, oid, { kind: "user", text: "%s (%ci)" })}\n\n`;
  ctx.out(`The following changes since commit ${titled(base)}are available in the Git repository at:\n\n  ${url} ${shown}\n\nfor you to fetch changes up to ${titled(offer.commit)}${RULE}`);
  const words = offer.branch === null ? null : repo.config.get(`branch.${offer.branch}.description`);
  if (words !== null && words !== undefined) ctx.out(`(from the branch description for ${offer.branch} local branch)\n\n${words}\n${RULE}`);
  if (offer.tag !== null) ctx.out(`${splitSignature(offer.tag).payload.replace(/^[^]*?\n\n/, "")}\n${RULE}`);

  const show = async (...args: BStr[]): Promise<void> => {
    const { status } = await runGit(ctx, args, { stdout: "inherit", stderr: "inherit" });
    if (status) throw new ExitError(status);
  };
  await show("shortlog", `^${base}`, offer.commit);
  await show("diff", "-M", "--stat", "--summary", ...(patch ? ["-p"] : []), `${base}..${offer.commit}`);
  return found === "same" ? 0 : 1;
}

/** What a name stands for. Where even asking fails, the reason is told first. */
function known({ ctx, repo }: Invocation, name: BStr, o: { quiet?: boolean } = {}): BStr | undefined {
  try {
    return revisions(repo).find(name, o)?.oid;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    if (!o.quiet) ctx.err(`fatal: ${e.message}\n`);
    return undefined;
  }
}

function refuse(c: Invocation, message: BStr): number {
  c.ctx.err(`fatal: ${message}\n`);
  return 1;
}

/** The branch or tag that is meant by a name, as `show-ref` would find it, or else whatever the name stands for. */
function findOffer(c: Invocation, name: BStr): Offer | null {
  const { repo } = c;
  const symref = repo.refs.symref(name);
  if (symref === null && !isValidRefName(name, { onelevel: true })) c.ctx.err(`fatal: No such ref: ${name}\n`);
  const all = symref !== null ? [symref] : [...repo.refs.list("refs/heads/"), ...repo.refs.list("refs/tags/")].map((r) => r.name).filter((r) => isTail(r, name));
  const ref = all[0] ?? null;
  const oid = ref === null ? known(c, name, { quiet: true }) ?? null : repo.refs.oid(ref);
  const commit = oid && revisions(repo).commitOf(oid);
  if (all.length > 1 || (oid !== null && commit === null)) {
    refuse(c, `Ambiguous revision: ${name}`);
    return null;
  }
  if (oid === null || !commit) {
    refuse(c, `Not a valid revision: ${name}`);
    return null;
  }
  return {
    name: ref ?? commit, oid, commit,
    branch: ref?.startsWith("refs/heads/") ? ref.slice(11) : null,
    tag: ref?.startsWith("refs/tags/") && oid !== commit ? bin(repo.odb.read(oid).data) : null,
  };
}

/** Whether a name is the last parts of a longer one. */
const isTail = (full: BStr, name: BStr): boolean => full === name || full.endsWith("/" + name);

/** Look for what is offered in the other repository, under the name it should have there. */
async function findThere(c: Invocation, url: BStr, name: BStr, offer: Offer): Promise<{ found: "same" | "other" | "none"; shown: BStr }> {
  const { stdout } = await runGit(c.ctx, ["ls-remote", url], { stderr: "inherit" });
  const wanted = name || "HEAD";
  let at: BStr | null = null;
  let found: "same" | "other" | "none" = "none";
  if (/^[0-9a-f]+$/.test(name) && name.length === c.repo.algo.hexsz && c.repo.odb.has(name)) found = name === offer.oid ? "same" : "other";
  for (const line of stdout.split("\n")) {
    const [oid = "", full = ""] = line.split("\t");
    const ref = full.replace(/\^\{\}$/, "");
    if (found === "same" || !isTail(ref, wanted)) continue;
    if (oid === offer.oid && ref === full) found = "same";
    else if (oid === offer.commit) found = "other";
    else continue;
    at = ref;
  }
  const short = name.replace(/^refs\//, "").replace(/^heads\//, "");
  return { found, shown: at === "refs/tags/" + short ? "tags/" + short : short };
}
