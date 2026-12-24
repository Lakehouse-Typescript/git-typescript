import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { DiffOptions } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { Decorations } from "../revision/decorations.js";
import { revisions } from "../revision/parse.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { Replay } from "../sequencer/replay.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";

const USAGE =
  "(EXPERIMENTAL!) git replay ([--contained] --onto=<newbase> | --advance=<branch> | --revert=<branch>)\n[--ref=<ref>] [--ref-action=<mode>] [--linearize] <revision-range>";

interface Update {
  ref: BStr;
  from: Oid;
  to: Oid;
}

function ontoCommit(repo: Repository, spec: BStr): Oid {
  const oid = revisions(repo).find(spec)?.oid ?? null;
  if (oid === null) throw fatal(`'${spec}' is not a valid commit-ish for --onto`);
  const commit = repo.peelTo(oid, "commit");
  if (commit !== null) return commit;
  const top = repo.peelTag(oid) ?? oid;
  repo.ctx.error(`${spec}: expected commit type, but the object dereferences to ${repo.odb.info(top).type} type`);
  throw fatal(`'${spec}' does not point to a commit for --onto`);
}

/** The ref that --advance or --revert goes to. */
function target(repo: Repository, name: BStr, option: string): { ref: BStr; oid: Oid } {
  const hit = name === "" ? null : revisions(repo).findRef(name);
  const oid = hit && hit.count === 1 ? repo.peelTo(hit.oid, "commit") : null;
  if (!hit || oid === null) throw fatal(`argument to ${option} must be a reference`);
  return { ref: hit.ref, oid };
}

/** Branches among the revisions that were asked for. HEAD stands for its branch if it has one. */
function namedBranches(repo: Repository, names: readonly BStr[]): Set<BStr> {
  const out = new Set<BStr>();
  for (const n of names) {
    const hit = revisions(repo).findRef(n);
    if (hit?.count === 1 && (hit.ref === "HEAD" || hit.ref.startsWith("refs/heads/"))) out.add(hit.ref);
  }
  return out;
}

export function replay(c: Invocation): number {
  const { ctx, repo } = c;
  let onto: BStr | null = null;
  let advance: BStr | null = null;
  let revert: BStr | null = null;
  let ref: BStr | null = null;
  let action: BStr | null = null;
  let contained = false;
  let linear = false;
  const p = new Options(ctx, [USAGE]);
  p.bool("contained", "update all branches that point at commits in <revision-range>", (v) => (contained = v));
  p.str("onto", "revision", "replay onto given commit", (v) => (onto = v), { noNeg: true });
  p.str("advance", "branch", "make replay advance given branch", (v) => (advance = v), { noNeg: true });
  p.str("revert", "branch", "revert commits onto given branch", (v) => (revert = v), { noNeg: true });
  p.str("ref", "branch", "reference to update with result", (v) => (ref = v), { noNeg: true });
  p.str("ref-action", "mode", "control ref update behavior (update|print)", (v) => (action = v), { noNeg: true });
  p.bool("linearize", "drop merge commits, replaying only non-merge commits", (v) => (linear = v));
  const args = p.parse(c.args, { keepUnknown: true });
  const base = (onto ?? advance ?? revert) as BStr | null;
  if (base === null) throw p.usageError("exactly one of --onto, --advance, or --revert is required");
  const given = { onto: onto !== null, advance: advance !== null, revert: revert !== null, ref: ref !== null };
  p.exclusive([given.onto, "--onto"], [given.advance, "--advance"], [given.revert, "--revert"]);
  p.exclusive([given.advance, "--advance"], [given.revert, "--revert"], [contained, "--contained"]);
  p.exclusive([given.ref, "--ref"], [contained, "--contained"]);
  p.exclusive([linear, "--linearize"], [contained, "--contained"]);

  const mode = action ?? repo.config.get("replay.refaction") ?? "update";
  if (mode !== "update" && mode !== "print") throw fatal(`invalid ${action === null ? "replay.refAction" : "--ref-action"} value: '${mode}'`);
  const q = new RevisionQuery(repo, {
    diff: new DiffOptions(repo),
    unknown: (rest, i) => {
      ctx.error(`unrecognized argument: ${rest[i]}`);
      throw new ExitError(128);
    },
  });
  q.parse(args);
  if (q.excludePromisor) {
    ctx.error("unrecognized argument: --exclude-promisor-objects");
    throw new ExitError(128);
  }
  // Commits are undone starting with the newest.
  const oldestFirst = !given.revert;
  if (oldestFirst && q.log.graph) throw fatal("options '--graph' and '--reverse' cannot be used together");
  const forced = (field: string): void => ctx.warning(`some rev walking options will be overridden as '${field}' bit in 'struct rev_info' will be forced`);
  if (q.settings.reverse) forced("reverse");
  if (q.settings.sort !== "none" && q.settings.sort !== "topo") forced("sort_order");
  q.settings.reverse = oldestFirst;
  q.settings.sort = "topo";

  if (!q.include.length) throw fatal("need some commits to replay");
  const option = given.advance ? "--advance" : "--revert";
  const goal = given.onto ? null : target(repo, base, option);
  const start = goal ? goal.oid : ontoCommit(repo, base);
  if (goal && q.include.length > 1) throw fatal(`'${option}' cannot be used with multiple revision ranges because the ordering would be ill-defined`);
  const tips = namedBranches(repo, q.include.map((i) => i.name));
  if (!goal && tips.size > 1 && (given.ref || linear)) {
    ctx.error(linear ? "'--linearize' cannot be used with multiple branches" : "'--ref' cannot be used with multiple revision ranges");
    throw new ExitError(128);
  }

  if (ref !== null && !((ref as BStr).startsWith("refs/") && isValidRefName(ref))) {
    ctx.error(`'${ref}' is not a valid refname`);
    throw new ExitError(128);
  }

  const names = new Decorations(repo, () => ({ include: [], exclude: [], softExclude: [] }), true);
  const headRef = repo.headRef();
  const updates: Update[] = [];
  const run = new Replay(repo, start, { revert: given.revert, linear });
  for (const { oid, shown } of q.walk()) {
    const outcome = run.add(oid, shown);
    if (outcome === "merge") throw fatal("replaying merge commits is not supported yet!");
    if (outcome !== "done") return 1;
    if (goal || given.ref) continue;
    for (const d of names.get(oid)) {
      if (d.kind !== "branch" && (d.kind !== "HEAD" || headRef !== null)) continue;
      if (contained || tips.has(d.name)) updates.push({ ref: d.name, from: oid, to: run.made.get(oid)! });
    }
  }
  if (ref !== null) updates.push({ ref, from: repo.refs.oid(ref) ?? repo.algo.nullOid, to: run.tip });
  else if (goal) updates.push({ ref: goal.ref, from: goal.oid, to: run.tip });

  if (mode === "print") {
    for (const u of updates) ctx.out(`update ${u.ref} ${u.to} ${u.from}\n`);
    return 0;
  }
  const message = `replay ${given.onto ? `--onto ${start}` : `${option} ${base}`}`;
  try {
    const t = repo.refs.transaction();
    for (const u of updates) t.update(u.ref, u.to, u.from, { message });
    t.commit();
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.error(`failed to commit ref transaction: ${e.message}`);
    return 128;
  }
  return 0;
}
