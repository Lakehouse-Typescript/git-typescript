import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { HttpClient, HttpFailure } from "../http/client.js";
import { Download } from "../http/pack-download.js";
import { ObjectWalker } from "../http/walker.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { transportAllowed } from "../transport/allow.js";

const USAGE = "usage: git http-fetch [-c] [-t] [-a] [-v] [--recover] [-w ref] [--stdin | --packfile=hash | commit-id] url\n";
const FAILED = 255;

export async function httpFetch(c: Invocation): Promise<number> {
  const { ctx } = c;
  let verbose = false;
  let recover = false;
  let fromStdin = false;
  let ref: BStr | null = null;
  let pack: BStr | null = null;
  const program: BStr[] = [];
  const usage = (): Error => {
    ctx.err(USAGE);
    return new ExitError(129);
  };
  if (isUsageRequest(c.args)) throw usage();
  const repo = c.maybeRepo;
  if (!repo) throw fatal("not a git repository", "NOT_A_REPOSITORY");
  let i = 0;
  for (; i < c.args.length && c.args[i]!.startsWith("-"); i++) {
    const a = c.args[i]!;
    if (a === "-c" || a === "-t" || a === "-a") continue;
    if (a === "-v") verbose = true;
    else if (a === "-w" && i + 1 < c.args.length) ref = c.args[++i]!;
    else if (a === "--recover") recover = true;
    else if (a === "--stdin") fromStdin = true;
    else if (a.startsWith("--packfile=")) {
      pack = a.slice(11);
      if (!new RegExp(`^[0-9a-fA-F]{${repo.algo.hexsz}}$`).test(pack)) throw fatal(`argument to --packfile must be a valid hash (got '${pack}')`, "INVALID_ARGUMENT");
    } else if (a.startsWith("--index-pack-arg=")) program.push(a.slice(17));
  }
  const rest = c.args.slice(i);
  if (rest.length !== (fromStdin || pack !== null ? 1 : 2)) throw usage();
  const url = rest[rest.length - 1]!;
  if (pack !== null) {
    if (!program.length) throw fatal("the option '--packfile' requires '--index-pack-arg'", "INVALID_ARGUMENT");
    return fetchPack(repo, url, pack.toLowerCase(), program);
  }
  if (program.length) throw fatal("the option '--index-pack-arg' requires '--packfile'", "INVALID_ARGUMENT");
  const wanted = fromStdin ? readList(bin(ctx.stdin.readAll())) : [{ id: rest[0]!, ref }];
  return fetchObjects(repo, url.endsWith("/") ? url : `${url}/`, wanted, { verbose, recover });
}

interface Wanted {
  /** An object id, or the path of a ref on the server. */
  id: BStr;
  /** Name below refs/ to store it at. */
  ref: BStr | null;
}

function readList(text: BStr): Wanted[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => {
    const tab = l.indexOf("\t");
    return tab < 0 ? { id: l, ref: null } : { id: l.slice(0, tab), ref: l.slice(tab + 1) };
  });
}

function clientFor(repo: Repository, url: BStr): HttpClient {
  const { ctx, config } = repo;
  return new HttpClient(ctx, config, url, { allowed: (scheme) => transportAllowed(ctx, config, scheme, false) });
}

async function fetchObjects(repo: Repository, url: BStr, wanted: readonly Wanted[], o: { verbose: boolean; recover: boolean }): Promise<number> {
  const { ctx } = repo;
  const client = clientFor(repo, url);
  const walker = new ObjectWalker(repo, client, url, o);
  try {
    const oids: Oid[] = [];
    for (const { id } of wanted) {
      const oid = id.length === repo.algo.hexsz && /^[0-9a-fA-F]*$/.test(id) ? id.toLowerCase() : await walker.readRef(id);
      if (oid === null) {
        ctx.error(`Could not interpret response from server '${id}' as something to pull`);
        return FAILED;
      }
      oids.push(oid);
    }
    if (!(await walker.fetch(oids))) return FAILED;
    const refs = repo.refs.transaction();
    try {
      wanted.forEach(({ ref }, i) => {
        if (ref !== null) refs.update(`refs/${ref}`, oids[i]!, undefined, { message: `fetch from ${url}` });
      });
      refs.commit();
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.error(e.message);
      return FAILED;
    }
    return 0;
  } finally {
    client.close();
  }
}

/** Download one pack and hand it to a git command. */
async function fetchPack(repo: Repository, url: BStr, name: Oid, program: readonly BStr[]): Promise<number> {
  const { ctx, odb } = repo;
  const client = clientFor(repo, url);
  let file: Download;
  try {
    file = await Download.start(ctx, client, url, `${odb.dir}/pack/pack-${name}.pack.temp`);
  } catch (e) {
    if (!(e instanceof HttpFailure)) throw e;
    const [, scheme = "", host = ""] = /^([^:]*):\/\/(?:[^/@]*@)?([^/:]*)/.exec(url) ?? [];
    const what = ctx.envBool("GIT_TRACE_REDACT", true) ? `failed to get '${scheme}' url from '${host}' (full URL redacted due to GIT_TRACE_REDACT setting)` : `unable to get pack file '${url}'`;
    throw fatal(`${what}\n${e.message}`, "REMOTE_ERROR");
  } finally {
    client.close();
  }
  ctx.stdout.flush();
  const { status } = ctx.run(["git", ...program], { cwd: repo.top, stdin: { fd: file.fd }, stdout: "inherit", stderr: "inherit" });
  file.discard();
  if (status !== 0) throw fatal("finish_http_pack_request gave result -1", "REMOTE_ERROR");
  return 0;
}
