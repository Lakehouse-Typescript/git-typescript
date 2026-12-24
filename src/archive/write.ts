import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import { concat, type BStr } from "../util/bytes.js";
import { fatal, isErrno } from "../util/errors.js";
import { PipeClosed, type Output } from "../util/io.js";
import { revisions } from "../revision/parse.js";
import { parseArchiveArguments, type ArchiveArguments } from "./arguments.js";
import { TreeFiles, type Subject } from "./files.js";
import { archiveFormats, OWN_GZIP, type ArchiveFormat, type ArchiveWriter } from "./format.js";
import { TarWriter } from "./tar.js";
import { ZipWriter } from "./zip.js";

export interface ArchiveJob {
  ctx: Context;
  config: Config;
  repo(): Repository;
  /** Somebody elsewhere asks for it. */
  remote: boolean;
  out: Output;
}

/** Make an archive, or list the formats, as the arguments say. */
export async function writeArchive(job: ArchiveJob, args: readonly BStr[]): Promise<void> {
  const { ctx, config, remote, out } = job;
  const a = parseArchiveArguments(ctx, args, remote);
  const formats = archiveFormats(config).filter((f) => f.remote || !remote);
  if (a.list) {
    for (const f of formats) out.write(`${f.name}\n`);
    return;
  }
  const name = a.format ?? "tar";
  const format = formats.find((f) => f.name === name);
  if (!format) throw fatal(`Unknown archive format '${name}'`);
  if (a.level >= 0 && (format.levels === null || a.level > format.levels)) throw fatal(`Argument not supported for format '${name}': -${a.level}`);
  const repo = job.repo();
  const subject = findSubject(repo, a.treeish, remote);
  const files = new TreeFiles(repo, subject, a.paths, a);
  const time = a.time ?? (subject.commit !== null ? repo.node(subject.commit).date : ctx.clock.now());
  if (format.name === "zip") {
    const writer = new ZipWriter((b) => out.write(b), ctx.platform.zlib, {
      level: a.level,
      time,
      zone: ctx.clock.offset(time),
      commit: subject.commit,
      isBinary: (path, start) => files.isBinary(path, start),
      warn: (m) => ctx.warning(m),
    });
    fill(ctx, writer, files, a);
    return;
  }
  const umask = config.get("tar.umask") === "user" ? ctx.platform.umask() : config.int("tar.umask", 0o002);
  const tar = (to: (b: Uint8Array) => void): void => fill(ctx, new TarWriter(to, { time, umask, commit: subject.commit }), files, a);
  if (format.filter === null) tar((b) => out.write(b));
  else if (format.filter === OWN_GZIP) gzip(ctx, out, a.level, tar);
  else await runFilter(ctx, out, format, a.level, tar);
}

function findSubject(repo: Repository, name: BStr, remote: boolean): Subject {
  const revs = revisions(repo);
  const ref = revs.findRef(name)?.ref ?? null;
  if (remote && !repo.config.bool("uploadarchive.allowunreachable", false)) {
    const colon = name.indexOf(":");
    const base = colon < 0 ? name : name.slice(0, colon);
    if (!revs.findRef(base)) throw fatal(`no such ref: ${base}`);
  }
  const oid = revs.find(name)?.oid;
  if (oid === undefined) throw fatal(`not a valid object name: ${name}`, "REVISION_NOT_FOUND");
  const tree = repo.peelTo(oid, "tree");
  if (tree === null) throw fatal(`not a tree object: ${oid}`);
  return { tree, commit: repo.peelTo(oid, "commit"), ref };
}

function fill(ctx: Context, writer: ArchiveWriter, files: TreeFiles, a: ArchiveArguments): void {
  writer.begin();
  files.each((e) => {
    if (a.verbose) ctx.err(`${e.path}\n`);
    writer.entry(e);
  });
  a.extra.forEach(({ path, source, mode, content }, i) => {
    // Long paths need a name for the record that carries them: files outside the tree are numbered.
    const oid = (i + 1).toString(16).padStart(16, "0").padEnd(40, "0");
    writer.entry({ path, source, mode, oid, body: content });
  });
  writer.end();
}

type Producer = (to: (b: Uint8Array) => void) => void;

/** How much is compressed in one go; what follows becomes another member of the file. */
const MEMBER = 64 << 20;

function gzip(ctx: Context, out: Output, level: number, produce: Producer): void {
  if (level > 9) throw fatal("deflateInit2: stream consistency error (no message)");
  let parts: Uint8Array[] = [];
  let size = 0;
  const flush = (): void => {
    out.write(ctx.platform.zlib.gzip(concat(parts), level));
    parts = [];
    size = 0;
  };
  produce((b) => {
    if (size >= MEMBER) flush();
    parts.push(b);
    size += b.length;
  });
  flush();
}

/** Send a tar archive through the user's program. */
async function runFilter(ctx: Context, out: Output, format: ArchiveFormat, level: number, produce: Producer): Promise<void> {
  const cmd = format.filter! + (level >= 0 ? ` -${level}` : "");
  const failed = (): Error => fatal(`'${cmd}' filter reported error`);
  if (format.filter === "") throw fatal("unable to start '' filter: No such file or directory");
  if (out.fd === null || !ctx.canSpawn) {
    const parts: Uint8Array[] = [];
    produce((b) => parts.push(b));
    const r = ctx.run([cmd], { shell: true, stdin: concat(parts), stdout: "pipe" });
    out.write(r.stdout);
    if (r.status !== 0) throw failed();
    return;
  }
  out.flush();
  ctx.stderr.flush();
  const t = ctx.traceChild([cmd], { shell: true });
  const pipe = ctx.platform.processes!.openPipe([cmd], { shell: true, cwd: ctx.cwd, env: ctx.env, stdout: { fd: out.fd }, ...(ctx.stderr.fd !== null ? { stderr: { fd: ctx.stderr.fd } } : {}) });
  let closed = false;
  try {
    produce((b) => pipe.write(b));
  } catch (e) {
    if (!isErrno(e, "EPIPE")) throw e;
    closed = true;
  }
  pipe.end();
  const status = await pipe.wait();
  t.exit(pipe.pid, status);
  if (status > 128) ctx.error(`${cmd} died of signal ${status - 128}`);
  if (status !== 0) throw failed();
  if (closed) throw new PipeClosed();
}
