import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { Credential } from "./credential.js";
import { urlEncode } from "./url.js";

/** Whether `c` is covered by what `query` says. */
export function covers(query: Credential, c: Credential, password = false): boolean {
  const same = (a: BStr | null, b: BStr | null): boolean => a === null || a === b;
  return (
    same(query.protocol, c.protocol) &&
    same(query.host, c.host) &&
    same(query.path, c.path) &&
    same(query.username, c.username) &&
    (!password || (same(query.password, c.password) && same(query.credential, c.credential)))
  );
}

/** A plain file with one URL per login. */
export class CredentialFile {
  constructor(
    private readonly ctx: Context,
    readonly path: BStr,
  ) {}

  find(query: Credential): Credential | null {
    for (const line of this.lines()) {
      const c = this.parse(line);
      if (c && covers(query, c)) return c;
    }
    return null;
  }

  /** Drop what `query` covers and put `add` first. */
  rewrite(query: Credential, add: Credential | null, timeoutMs: number): void {
    let lock: LockFile;
    try {
      lock = LockFile.take(this.ctx, this.path, { mode: 0o600, timeoutMs: timeoutMs < 0 ? Infinity : timeoutMs });
    } catch (e) {
      throw fatal(`unable to get credential storage lock in ${timeoutMs} ms: ${strerror((e as Error).cause ?? e)}`, "LOCKED");
    }
    const keep = this.lines().filter((l) => {
      const c = this.parse(l);
      return !c || !covers(query, c, add === null);
    });
    if (add) keep.unshift(format(add));
    lock.write(keep.map((l) => l + "\n").join(""));
    lock.commit();
  }

  private lines(): BStr[] {
    let t: BStr | null;
    try {
      t = readText(this.ctx.fs, this.path);
    } catch (e) {
      if ((e as { code?: string }).code === "EACCES") return [];
      throw e;
    }
    if (t === null) return [];
    const l = t.split("\n");
    if (l[l.length - 1] === "") l.pop();
    return l;
  }
  private parse(line: BStr): Credential | null {
    const c = new Credential();
    if (!c.fromUrl(this.ctx, line, false, true)) return null;
    return c.username !== null && c.password !== null && (c.host !== "" || c.path !== null) ? c : null;
  }
}

const RESERVED = ":/?#[]@!$&'()*+,;=";

function format(c: Credential): BStr {
  return `${c.protocol}://${urlEncode(c.username!)}:${urlEncode(c.password!)}@${urlEncode(c.host ?? "")}${c.path === null ? "" : "/" + urlEncode(c.path, RESERVED)}`;
}
