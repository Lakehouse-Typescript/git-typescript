import type { Context } from "../context.js";
import type { ByteSource } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isErrno, type GitError } from "../util/errors.js";
import { HttpFailure, type Answer, type HttpClient } from "./client.js";

const NOTHING_LEFT = 416;
const PARTIAL = 206;

/** A file being fetched. Several programs may do that at the same time, so each writes where its own data belongs. */
export class Download {
  private constructor(
    private readonly ctx: Context,
    private readonly path: BStr,
    readonly fd: number,
  ) {}

  /** Fetch `url` into the file at `path`, going on where an earlier attempt stopped. */
  static async start(ctx: Context, client: HttpClient, url: BStr, path: BStr, base = url.length): Promise<Download> {
    const d = new Download(ctx, path, openAnew(ctx, path));
    try {
      await d.fill(client, url, base);
    } catch (e) {
      ctx.fs.close(d.fd);
      throw e;
    }
    return d;
  }

  private async fill(client: HttpClient, url: BStr, base: number): Promise<void> {
    const { fs } = this.ctx;
    let at = fs.fstat(this.fd).size;
    let a: Answer;
    try {
      a = await client.ask({ url, base, plain: true, ...(at > 0 ? { headers: [["Range", `bytes=${at}-`]] } : {}) });
    } catch (e) {
      if (at > 0 && e instanceof HttpFailure && e.status === NOTHING_LEFT) return;
      throw e;
    }
    const whole = a.status !== PARTIAL;
    if (whole) at = 0;
    for (let c = await a.body.read(); c !== null; c = await a.body.read()) {
      for (let done = 0; done < c.length; ) done += fs.write(this.fd, c, done, c.length - done, at + done);
      at += c.length;
    }
    if (whole && fs.fstat(this.fd).size > at) fs.ftruncate(this.fd, at);
  }

  /** What was fetched, even when somebody removes the file. */
  source(): ByteSource {
    let at = 0;
    const buffer = new Uint8Array(65536);
    return {
      read: () => {
        const n = this.ctx.fs.read(this.fd, buffer, 0, buffer.length, at);
        at += n;
        return Promise.resolve(n > 0 ? buffer.slice(0, n) : null);
      },
      close() {},
    };
  }

  close(): void {
    this.ctx.fs.close(this.fd);
  }

  /** Give the file the name it is to have. */
  moveTo(path: BStr): void {
    const { fs } = this.ctx;
    fs.close(this.fd);
    fs.rename(this.path, path);
  }

  discard(): void {
    const { fs } = this.ctx;
    fs.close(this.fd);
    try {
      fs.unlink(this.path);
    } catch (e) {
      if (!isErrno(e, "ENOENT")) throw e;
    }
  }
}

/** Not everybody may see the whole address of a pack. */
export function downloadFailed(ctx: Context, url: BStr, e: HttpFailure): GitError {
  const [, scheme = "", host = ""] = /^([^:]*):\/\/(?:[^/@]*@)?([^/:]*)/.exec(url) ?? [];
  const what = ctx.envBool("GIT_TRACE_REDACT", true) ? `failed to get '${scheme}' url from '${host}' (full URL redacted due to GIT_TRACE_REDACT setting)` : `unable to get pack file '${url}'`;
  return fatal(`${what}\n${e.message}`, "REMOTE_ERROR");
}

function openAnew({ fs }: Context, path: BStr): number {
  for (;;) {
    try {
      return fs.open(path, "wx+", 0o666);
    } catch (e) {
      if (!isErrno(e, "EEXIST")) throw e;
    }
    try {
      return fs.open(path, "r+");
    } catch (e) {
      if (!isErrno(e, "ENOENT")) throw e;
    }
  }
}
