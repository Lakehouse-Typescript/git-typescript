import { splitTagSignature } from "../commit/signature.js";
import { createCommit } from "../commit/create.js";
import { parseTag } from "../objects/commit.js";
import { isOid, type Oid } from "../objects/hash.js";
import { encodeTree, MODE_FILE } from "../objects/tree.js";
import { isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { RevisionQuery } from "../revision/rev-list.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Rewriter } from "./rewriter.js";

/** The refs among the revisions to rewrite, with the commits they hold. Excluded ones stay as they are. */
export function refsToRewrite(repo: Repository, query: RevisionQuery): Map<BStr, Oid> {
  const out = new Map<BStr, Oid>();
  for (const it of query.include) {
    if (it.ref === undefined && it.implied) continue;
    const ref = revisions(repo).findRef(it.ref ?? it.name)?.ref;
    const commit = ref === undefined ? null : repo.peelTo(it.oid, "commit");
    if (commit !== null) out.set(ref!, commit);
  }
  return out;
}

/** Point the refs at the new commits and keep the old ones below `backup`. */
export function moveRefs(repo: Repository, refs: Map<BStr, Oid>, rewriter: Rewriter, o: { backup: BStr; tags: boolean }): void {
  const { ctx } = repo;
  for (const [ref, old] of refs) {
    const now = rewriter.map.get(old) ?? [old];
    if (now.length === 1 && now[0] === old) {
      ctx.err(`WARNING: Ref '${ref}' is unchanged\n`);
      continue;
    }
    if (now.length > 1) throw fatal(`Could not rewrite ${ref}: there are ${now.length} commits in place of ${old}`);
    ctx.out(`Ref '${ref}' was ${now.length ? "rewritten" : "deleted"}\n`);
    const held = repo.refs.oid(ref);
    if (held !== null && repo.odb.typeOf(held) === "tag") {
      if (!o.tags) ctx.err("WARNING: You said to rewrite tagged commits, but not the corresponding tag.\nWARNING: Perhaps use '--tag-name-filter cat' to rewrite the tag.\n");
    } else if (now.length) repo.refs.update(ref, now[0]!, old, { message: "filter-branch: rewrite" });
    else repo.refs.delete(ref, old, { message: "filter-branch: delete" });
    repo.refs.update(o.backup + ref, old, undefined, { message: "filter-branch: backup" });
  }
}

/** Give tags of rewritten commits the names that `rename` finds for them. */
export function moveTags(repo: Repository, rewriter: Rewriter, rename: (name: BStr) => BStr): void {
  for (const r of repo.refs.list("refs/tags/")) {
    if (r.oid === null) continue;
    const old = repo.peelTo(r.oid, "commit");
    const now = old === null ? undefined : rewriter.map.get(old);
    if (now === undefined) continue;
    const name = r.name.slice(10);
    if (now.length !== 1) {
      repo.ctx.warning(`tag ${name} stays: there are ${now.length} commits in place of ${old}`);
      continue;
    }
    const other = rename(name);
    repo.ctx.out(`${name} -> ${other} (${old} -> ${now[0]})\n`);
    if (!isValidRefName(`refs/tags/${other}`)) throw fatal(`'${other}' is not a valid tag name.`, "REF_INVALID");
    const target = repo.odb.typeOf(r.oid) === "tag" ? copyTag(repo, r.oid, now[0]!, other) : now[0]!;
    repo.refs.update(`refs/tags/${other}`, target);
  }
}

/** The same tag for another commit, without its signature. */
function copyTag(repo: Repository, oid: Oid, commit: Oid, name: BStr): Oid {
  const text = splitTagSignature(bin(repo.odb.read(oid, "tag").data)).payload;
  const { tagger, message } = parseTag(unbin(text), oid);
  return repo.odb.write("tag", unbin(`object ${commit}\ntype commit\ntag ${name}\n${tagger === null ? "" : `tagger ${tagger}\n`}\n${message}`));
}

const STATE = "filter.map";

/** What earlier runs did, kept in a file on a branch: "old:new" per line, more than one for several, "old:" for none. */
export class SavedState {
  readonly ref: BStr;
  private readonly tip: Oid | null;

  constructor(
    private readonly repo: Repository,
    private readonly name: BStr,
  ) {
    const found = revisions(repo).findRef(name);
    this.ref = found?.ref ?? (name.startsWith("refs/") ? name : `refs/heads/${name}`);
    this.tip = found?.oid ?? null;
    if (!isValidRefName(this.ref)) throw fatal(`'${name}' is not a valid branch name`, "REF_INVALID");
  }

  load(rewriter: Rewriter): void {
    const { repo, name, tip } = this;
    if (tip === null) {
      repo.ctx.err(`Branch ${name} does not exist. Will create\n`);
      return;
    }
    repo.ctx.err(`Populating map from ${name} (${tip})\n`);
    const file = repo.treeEntry(tip, STATE);
    const known = new Map<Oid, Oid[]>();
    for (const line of file ? bin(repo.blob(file.oid)).split("\n").slice(0, -1) : [""]) {
      const [old, now, ...rest] = line.split(":");
      if (rest.length || now === undefined || !isOid(old!, repo.algo) || (now !== "" && !isOid(now, repo.algo))) throw fatal(`Unable to load state from ${name}:${STATE}`);
      known.set(old!, [...(known.get(old!) ?? []), ...(now === "" ? [] : [now])]);
    }
    for (const [old, now] of known) rewriter.record(old, now);
  }

  save(rewriter: Rewriter): void {
    const { repo, name, ref, tip } = this;
    repo.ctx.err(`Saving rewrite state to ${name}\n`);
    const lines = [...rewriter.map].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([old, now]) => (now.length ? now : [""]).map((n) => `${old}:${n}\n`));
    const oid = repo.odb.write("blob", unbin(lines.join("")));
    const tree = repo.odb.write("tree", encodeTree([{ mode: MODE_FILE, name: STATE, oid }]));
    const commit = createCommit(repo, { tree, parents: tip === null ? [] : [tip], message: "Sync\n", sign: false });
    repo.refs.update(ref, commit, tip, { message: "filter-branch: save state" });
  }
}
