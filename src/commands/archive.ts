import { ARCHIVE_USAGE } from "../archive/arguments.js";
import { archiveFormats, formatOfFile } from "../archive/format.js";
import { fetchArchive, serveArchive, writeForClient } from "../archive/remote.js";
import { commitOfTar } from "../archive/tar.js";
import { writeArchive } from "../archive/write.js";
import type { Invocation } from "../cli/command.js";
import { isCompletionRequest, isUsageRequest, Options } from "../cli/options.js";
import { protectedConfig } from "../setup.js";
import { openTransport, using } from "../transport/transport.js";
import { Remotes } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";
import { FdOutput, type Output } from "../util/io.js";

export async function archive(c: Invocation): Promise<number> {
  const { ctx } = c;
  let output: BStr | null = null;
  let elsewhere: BStr | null = null;
  let program: BStr = "git-upload-archive";
  const o = new Options(ctx, ARCHIVE_USAGE);
  o.str("o,output", "file", "write the archive to this file", (v) => (output = v || null));
  o.str("remote", "repo", "retrieve the archive from remote repository <repo>", (v) => (elsewhere = v));
  o.str("exec", "command", "path to the remote git-upload-archive command", (v) => (program = v ?? "git-upload-archive"));
  // A lone question about the options is for these few; -h is answered in full further on.
  let args = o.parse(c.args, { keepUnknown: true, keepDashDash: true, noHelp: !isCompletionRequest(c.args) });
  const config = c.maybeRepo?.config ?? protectedConfig(ctx);
  if (output === null) return run(ctx.stdout);
  const fd = create(output);
  const file = new FdOutput(ctx.fs, fd, false);
  // The name says what kind of file it should be, unless an option does.
  const format = formatOfFile(archiveFormats(config), output);
  if (format) args = [`--format=${format.name}`, ...args];
  const status = await run(file);
  file.flush();
  ctx.fs.close(fd);
  return status;

  function create(name: BStr): number {
    try {
      return ctx.fs.open(ctx.abs(name), "w");
    } catch (e) {
      throw fatal(`could not open '${name}' for writing: ${strerror(e)}`);
    }
  }

  async function run(out: Output): Promise<number> {
    if (elsewhere !== null) {
      const remote = new Remotes(ctx, config, c.maybeRepo).get(elsewhere);
      if (!remote) throw fatal(`no URL configured for '${elsewhere}'`);
      const url = remote.urls[0]!;
      const t = openTransport({ ctx, config, repo: c.maybeRepo }, remote, url, { who: "git", uploadArchive: program });
      return using(t, async () => fetchArchive(ctx, config, await t.openArchiver(), { args, out, masked: t.masked }));
    }
    await writeArchive({ ctx, config, repo: () => c.repo, remote: false, out }, args);
    return 0;
  }
}

/** For commands without options: shows the usage when asked to, or when the number of arguments is wrong. */
function checkUsage(c: Invocation, usage: BStr, count: number): void {
  const asked = isUsageRequest(c.args);
  if (!asked && c.args.length === count) return;
  (asked ? c.ctx.stdout : c.ctx.stderr).write(`usage: ${usage}\n`);
  throw new ExitError(asked ? 0 : 129);
}
const UPLOAD_USAGE = "git upload-archive <repository>";

export async function uploadArchive(c: Invocation): Promise<void> {
  if (isUsageRequest(c.args)) checkUsage(c, UPLOAD_USAGE, 1);
  await serveArchive(c.ctx, c.args);
}

export async function uploadArchiveWriter(c: Invocation): Promise<void> {
  checkUsage(c, UPLOAD_USAGE, 1);
  await writeForClient(c.ctx, c.args[0]!);
}

export function getTarCommitId(c: Invocation): void {
  const { ctx } = c;
  checkUsage(c, "git get-tar-commit-id", 0);
  const start = ctx.stdin.read(1024);
  if (start.length < 1024) throw fatal("git get-tar-commit-id: EOF before reading tar header: No such file or directory");
  const commit = commitOfTar(start);
  if (commit === null) throw new ExitError(1);
  ctx.out(`${commit}\n`);
}
