import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import type { Oid } from "../objects/hash.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { readText } from "../util/fsutil.js";

/** Numbers that a stream gives to objects. */
export class ExportMarks {
  private readonly map = new Map<Oid, number>();
  /** The highest number so far. */
  last = 0;

  find(oid: Oid): number | null {
    return this.map.get(oid) ?? null;
  }
  /** Give an object the next number. */
  add(oid: Oid): number {
    this.map.set(oid, ++this.last);
    return this.last;
  }

  /** Read what an earlier run wrote. Returns the commits. */
  load(repo: Repository, path: BStr, optional: boolean): Oid[] {
    let text: BStr | null;
    try {
      text = readText(repo.ctx.fs, repo.ctx.abs(path));
    } catch (e) {
      throw fatal(`could not open '${path}' for reading: ${strerror(e)}`);
    }
    if (text === null) {
      if (optional) return [];
      throw fatal(`could not open '${path}' for reading: No such file or directory`);
    }
    const commits: Oid[] = [];
    for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
      const m = /^:(\d+) ([0-9a-f]+).*\n$/i.exec(line);
      const mark = Number(m?.[1] ?? 0);
      const oid = (m?.[2] ?? "").slice(0, repo.algo.hexsz).toLowerCase();
      if (mark === 0 || oid.length !== repo.algo.hexsz) throw fatal(`corrupt mark line: ${line}`);
      this.last = Math.max(this.last, mark);
      const type = repo.odb.tryInfo(oid)?.type;
      if (type === undefined) throw fatal(`object not found: ${oid}`);
      if (type !== "commit") continue;
      if (this.map.has(oid)) repo.ctx.error(`object ${oid} already has a mark`);
      this.map.set(oid, mark);
      commits.push(oid);
    }
    return commits;
  }

  /** Write the marks of commits. */
  save(ctx: Context, path: BStr, isCommit: (oid: Oid) => boolean): void {
    let text = "";
    for (const [oid, mark] of this.map) if (isCommit(oid)) text += `:${mark} ${oid}\n`;
    try {
      ctx.fs.writeFile(ctx.abs(path), unbin(text));
    } catch (e) {
      throw fatal(`unable to open marks file ${path} for writing.: ${strerror(e)}`);
    }
  }
}
