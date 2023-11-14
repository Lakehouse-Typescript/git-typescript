import { parseTag, splitMessage } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import { splitIdent } from "../ident.js";
import type { Repository } from "../repository.js";
import { filterText } from "../revision/filter.js";
import { revisions } from "../revision/parse.js";
import type { RevisionItem } from "../revision/ranges.js";
import type { RevisionQuery } from "../revision/rev-list.js";
import { runPackObjects } from "../transport/pack-io.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { LockFile } from "../util/lock.js";

export interface CreateBundleOptions {
  /** The oldest that can hold what is asked for when null. */
  version?: number | null;
  progress?: boolean;
}

/** Write the refs that `query` names, and the objects it selects, to a file, or standard output for "-". */
export async function createBundle(repo: Repository, file: BStr, query: RevisionQuery, o: CreateBundleOptions = {}): Promise<void> {
  const { ctx, algo } = repo;
  const least = algo.name !== "sha1" || query.objectFilter ? 3 : 2;
  const version = o.version ?? least;
  if (version < 2 || version > 3) throw fatal(`unsupported bundle version ${version}`, "UNSUPPORTED");
  if (version < least) throw fatal(`cannot write bundle version ${version} with algorithm ${algo.name}`, "UNSUPPORTED");
  const { needs, refs, tips } = choose(repo, query);
  if (!refs.length) throw fatal("Refusing to create empty bundle.", "INVALID_ARGUMENT");
  const filter = query.objectFilter && filterText(query.objectFilter);

  let head = `# v${version} git bundle\n`;
  if (version === 3) head += `@object-format=${algo.name}\n${filter ? `@filter=${filter}\n` : ""}`;
  for (const n of needs) head += `-${n.oid} ${n.subject}\n`;
  for (const r of refs) head += `${r.oid} ${r.name}\n`;

  const hidden = new Set([...needs.map((n) => n.oid), ...query.exclude.map((x) => x.oid)]);
  const input = [...hidden].map((x) => `^${x}\n`).join("") + tips.map((x) => `${x}\n`).join("");
  const args = ["pack-objects", "--revs", "--stdout", "--thin", "--delta-base-offset", o.progress ? "--all-progress" : "--quiet", ...(filter ? [`--filter=${filter}`] : [])];
  const lock = file === "-" ? null : LockFile.take(ctx, ctx.abs(file));
  try {
    const write = (data: Uint8Array | BStr): void => (lock ? lock.write(data) : ctx.stdout.write(data));
    write(`${head}\n`);
    const status = await runPackObjects(repo, args, input, {
      stdout: async (d) => write(d),
      stderr: async (d) => ctx.stderr.write(d),
    });
    if (status !== 0) throw new GitError("FATAL", "pack-objects died", { exitCode: 1 });
    try {
      lock?.commit();
    } catch (e) {
      if (e instanceof GitError) throw e;
      throw fatal(`cannot create '${file}': ${strerror(e)}`);
    }
  } finally {
    lock?.rollback();
  }
}

interface Choice {
  /** Commits outside of the bundle that those inside build on. */
  needs: { oid: Oid; subject: BStr }[];
  refs: { oid: Oid; name: BStr }[];
  /** Where the objects are found from, which can be more than the refs. */
  tips: Oid[];
}

function choose(repo: Repository, query: RevisionQuery): Choice {
  const out: Choice = { needs: [], refs: [], tips: [] };
  query.settings.boundary = true;
  const walk = query.machine();
  const shown = new Set<Oid>();
  for (const c of query.walk(walk)) {
    if (c.boundary) out.needs.push({ oid: c.oid, subject: splitMessage(repo.commit(c.oid).message).subject });
    else shown.add(c.oid);
  }
  const { since, until } = query.settings;
  const inPeriod = (time: number): boolean => (since === null || time >= since) && (until === null || time <= until);
  const wanted = (oid: Oid): boolean => {
    const type = repo.odb.typeOf(oid);
    return type === "tag" ? inPeriod(tagDate(repo, oid)) : type !== "commit" || !walk.entry(oid).hidden;
  };
  const hidden = new Set(query.exclude.map((x) => x.oid));
  const done = new Set<BStr>();
  for (const item of query.include) {
    if (!wanted(item.oid)) continue;
    out.tips.push(item.oid);
    const name = refName(repo, item);
    if (name === null || done.has(name) || hidden.has(item.oid)) continue;
    if (repo.odb.typeOf(item.oid) === "commit" && !shown.has(item.oid)) {
      if (!out.needs.some((n) => n.oid === item.oid)) repo.ctx.warning(`ref '${item.name}' is excluded by the rev-list options`);
      continue;
    }
    done.add(name);
    out.refs.push({ oid: item.oid, name });
  }
  return out;
}

function tagDate(repo: Repository, oid: Oid): number {
  const { tagger } = parseTag(repo.odb.read(oid, "tag").data, oid);
  return (tagger !== null && splitIdent(tagger)?.date?.time) || 0;
}

/** The ref that a revision was given by, null for those that are none. */
function refName(repo: Repository, item: RevisionItem): BStr | null {
  const { name } = item;
  if (name === "HEAD") return name;
  const hit = revisions(repo).findRef(name, { noDeref: name.startsWith("refs/") });
  return hit && hit.oid === item.oid ? hit.ref : null;
}
