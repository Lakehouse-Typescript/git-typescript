import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { FsckOptions } from "../objects/fsck.js";
import { hashAlgo, SHA1, type HashAlgo } from "../objects/hash.js";
import { PackIndexer, type IndexOptions } from "../packs/receive.js";
import { parseHeaderOption } from "../packs/entry.js";
import { indexExisting, verifyPackFile } from "../packs/verify.js";
import type { IndexStyle } from "../packs/index-file.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { Progress } from "../util/progress.js";

const USAGE = `usage: git index-pack [-v] [-o <index-file>] [--keep | --keep=<msg>] [--[no-]rev-index] [--verify] [--strict[=<msg-id>=<severity>...]] [--fsck-objects[=<msg-id>=<severity>...]] (<pack-file> | --stdin [--fix-thin] [<pack-file>])\n`;

export function indexPack(c: Invocation): number {
  const { ctx, maybeRepo } = c;
  const usage = (): ExitError => {
    ctx.err(USAGE);
    return new ExitError(129);
  };
  if (isUsageRequest(c.args)) {
    ctx.out(USAGE);
    return 0;
  }
  const config = maybeRepo?.config ?? null;
  let packName: BStr | null = null;
  let indexName: BStr | null = null;
  let stdin = false;
  let verbose = false;
  let title: BStr | null = null;
  let verify = false;
  let stat = false;
  let statOnly = false;
  let algo: HashAlgo | null = null;
  let explicitAlgo = false;
  let style: IndexStyle | undefined;
  let connected = false;
  let reportEnd = false;
  let strict = false;
  const fsck = new FsckOptions();
  const o: IndexOptions = {};
  const version = config?.int("pack.indexversion") ?? null;
  if (version !== null && (version > 2 || version < 0)) throw fatal(`bad pack.indexVersion=${version >>> 0}`);
  if (version === 1) style = { version: 1, bigFrom: 0x80000000 };
  const checks = (rest: BStr): void => {
    o.fsck = fsck;
    fsck.strict = true;
    if (rest !== "") {
      fsck.setMany(rest.slice(1), (path) => {
        fsck.loadSkipFile(ctx.fs, ctx.abs(path), path, maybeRepo?.algo ?? SHA1);
      });
    }
  };
  const opt = (a: BStr, name: string): BStr | null => (a === name ? "" : a.startsWith(name + "=") ? a.slice(name.length) : null);
  for (let i = 0; i < c.args.length; i++) {
    const a = c.args[i]!;
    if (a[0] !== "-") {
      if (packName !== null) throw usage();
      packName = a;
      continue;
    }
    let v: BStr | null;
    if (a === "--stdin") stdin = true;
    else if (a === "--fix-thin") o.fixThin = true;
    else if ((v = opt(a, "--strict")) !== null) {
      strict = true;
      checks(v);
    } else if ((v = opt(a, "--fsck-objects")) !== null) checks(v);
    else if (a === "--check-self-contained-and-connected") strict = connected = true;
    else if (a === "--verify") verify = true;
    else if (a === "--verify-stat") verify = stat = true;
    else if (a === "--verify-stat-only") verify = stat = statOnly = true;
    else if ((v = opt(a, "--keep")) !== null) o.keep = v.slice(1);
    else if ((v = opt(a, "--promisor")) !== null) o.promisor = v.slice(1);
    else if (a.startsWith("--threads=")) {
      if (!/^\d+$/.test(a.slice(10))) throw usage();
    } else if (a.startsWith("--pack_header=")) {
      o.header = parseHeaderOption(a.slice(14)) ?? undefined;
      if (!o.header) throw fatal(`bad --pack_header: ${a.slice(14)}`);
    } else if (a === "--report-end-of-input") reportEnd = true;
    else if (a === "-v") verbose = true;
    else if (a === "--progress-title") {
      if (title !== null || i + 1 >= c.args.length) throw usage();
      title = c.args[++i]!;
    } else if (a === "-o") {
      if (indexName !== null || i + 1 >= c.args.length) throw usage();
      indexName = c.args[++i]!;
    } else if (a.startsWith("--index-version=")) {
      const m = /^(\d+)(?:,(0[xX][0-9a-fA-F]+|\d+))?$/.exec(a.slice(16));
      if (!m || Number(m[1]) > 2 || Number(m[2] ?? 0) >= 0x80000000) throw fatal(`bad ${a}`);
      style = { version: m[1] === "1" ? 1 : 2, bigFrom: m[2] ? Number(m[2]) : 0x80000000 };
    } else if (a.startsWith("--max-input-size=")) o.maxSize = parseInt(a.slice(17), 10) || 0;
    else if (a.startsWith("--object-format=")) {
      algo = hashAlgo(a.slice(16));
      if (!algo) throw fatal(`unknown hash algorithm '${a.slice(16)}'`);
      explicitAlgo = true;
    } else if (a === "--rev-index") o.reverse = true;
    else if (a === "--no-rev-index") o.reverse = false;
    else throw usage();
  }
  if (packName === null && !stdin) throw usage();
  if (o.fixThin && !stdin) throw fatal("the option '--fix-thin' requires '--stdin'");
  if (o.promisor !== undefined && packName !== null) throw fatal("--promisor cannot be used with a pack name");
  if (stdin && !maybeRepo) throw fatal("--stdin requires a git repository");
  if (stdin && explicitAlgo) throw fatal("options '--object-format' and '--stdin' cannot be used together");
  if (packName !== null && !packName.endsWith(".pack")) throw fatal(`packfile name '${packName}' does not end with '.pack'`);
  if (indexName !== null && !indexName.endsWith(".idx") && (verify || o.reverse !== false)) {
    throw fatal(`packfile name '${indexName}' does not end with '.idx'`);
  }
  algo ??= maybeRepo?.algo ?? SHA1;
  o.index = style;
  o.links = strict;
  o.bigFileThreshold = config?.int("core.bigfilethreshold") ?? undefined;
  const place = { ctx, repo: maybeRepo };

  if (verify) {
    verifyPackFile(place, algo, ctx.abs(packName!), packName!, { stat, statOnly, reverse: o.reverse });
    return 0;
  }

  const bars: { stage: string; bar: Progress }[] = [];
  if (verbose) {
    const first = title ?? (stdin ? "Receiving objects" : "Indexing objects");
    o.onProgress = (stage, done, total, bytes) => {
      let last = bars[bars.length - 1];
      if (last?.stage !== stage) {
        last?.bar.stop();
        last = { stage, bar: new Progress(ctx, stage === "Receiving" ? first : "Resolving deltas", total) };
        bars.push(last);
      }
      if (done > 0 || stage !== "Receiving") last.bar.update(done, stdin && bytes > 0 ? bytes : undefined);
      if (done === total) last.bar.stop();
    };
  }

  let x: PackIndexer;
  if (stdin) {
    if (packName !== null && ctx.fs.lstat(ctx.abs(packName))) throw fatal(`unable to create '${packName}': File exists`);
    x = new PackIndexer(place, algo, o);
    try {
      while (!x.stream.done) {
        const b = ctx.stdin.readSome();
        if (b.length === 0) break;
        x.push(b);
      }
      if (reportEnd && x.stream.done) {
        ctx.stderr.write("\0");
        ctx.stderr.flush();
      }
      x.complete();
    } catch (e) {
      x.abort();
      throw e;
    }
  } else {
    x = indexExisting(place, algo, ctx.abs(packName!), packName!, o);
  }
  if (x.completed > 0 && verbose) ctx.err(`completed with ${x.completed} local object${x.completed === 1 ? "" : "s"}\n`);
  const base = packName === null ? undefined : ctx.abs(packName).slice(0, -5);
  const done = x.install(base, { index: indexName === null ? undefined : ctx.abs(indexName) });
  if (!stdin) ctx.out(x.packChecksum + "\n");
  else {
    ctx.out(`${done.kept ? "keep" : "pack"}\t${x.packChecksum}\n`);
    // Whatever came along behind the pack belongs to the caller.
    ctx.stdout.write(x.stream.rest);
  }
  if (!maybeRepo && x.fsck?.hasQueued()) throw fatal("cannot perform queued object checks outside of a repository");
  if (!strict && x.fsck) for (const oid of x.missingModules()) ctx.out(oid + "\n");
  if (!x.lateChecks()) throw fatal("fsck error in pack objects");
  return connected && x.foreign > 0 ? 1 : 0;
}
