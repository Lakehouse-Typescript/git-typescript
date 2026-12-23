import { ConfigFile } from "../config/edit.js";
import { readFormat } from "../format.js";
import type { Repository } from "../repository.js";
import { toHex, type BStr } from "../util/bytes.js";
import { GitError, strerror } from "../util/errors.js";
import type { ReflogEntry } from "./backend.js";
import { isPseudoRef } from "./names.js";
import { REFTABLE_STUB, writeRefStubs } from "./stubs.js";

export interface MigrateOptions {
  /** Leave the old logs behind. */
  noReflog?: boolean;
  /** Only make the new storage; the repository stays as it is. */
  dryRun?: boolean;
}

/** Copy all refs into storage of another format and switch over to it. Returns the new storage's place after a dry run. */
export function migrateRefs(repo: Repository, format: "files" | "reftable", o: MigrateOptions = {}): BStr | null {
  const { ctx, commonDir, refDir } = repo;
  const { fs } = ctx;
  const old = repo.refs.backend;
  if (old.format === format) throw new GitError("INVALID_ARGUMENT", `repository already uses '${format}' format`);
  if (fs.stat(`${commonDir}/worktrees`) && fs.readdir(`${commonDir}/worktrees`).length) {
    throw new GitError("UNSUPPORTED", "migrating repositories with worktrees is not supported yet");
  }
  const dir = `${refDir}/ref_migration.${toHex(ctx.platform.randomBytes(3))}`;
  try {
    fs.mkdir(dir, 0o700);
  } catch (e) {
    throw new GitError("FATAL", `cannot create migration directory '${dir}': ${strerror(e)}`);
  }
  const next = repo.refBackend(format, dir, dir);
  if (format === "reftable" && refDir === commonDir) writeRefStubs(ctx, dir, dir, REFTABLE_STUB, (p, d) => repo.adjustShared(p, d));
  next.init();
  const refs = [...old.listRoot().filter((r) => !isPseudoRef(r.name)), ...old.list("")];
  const damaged = refs.find((r) => r.symref === undefined && r.oid === null);
  if (damaged) throw new GitError("REF_INVALID", `cannot read ref '${damaged.name}'`);
  const logs = function* (): Generator<[BStr, ReflogEntry[]]> {
    if (o.noReflog) return;
    for (const name of old.listReflogs()) {
      const entries = old.readReflog(name);
      if (entries.length) yield [name, entries];
    }
  };
  next.fill(refs, logs());
  if (o.dryRun) return dir;

  old.destroy();
  for (const e of fs.readdir(dir)) fs.rename(`${dir}/${e.name}`, `${refDir}/${e.name}`);
  fs.rmdir(dir);
  record(repo, format);
  return null;
}

function record(repo: Repository, format: "files" | "reftable"): void {
  const { ctx, commonDir } = repo;
  const path = `${commonDir}/config`;
  const file = new ConfigFile(ctx, path, repo.show(path));
  const { refPayload } = repo.layout;
  if (refPayload !== null) {
    file.set("extensions.refstorage", `${format}://${refPayload}`);
    return;
  }
  if (format === "reftable") {
    file.set("core.repositoryformatversion", "1");
    file.set("extensions.refstorage", format);
    return;
  }
  file.unset("extensions.refstorage");
  const { extensions } = readFormat(ctx, commonDir, commonDir, path);
  if (extensions.size === 0) file.set("core.repositoryformatversion", "0");
}
