import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { removeTree } from "../util/fsutil.js";

/** Whether the file system updates the times of a directory when something in it comes, goes or changes. */
export function testDirectoryTimes(repo: Repository): boolean {
  const { ctx } = repo;
  const { fs, platform } = ctx;
  const top = repo.requireWorkTree();
  let dir: BStr;
  try {
    dir = `${top}/mtime-test-${platform.pid()}`;
    fs.mkdir(dir);
  } catch (e) {
    throw fatal(`Could not make temporary directory: ${strerror(e)}`);
  }
  ctx.err(`Testing mtime in '${top}' `);
  const time = (): string => {
    const st = fs.stat(dir)!;
    return `${st.mtimeSec}.${st.mtimeNsec}`;
  };
  let before = time();
  const tick = before.endsWith(".0") ? 1100 : 20;
  /** Do something and see whether the time moves on (or stays). */
  const step = (what: string, moves: boolean, act: () => void): boolean => {
    platform.sleep(tick);
    act();
    const now = time();
    const good = (now !== before) === moves;
    ctx.err(good ? "." : `\ndirectory stat info ${moves ? "does not change" : "changes"} after ${what}\n`);
    before = now;
    return good;
  };
  const file = (name: string, text = ""): (() => void) => () => fs.writeFile(`${dir}/${name}`, new TextEncoder().encode(text));
  try {
    const good =
      step("adding a new file", true, file("newfile")) &&
      step("adding a new directory", true, () => fs.mkdir(`${dir}/new-dir`)) &&
      step("updating a file", false, file("newfile", "data")) &&
      step("adding a file inside subdirectory", false, file("new-dir/new")) &&
      step("deleting a file", true, () => fs.unlink(`${dir}/newfile`)) &&
      step("deleting a directory", true, () => removeTree(fs, `${dir}/new-dir`));
    if (good) ctx.err(" OK\n");
    return good;
  } finally {
    removeTree(fs, dir);
  }
}
