import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import { followTags } from "../refs/item.js";
import { isValidRefName } from "../refs/names.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

const USAGE = [
  `git show-ref [--head] [-d | --dereference]
             [-s | --hash[=<n>]] [--abbrev[=<n>]] [--branches] [--tags]
             [--] [<pattern>...]`,
  `git show-ref --verify [-q | --quiet] [-d | --dereference]
             [-s | --hash[=<n>]] [--abbrev[=<n>]]
             [--] [<ref>...]`,
  "git show-ref --exclude-existing[=<pattern>]",
  "git show-ref --exists <ref>",
];

export function showRef(c: Invocation): number {
  const { ctx } = c;
  let tags = false;
  let branches = false;
  let exists = false;
  let verify = false;
  let head = false;
  let peel = false;
  let hashOnly = false;
  let quiet = false;
  let digits: number | null = null;
  let exclude: { prefix: BStr | null } | null = null;
  const p = new Options(ctx, USAGE);
  const length = (v: BStr | null): void => {
    if (v === null) return;
    if (!/^\d+$/.test(v)) throw p.fail("option `hash' expects a numerical value");
    digits = Number(v);
  };
  p.bool("tags", "only show tags (can be combined with --branches)", (v) => (tags = v));
  p.bool("branches", "only show branches (can be combined with --tags)", (v) => (branches = v));
  p.bool("heads", "deprecated synonym for --branches", (v) => (branches = v), { hidden: true });
  p.bool("exists", "check for reference existence without resolving", (v) => (exists = v));
  p.bool("verify", "stricter reference checking, requires exact ref path", (v) => (verify = v));
  p.bool("head", "show the HEAD reference, even if it would be filtered out", (v) => (head = v));
  p.bool("d,dereference", "dereference tags into object IDs", (v) => (peel = v));
  p.opt("s,hash", "n", "only show SHA1 hash using <n> digits", (v, off) => {
    hashOnly = !off;
    length(v);
  });
  p.opt("abbrev", "n", "use <n> digits to display object names", (v, off) => {
    if (off) digits = null;
    else if (v === null) digits = -1;
    else length(v);
  });
  p.bool("q,quiet", "do not print results to stdout (useful with --verify)", (v) => (quiet = v));
  p.opt("exclude-existing", "pattern", "show refs from stdin that aren't in local repository", (v, off) => (exclude = off ? null : { prefix: v }), { noNeg: true });
  const args = p.parse(c.args);
  p.exclusive([exclude !== null, "--exclude-existing"], [verify, "--verify"], [exists, "--exists"]);
  const { repo } = c;
  const { refs } = repo;

  if (exclude !== null) return excludeExisting(c, (exclude as { prefix: BStr | null }).prefix, quiet);
  if (exists) {
    if (args.length === 0) throw fatal("--exists requires a reference", "INVALID_ARGUMENT");
    if (args.length > 1) throw fatal("--exists requires exactly one reference", "INVALID_ARGUMENT");
    return refExists(c, args[0]!);
  }

  const short = (oid: Oid): BStr => {
    if (digits === null || digits === 0) return oid;
    return revisions(repo).abbrev(oid, digits < 0 ? null : digits);
  };
  const show = (name: BStr, oid: Oid): void => {
    if (!repo.odb.has(oid)) throw fatal(`git show-ref: bad ref ${name} (${oid})`, "REF_INVALID");
    if (quiet) return;
    ctx.out(hashOnly ? `${short(oid)}\n` : `${short(oid)} ${name}\n`);
    const target = peel ? followTags(repo, oid) : null;
    if (target !== null && target !== oid) ctx.out(hashOnly ? `${short(target)}\n` : `${short(target)} ${name}^{}\n`);
  };

  if (verify) {
    if (args.length === 0) throw fatal("--verify requires a reference", "INVALID_ARGUMENT");
    for (const name of args) {
      const oid = name.startsWith("refs/") || name === "HEAD" || /^[A-Z_]+$/.test(name) ? refs.oid(name) : null;
      if (oid !== null) show(name, oid);
      else if (quiet) return 1;
      else throw fatal(`'${name}' - not a valid ref`, "REF_NOT_FOUND");
    }
    return 0;
  }

  let found = false;
  if (head) {
    const oid = refs.oid("HEAD");
    if (oid !== null) {
      show("HEAD", oid);
      found = true;
    }
  }
  const zero = repo.algo.nullOid;
  const prefixes = branches || tags ? [...(branches ? ["refs/heads/"] : []), ...(tags ? ["refs/tags/"] : [])] : [""];
  for (const prefix of prefixes) {
    for (const r of refs.list(prefix, { broken: true })) {
      if (r.broken && r.symref !== undefined) continue;
      if (args.length && !args.some((a) => r.name.endsWith(a) && (r.name.length === a.length || r.name[r.name.length - a.length - 1] === "/"))) continue;
      found = true;
      show(r.name, (r.broken ? null : r.oid) ?? zero);
    }
  }
  return found ? 0 : 1;
}

/** Shared with `git refs exists`: 0, 1 for unreadable refs, 2 for missing ones. */
export function refExists(c: Invocation, name: BStr): number {
  try {
    if (c.repo.refs.readRaw(name) !== null) return 0;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    c.ctx.error("failed to look up reference: Invalid argument");
    return 1;
  }
  c.ctx.error("reference does not exist");
  return 2;
}

/** Filter for lines that name refs: passes those that this repository does not have. */
function excludeExisting(c: Invocation, prefix: BStr | null, quiet: boolean): number {
  const { ctx } = c;
  const known = new Set(c.repo.refs.list("").map((r) => r.name));
  for (let l = ctx.stdin.readLine(); l !== null; l = ctx.stdin.readLine()) {
    if (l.endsWith("^{}")) l = l.slice(0, -3);
    const name = l.slice(l.search(/[^ \t\v\f\r]*$/));
    if (prefix !== null && !name.startsWith(prefix)) continue;
    if (!isValidRefName(name)) {
      ctx.warning(`ref '${name}' ignored`);
      continue;
    }
    if (!known.has(name) && !quiet) ctx.out(l + "\n");
  }
  return 0;
}
