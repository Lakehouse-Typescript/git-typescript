import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import type { Oid } from "../objects/hash.js";
import type { Pack } from "../objects/pack.js";
import { neededPacks, sharedObjects, type PackContents } from "../packs/redundant.js";
import { trimBytes } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

const USAGE = "usage: git pack-redundant [--verbose] [--alt-odb] (--all | <pack-filename>...)\n";
const FAREWELL = `'git pack-redundant' will be removed soon.
If you need a replacement:

- Read https://git-scm.com/docs/BreakingChanges.html.

- Check what others on the mailing list suggest as a replacement:
  https://lore.kernel.org/git/?q=git%20pack-redundant

- Send an email to <git@vger.kernel.org> asking for help, only if
  suggestions by others do not work for you.

`;

function* oidsOf({ index }: Pack): Generator<Oid> {
  for (let i = 0; i < index.count; i++) yield index.oidAt(i);
}

export function packRedundant(c: Invocation): number {
  const { ctx } = c;
  if (isUsageRequest(c.args)) {
    ctx.out(USAGE);
    return 0;
  }
  let all = false;
  let verbose = false;
  let alternates = false;
  let anyway = false;
  let i = 0;
  for (; i < c.args.length; i++) {
    const a = c.args[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "--all") all = true;
    else if (a === "--verbose") verbose = true;
    else if (a === "--alt-odb") alternates = true;
    else if (a === "--i-still-use-this") anyway = true;
    else if (a.startsWith("-")) {
      ctx.err(USAGE);
      throw new ExitError(129);
    } else break;
  }
  if (!anyway) {
    ctx.err(FAREWELL);
    throw fatal("refusing to run without --i-still-use-this");
  }
  const { repo } = c;
  const packs = repo.odb.packs().map((pack): PackContents => ({ pack, left: new Set(oidsOf(pack)), all: new Set(oidsOf(pack)) }));
  const ours = packs.filter((p) => p.pack.local);
  const theirs = packs.filter((p) => !p.pack.local);
  let chosen = ours;
  if (!all) {
    chosen = c.args.slice(i).map((name) => {
      if (name.length < repo.algo.hexsz) throw fatal(`Bad pack filename: ${name}`);
      const p = ours.find((x) => repo.odb.shown(x.pack.packPath).includes(name));
      if (!p) throw fatal(`Filename ${name} not found in packed_git`);
      return p;
    });
  }
  chosen = [...new Set(chosen)].reverse();
  if (chosen.length === 0) throw fatal("Zero packs found!");
  const ignore = new Set<Oid>();
  if (!ctx.stdin.isTTY) {
    for (;;) {
      const l = ctx.stdin.readLine();
      if (l === null) break;
      const oid = trimBytes(l).toLowerCase();
      if (oid.length !== repo.algo.hexsz || !/^[0-9a-f]+$/.test(oid)) throw fatal(`Bad object ID on stdin: ${l}\n`);
      ignore.add(oid);
    }
  }
  for (const p of packs) for (const oid of ignore) p.left.delete(oid);
  const everything = new Set<Oid>();
  for (const p of packs) for (const oid of p.left) everything.add(oid);
  if (alternates) for (const p of theirs) for (const oid of p.left) for (const q of ours) q.left.delete(oid);
  const keep = neededPacks(chosen);
  const bytes = (list: readonly PackContents[]): number => list.reduce((n, { pack }) => n + pack.size + (ctx.fs.stat(pack.sidecar("idx"))?.size ?? 0), 0);
  if (verbose) {
    ctx.err(`There are ${theirs.length} packs available in alt-odbs.\n`);
    ctx.err("The smallest (bytewise) set of packs is:\n");
    for (const { pack } of keep) ctx.err(`\t${repo.odb.shown(pack.packPath)}\n`);
    ctx.err(`containing ${sharedObjects(keep)} duplicate objects with a total size of ${Math.floor(bytes(keep) / 1024)}kb.\n`);
    ctx.err(`A total of ${everything.size} unique objects were considered.\n`);
    ctx.err("Redundant packs (with indexes):\n");
  }
  const redundant = chosen.filter((p) => !keep.includes(p));
  for (const { pack } of redundant) ctx.out(`${repo.odb.shown(pack.sidecar("idx"))}\n${repo.odb.shown(pack.packPath)}\n`);
  if (verbose) ctx.err(`${Math.floor(bytes(redundant) / 1048576)}MB of redundant packs in total.\n`);
  return 0;
}
