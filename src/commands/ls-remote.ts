import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isNullOid } from "../objects/hash.js";
import { AtomScope, isField } from "../refs/atoms.js";
import { RefSort } from "../refs/filter.js";
import { refKind, RefItem } from "../refs/item.js";
import type { Repository } from "../repository.js";
import { protectedConfig } from "../setup.js";
import type { RemoteRef } from "../transport/remote-refs.js";
import { Remotes, remotesOf } from "../transport/remote.js";
import { openTransport, using } from "../transport/transport.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { versionCompare } from "../util/versioncmp.js";
import { wildmatch } from "../util/wildmatch.js";

const USAGE = [
  `git ls-remote [--branches] [--tags] [--refs] [--upload-pack=<exec>]
              [-q | --quiet] [--exit-code] [--get-url] [--sort=<key>]
              [--symref] [--show-object-format]
              [<repository> [<patterns>...]]`,
];

export async function lsRemote(c: Invocation): Promise<number> {
  const { ctx } = c;
  const repo = c.maybeRepo;
  const config = repo?.config ?? protectedConfig(ctx);
  const o = { quiet: false, uploadPack: null as BStr | null, tags: false, branches: false, refs: false, getUrl: false, exitCode: false, symref: false, format: false, server: [] as BStr[] };
  const sort: BStr[] = [];
  const [name = null, ...patterns] = new Options(ctx, USAGE)
    .bool("q,quiet", "do not print remote URL", (v) => (o.quiet = v))
    .str("upload-pack", "exec", "path of git-upload-pack on the remote host", (v) => (o.uploadPack = v))
    .str("exec", "exec", "path of git-upload-pack on the remote host", (v) => (o.uploadPack = v), { hidden: true })
    .bool("t,tags", "limit to tags", (v) => (o.tags = v))
    .bool("b,branches", "limit to branches", (v) => (o.branches = v))
    .bool("h,heads", "deprecated synonym for --branches", (v) => (o.branches = v), { hidden: true })
    .bool("refs", "do not show peeled tags", (v) => (o.refs = v))
    .bool("get-url", "take url.<base>.insteadOf into account", (v) => (o.getUrl = v))
    .str("sort", "key", "field name to sort on", (v) => (v === null ? (sort.length = 0) : sort.push(v)))
    .bool("exit-code", "exit with exit code 2 if no matching refs are found", (v) => (o.exitCode = v), { complete: "never" })
    .bool("symref", "show underlying ref in addition to the object pointed by it", (v) => (o.symref = v))
    .bool("show-object-format", "show the object format used by the remote repository", (v) => (o.format = v))
    .str("o,server-option", "server-specific", "option to transmit", (v) => (v === null ? (o.server = []) : o.server.push(v)))
    .parse(c.args, { stopAtNonOption: true });
  if (name === "") throw fatal("bad repository ''", "INVALID_ARGUMENT");
  const remote = (repo ? remotesOf(repo) : new Remotes(ctx, config, null)).get(name);
  if (!remote) throw fatal("No remote configured to list refs from.");
  const url = remote.urls[0]!;
  if (o.getUrl) {
    ctx.out(url + "\n");
    return 0;
  }
  const prefixes = [...(o.tags ? ["refs/tags/"] : []), ...(o.branches ? ["refs/heads/"] : [])];
  const t = openTransport({ ctx, config, repo }, remote, url, { who: "ls-remote", uploadPack: o.uploadPack ?? remote.uploadPack ?? undefined, serverOptions: o.server.length ? o.server : undefined });
  const { refs, algo } = await using(t, async () => ({ refs: await t.listRefs({ prefixes }), algo: t.algo }));
  if (name === null && !o.quiet) ctx.err(`From ${url}\n`);
  const order = sort.length ? (repo ? byAtoms(repo, sort) : byName(sort)) : null;
  if (o.format && algo) ctx.out(`object-format: ${algo.name}\n`);

  let lines = refs.filter((r) => r.pending || !isNullOid(r.oid)).flatMap((r): RemoteRef[] => (r.peeled ? [r, { name: `${r.name}^{}`, oid: r.peeled }] : [r]));
  if (o.refs) lines = lines.filter((r) => r.name.startsWith("refs/") && !r.name.endsWith("^{}"));
  if (prefixes.length) lines = lines.filter((r) => prefixes.some((p) => r.name.startsWith(p)));
  if (patterns.length) lines = lines.filter((r) => patterns.some((p) => wildmatch(`*/${p}`, `/${r.name}`)));
  if (order) lines = order(lines);
  for (const r of lines) {
    if (o.symref && r.target !== undefined) ctx.out(`ref: ${r.target}\t${r.name}\n`);
    ctx.out(`${r.oid}\t${r.name}\n`);
  }
  return o.exitCode && !lines.length ? 2 : 0;
}

type Order = (refs: RemoteRef[]) => RemoteRef[];

function byAtoms(repo: Repository, keys: readonly BStr[]): Order {
  const order = new RefSort(new AtomScope(repo), keys);
  return (refs) => {
    const known = new Map(refs.map((r) => [new RefItem(repo, r.name, r.oid, r.target ?? null, refKind(r.name)), r]));
    return order.sort([...known.keys()]).map((x) => known.get(x)!);
  };
}

/** Without a repository there is nothing but the names to go by. */
function byName(keys: readonly BStr[]): Order {
  const compare = keys.map((key) => {
    const m = /^(-?)((?:version|v):)?([^]*)$/.exec(key)!;
    const field = m[3]!;
    if (field !== "refname" && field !== "symref") {
      if (!isField(field)) throw fatal(`unknown field name: ${field}`, "INVALID_ARGUMENT");
      throw fatal(`not a git repository, but the field '${field}' requires access to object data`, "NOT_A_REPOSITORY");
    }
    const text = (r: RemoteRef): BStr => (field === "symref" ? (r.target ?? "") : r.name);
    const sign = m[1] === "-" ? -1 : 1;
    return (a: RemoteRef, b: RemoteRef): number => sign * (m[2] ? versionCompare(text(a), text(b)) : text(a) < text(b) ? -1 : Number(text(a) > text(b)));
  });
  compare.reverse();
  const names = (a: RemoteRef, b: RemoteRef): number => (a.name < b.name ? -1 : Number(a.name > b.name));
  return (refs) => refs.sort((a, b) => compare.reduce((n, f) => n || f(a, b), 0) || names(a, b));
}
