import { shownName } from "./cli/filename.js";
import { ZipWriter } from "./archive/zip.js";
import type { Context } from "./context.js";
import type { DirEntry } from "./platform/types.js";
import type { Repository } from "./repository.js";
import { unbin, type BStr } from "./util/bytes.js";
import { fatal, isErrno, strerror } from "./util/errors.js";
import { isDirectory, mkdirs, readDirOrEmpty } from "./util/fsutil.js";
import { dirname } from "./util/paths.js";
import { versionText } from "./version.js";
import { isBinary } from "./worktree/convert.js";

export type DiagnosticsMode = "stats" | "all";

const byName = (a: DirEntry, b: DirEntry): number => (a.name < b.name ? -1 : 1);

/** Facts about the program, the system and the repository. */
function overview(ctx: Context, repo: Repository | null): BStr {
  let text = `Collecting diagnostic info\n\n${versionText(ctx, true)}`;
  if (repo) text += `Repository root: ${repo.top}\n`;
  const dir = repo?.top ?? ctx.cwd;
  const free = ctx.fs.freeSpace?.(dir);
  if (free !== undefined) text += `Available space on '${dir}': ${size(free)}\n`;
  return text;
}

function size(n: number): string {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let at = 0;
  for (; n >= 1024 && at < units.length - 1; at++) n /= 1024;
  return at === 0 ? `${n} bytes` : `${n.toFixed(2)} ${units[at]}`;
}

/** Name and size of every pack file, also of the stores we borrow from. */
function packs(repo: Repository): BStr {
  return repo.odb.directories().map((dir) => {
    const files = readDirOrEmpty(repo.ctx.fs, `${dir}/pack`).filter((f) => f.kind === "file").sort(byName);
    return `Contents of ${dir}:\n` + files.map((f) => `${f.name.padEnd(70)} ${String(repo.ctx.fs.lstat(`${dir}/pack/${f.name}`)?.size ?? 0).padStart(16)}\n`).join("");
  }).join("");
}

function looseObjects(repo: Repository): BStr {
  const dir = repo.odb.dir;
  let text = `Object directory stats for ${dir}:\n`;
  let total = 0;
  for (const d of readDirOrEmpty(repo.ctx.fs, dir).filter((f) => /^[0-9a-f]{2}$/.test(f.name)).sort(byName)) {
    const n = readDirOrEmpty(repo.ctx.fs, `${dir}/${d.name}`).filter((f) => f.kind === "file").length;
    if (n === 0) continue;
    text += `${d.name} : ${String(n).padStart(7)} files\n`;
    total += n;
  }
  return text + `Total: ${total} loose objects\n`;
}

/** Write an archive with everything that helps to find out what is wrong with a repository. */
export function writeDiagnostics(ctx: Context, repo: Repository | null, path: BStr, mode: DiagnosticsMode): void {
  const { fs } = ctx;
  let fd: number;
  try {
    mkdirs(fs, dirname(ctx.abs(path)));
  } catch (e) {
    if (!isErrno(e, "ENOTDIR")) throw fatal(`could not create leading directories for '${path}': ${strerror(e)}`);
  }
  try {
    fd = fs.open(ctx.abs(path), "w");
  } catch (e) {
    throw fatal(`could not open '${path}' for writing: ${strerror(e)}`);
  }
  try {
    const time = ctx.clock.now();
    const zip = new ZipWriter((data) => fs.write(fd, data), ctx.platform.zlib, {
      level: -1, time, zone: ctx.clock.offset(time), commit: null, isBinary: (_path, start) => isBinary(start), warn: (m) => ctx.warning(m),
    });
    const add = (name: BStr, body: Uint8Array, fileMode = 0o100644): void => zip.entry({ path: name, source: null, mode: fileMode, oid: "", body });
    const about = overview(ctx, repo);
    ctx.out(about);
    zip.begin();
    add("diagnostics.log", unbin(about));
    if (repo) {
      add("packs-local.txt", unbin(packs(repo)));
      add("objects-local.txt", unbin(looseObjects(repo)));
      if (mode === "all") addState(repo, add);
    }
    zip.end();
  } finally {
    fs.close(fd);
  }
  ctx.err(`\nDiagnostics complete.\nAll of the gathered info is captured in '${shownName(repo, path)}'\n`);
}

function addState(repo: Repository, add: (name: BStr, body: Uint8Array, mode: number) => void): void {
  const { fs } = repo.ctx;
  const walk = (dir: BStr, as: BStr, deep: boolean): void => {
    if (!isDirectory(fs, dir)) return repo.ctx.warning(`could not archive missing directory '${as}'`);
    for (const f of readDirOrEmpty(fs, dir).sort(byName)) {
      if (f.kind === "file") add(`${as}/${f.name}`, fs.readFile(`${dir}/${f.name}`), 0o100000 | ((fs.lstat(`${dir}/${f.name}`)?.mode ?? 0o644) & 0o777));
      else if (f.kind !== "dir") repo.ctx.warning(`skipping '${as}/${f.name}', which is neither file nor directory`);
      else if (deep) walk(`${dir}/${f.name}`, `${as}/${f.name}`, true);
    }
  };
  walk(repo.gitDir, ".git", false);
  for (const d of ["hooks", "info"]) walk(`${repo.commonDir}/${d}`, `.git/${d}`, false);
  walk(`${repo.commonDir}/logs`, ".git/logs", true);
  walk(`${repo.commonDir}/objects/info`, ".git/objects/info", false);
}
