import type { Invocation } from "../cli/command.js";
import type { Repository } from "../repository.js";
import { filterText, parseFilter } from "../revision/filter.js";
import { inputSource } from "../server/wire.js";
import { StdioChannel } from "../transport/channel.js";
import { preferredVersion } from "../transport/connect.js";
import { fetchPack as run, sought, type FetchPackOptions, type Sought } from "../transport/fetch-pack.js";
import { listRemoteRefs } from "../transport/ls-refs.js";
import { describeAddress, openSession, type Session } from "../transport/native.js";
import { PacketReader, PacketTrace } from "../transport/pktline.js";
import { readGreeting } from "../transport/remote-refs.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";

const USAGE =
  "usage: git fetch-pack [--all] [--stdin] [--quiet | -q] [--keep | -k] [--thin] [--include-tag] [--upload-pack=<git-upload-pack>] [--depth=<n>] [--no-progress] [--diag-url] [-v] [<host>:]<directory> [<refs>...]\n";

export async function fetchPack(c: Invocation & { repo: Repository }): Promise<number> {
  const { ctx, repo } = c;
  const { config } = repo;
  const o: FetchPackOptions = { who: "fetch-pack", progress: true };
  const not: BStr[] = [];
  let program = "git-upload-pack";
  let all = false;
  let fromStdin = false;
  let stateless = false;
  let diagnose = false;
  const usage = (): Error => {
    ctx.err(USAGE);
    return new ExitError(129);
  };
  let i = 0;
  for (; i < c.args.length && c.args[i]!.startsWith("-"); i++) {
    const a = c.args[i]!;
    const eq = a.indexOf("=");
    const value = eq < 0 ? "" : a.slice(eq + 1);
    switch (eq < 0 ? a : a.slice(0, eq + 1)) {
      case "--upload-pack=":
      case "--exec=": program = value; break;
      case "--quiet":
      case "-q": o.quiet = true; break;
      case "--keep":
      case "-k":
        o.lock = o.keep;
        o.keep = true;
        break;
      case "--thin": o.thin = true; break;
      case "--include-tag": o.includeTag = true; break;
      case "--all": all = true; break;
      case "--stdin": fromStdin = true; break;
      case "--diag-url": diagnose = true; break;
      case "-v": o.verbose = true; break;
      case "--depth=": o.depth = parseInt(value, 10) || 0; break;
      case "--shallow-since=": o.since = value; break;
      case "--shallow-exclude=": not.push(value); break;
      case "--deepen-relative": o.deepenRelative = true; break;
      case "--no-progress": o.progress = false; break;
      case "--stateless-rpc": stateless = true; break;
      case "--lock-pack": o.lock = true; break;
      case "--check-self-contained-and-connected": o.selfContained = true; break;
      case "--cloning": o.cloning = true; break;
      case "--update-shallow": o.updateShallow = true; break;
      case "--from-promisor": o.promisor = true; break;
      case "--refetch": o.refetch = true; break;
      case "--filter=": o.filter = filterText(parseFilter(value)); break;
      case "--no-filter": o.filter = undefined; break;
      default: throw usage();
    }
  }
  o.not = not;
  const url = c.args[i++];
  if (url === undefined) throw usage();
  const list = c.args.slice(i).map((a) => wanted(a, repo));
  if (fromStdin) list.push(...(await readWanted(c, stateless)));

  if (diagnose) {
    ctx.out(describeAddress(url));
    return 0;
  }
  let session: Session;
  if (stateless) {
    const channel = new StdioChannel(ctx, new PacketTrace(ctx, o.who));
    session = { channel, greeting: await readGreeting(channel.reader) };
  } else session = await openSession(ctx, url, { config, service: "git-upload-pack", program, version: preferredVersion(ctx, config), verbose: !!o.verbose, who: o.who });
  const { channel, greeting } = session;
  const refs = await listRemoteRefs(repo, channel, greeting);
  const seen = new Set<BStr>();
  const asked = list.filter((s) => {
    const key = `${s.exact} ${s.name}`;
    return seen.has(key) ? false : !!seen.add(key);
  });
  const got = await run(repo, channel, greeting, { refs, sought: asked, all: all || !list.length }, o);
  for (const p of got.packs) ctx.out(o.lock ? (p.kept ? `lock ${p.base}.keep\n` : "") : `${p.kept ? "keep" : "pack"}\t${p.checksum}\n`);
  if (got.failed) return 1;
  if (o.selfContained && got.connected) ctx.out("connectivity-ok\n");
  const status = await channel.close();
  for (const r of got.refs) ctx.out(`${r.oid} ${r.name}\n`);
  let ok = status === 0;
  for (const s of asked) {
    if (s.status === "found") continue;
    ok = false;
    if (s.status === "missing") ctx.error(`no such remote ref ${s.name}`);
    if (s.status === "unadvertised") ctx.error(`Server does not allow request for unadvertised object ${s.name}`);
  }
  return ok ? 0 : 1;
}

/** An object id, a ref name, or both. */
function wanted(a: BStr, repo: Repository): Sought {
  const n = repo.algo.hexsz;
  const id = a.slice(0, n);
  if (id.length < n || !/^[0-9a-f]+$/i.test(id)) return sought(a, repo.algo.nullOid);
  if (a.length === n) return sought(a, id.toLowerCase(), true);
  if (a[n] === " ") return sought(a.slice(n + 1), id.toLowerCase());
  return sought(a, repo.algo.nullOid);
}

async function readWanted(c: Invocation & { repo: Repository }, packets: boolean): Promise<Sought[]> {
  const { ctx, repo } = c;
  if (!packets) {
    const lines = bin(ctx.stdin.readAll()).split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines.map((l) => wanted(l, repo));
  }
  const reader = new PacketReader(inputSource(ctx.stdin), new PacketTrace(ctx, "fetch-pack"));
  const out: Sought[] = [];
  for (;;) {
    const l = await reader.line();
    if (l.text === null) return out;
    out.push(wanted(l.text, repo));
  }
}
