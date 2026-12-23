import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { strerror } from "../util/errors.js";
import { exists, mkdirs, readDirOrEmpty, readText, removeFile } from "../util/fsutil.js";
import { createTemp } from "./index-file.js";

/** The lists that let a server which knows nothing of git offer a repository. */

/** Bring info/refs and objects/info/packs up to date. False, after a complaint, when one could not be written. */
export function updateServerInfo(repo: Repository, force = false): boolean {
  const refs = write(repo, `${repo.commonDir}/info/refs`, force, () => refList(repo));
  return write(repo, `${repo.objectDir}/info/packs`, force, (old) => packList(repo, force ? null : old)) && refs;
}

function refList(repo: Repository): BStr | null {
  let out = "";
  for (const { name, oid } of repo.refs.list()) {
    if (oid === null || !repo.odb.has(oid)) {
      repo.ctx.error(`${name} does not point to a valid object!`);
      return null;
    }
    out += `${oid}\t${name}\n`;
    const peeled = repo.peelTag(oid);
    if (peeled) out += `${peeled}\t${name}^{}\n`;
  }
  return out;
}

/** Packs that were listed before keep their order, unless some of them are gone. */
function packList(repo: Repository, old: BStr | null): BStr {
  const dir = `${repo.objectDir}/pack`;
  const names = readDirOrEmpty(repo.ctx.fs, dir)
    .map((e) => e.name)
    .filter((n) => n.endsWith(".pack") && exists(repo.ctx.fs, `${dir}/${n.slice(0, -5)}.idx`));
  const before: BStr[] = [];
  for (const line of (old ?? "").split("\n")) {
    if (line.startsWith("P ")) before.push(line.slice(2));
    else if (line !== "" && !/^[DT] /.test(line)) {
      repo.ctx.error(`unrecognized: ${line}`);
      before.length = 0;
      break;
    }
  }
  const listed = new Set(before.every((n) => names.includes(n)) ? before : []);
  return [...listed, ...names.filter((n) => !listed.has(n))].map((n) => `P ${n}\n`).join("") + "\n";
}

function write(repo: Repository, path: BStr, force: boolean, make: (old: BStr | null) => BStr | null): boolean {
  const { ctx } = repo;
  const { fs } = ctx;
  const old = readText(fs, path);
  const text = make(old);
  let tmp: BStr | null = null;
  let why = "";
  try {
    if (text !== null) {
      if (text === old && !force) return true;
      const dir = path.slice(0, path.lastIndexOf("/"));
      mkdirs(fs, dir, (d) => repo.adjustShared(d, true));
      const file = createTemp({ ctx, repo }, dir, path.slice(dir.length + 1) + "_", 0o666);
      tmp = file.path;
      fs.write(file.fd, unbin(text));
      fs.close(file.fd);
      repo.adjustShared(tmp, false);
      fs.rename(tmp, path);
      return true;
    }
    why = "No such file or directory";
  } catch (e) {
    why = strerror(e);
    if (tmp !== null) removeFile(fs, tmp);
  }
  ctx.error(`unable to update ${path}: ${why}`);
  return false;
}
