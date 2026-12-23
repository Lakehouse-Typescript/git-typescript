import type * as net from "node:net";
import { sourceOf } from "./node.js";
import { dial, secured } from "./node-http.js";
import { HttpError, type ByteSource, type FtpOptions, type HttpRequest, type HttpResponse, type TlsOptions } from "./types.js";

/** The numbers that curl has for what can go wrong. */
const UNSUPPORTED = 1;
const STRANGE = 8;
const NO_ENTRY = 9;
const STRANGE_PORT = 13;
const PARTIAL = 18;
const LOGIN_DENIED = 67;
const NO_FILE = 78;

interface Reply {
  code: number;
  text: string;
}

/** Fetches files from FTP servers, over connections that are used again. */
export function ftpClient(): (req: HttpRequest) => Promise<HttpResponse> {
  const idle = new Map<string, Session[]>();
  return async (req) => {
    const u = new URL(req.url);
    const secure = u.protocol === "ftps:";
    if (req.proxy) throw new HttpError("FTP through SOCKS proxies is not supported", UNSUPPORTED);
    const { ftp = {} } = req;
    const key = JSON.stringify([u.protocol, u.host, ftp, req.tls]);
    const rest = idle.get(key) ?? [];
    idle.set(key, rest);
    let s = rest.pop();
    while (s?.gone) s = rest.pop();
    if (!s) {
      const { addresses, keepAliveIdle, family, tls = {} } = req;
      const host = u.hostname;
      const socket = await dial({ host, port: Number(u.port || (secure ? 990 : 21)), addresses, keepAliveIdle, family }, req.onInfo ?? (() => {}));
      s = new Session(secure ? await secured(socket, host, tls) : socket, host, tls, ftp);
      try {
        await s.start(secure);
      } catch (e) {
        s.end();
        throw e;
      }
    }
    const session = s;
    session.hold();
    try {
      const body = await session.get(bytesOf(u.pathname), () => {
        session.release();
        rest.push(session);
      });
      return { status: 200, statusText: "", url: req.url, headers: new Headers(), rawHeaders: [], body };
    } catch (e) {
      session.end();
      throw e;
    }
  };
}

/** The path without its first slash, taken out of a URL. */
function bytesOf(path: string): string {
  const p = path.slice(1).replace(/%([0-9a-f]{2})/gi, (_, x: string) => String.fromCharCode(parseInt(x, 16)));
  if (/[\0\r\n]/.test(p)) throw new HttpError("URL using bad/illegal format or missing URL", 3);
  return p;
}

class Session {
  gone = false;
  private text = "";
  private readonly replies: Reply[] = [];
  private lines: string[] = [];
  private wake: (() => void) | null = null;
  /** Where we were put after the login. */
  private home = "/";
  private dir: string | null = null;
  private binary = false;
  private extended: boolean;
  private locked = false;

  constructor(
    private socket: net.Socket,
    private readonly host: string,
    private readonly tls: TlsOptions,
    private readonly o: FtpOptions,
  ) {
    this.extended = o.epsv !== false;
    this.listen();
  }

  private listen(): void {
    const { socket } = this;
    const stir = (): void => {
      const w = this.wake;
      this.wake = null;
      w?.();
    };
    socket.on("data", (d: Buffer) => {
      this.text += d.toString("latin1");
      for (let i = this.text.indexOf("\n"); i >= 0; i = this.text.indexOf("\n")) {
        this.line(this.text.slice(0, i).replace(/\r$/, ""));
        this.text = this.text.slice(i + 1);
      }
      stir();
    });
    socket.on("close", () => {
      this.gone = true;
      stir();
    });
  }
  /** An answer ends with the line that has its number and a space. */
  private line(l: string): void {
    this.lines.push(l);
    const code = /^[0-9]{3} /.exec(l)?.[0];
    if (code === undefined || (this.lines.length > 1 && !this.lines[0]!.startsWith(code.trim()))) return;
    this.replies.push({ code: Number(code), text: this.lines.join("\n") });
    this.lines = [];
  }

  private async reply(): Promise<Reply> {
    for (;;) {
      const r = this.replies.shift();
      if (r) return r;
      if (this.gone) throw new HttpError("response reading failed (errno: 0)", 56);
      await new Promise<void>((done) => (this.wake = done));
    }
  }
  private ask(command: string): Promise<Reply> {
    this.socket.write(`${command}\r\n`, "latin1");
    return this.reply();
  }

  async start(secure: boolean): Promise<void> {
    const { username = "anonymous", password = this.o.username === undefined ? "ftp@example.com" : "", secureIfOffered } = this.o;
    if (Math.floor((await this.reply()).code / 100) !== 2) throw new HttpError("Weird server reply", STRANGE);
    if (!secure && secureIfOffered) {
      for (const kind of ["SSL", "TLS"]) {
        if ((await this.ask(`AUTH ${kind}`)).code !== 234) continue;
        this.socket.removeAllListeners();
        this.socket = await secured(this.socket, this.host, this.tls);
        this.listen();
        this.locked = true;
        break;
      }
    }
    let r = await this.ask(`USER ${username}`);
    if (r.code === 331) r = await this.ask(`PASS ${password}`);
    if (Math.floor(r.code / 100) !== 2) throw new HttpError(`Access denied: ${r.code}`, LOGIN_DENIED, { status: r.code, rawHeaders: [] });
    if (secure || this.locked) {
      await this.ask("PBSZ 0");
      this.locked = (await this.ask("PROT P")).code === 200;
    }
    const at = await this.ask("PWD");
    const quoted = at.code === 257 ? /"((?:[^"]|"")*)"/.exec(at.text) : null;
    if (quoted) this.home = quoted[1]!.replaceAll('""', '"');
  }

  /** Read a file; `done` when the next one may be asked for. */
  async get(path: string, done: () => void): Promise<ByteSource> {
    const cut = path.lastIndexOf("/") + 1;
    await this.enter(path.slice(0, cut));
    const name = path.slice(cut);
    const data = await this.open();
    try {
      if (!this.binary) this.binary = (await this.ask("TYPE I")).code === 200;
      const size = await this.ask(`SIZE ${name}`);
      if (size.code === 550) throw new HttpError("The file does not exist", NO_FILE, { status: 550, rawHeaders: [] });
      const r = await this.ask(`RETR ${name}`);
      if (r.code !== 125 && r.code !== 150) throw new HttpError(`RETR response: ${r.code}`, NO_FILE, { status: r.code, rawHeaders: [] });
      const from = sourceOf(this.locked ? await secured(data, this.host, this.tls) : data);
      let left = true;
      return {
        read: async () => {
          const c = left ? await from.read() : null;
          if (c || !left) return c;
          left = false;
          const end = await this.reply();
          if (end.code !== 226 && end.code !== 250) throw new HttpError(`server did not report OK, got ${end.code}`, PARTIAL);
          done();
          return null;
        },
        close: () => {
          if (!left) return;
          left = false;
          from.close();
          this.end();
        },
      };
    } catch (e) {
      data.destroy();
      throw e;
    }
  }

  private async enter(dir: string): Promise<void> {
    if (dir === this.dir) return;
    const steps = dir.split("/").slice(0, -1).map((d) => d || "/");
    if (this.dir !== null && steps[0] !== "/") steps.unshift(this.home);
    this.dir = null;
    for (const d of steps) {
      const r = await this.ask(`CWD ${d}`);
      if (Math.floor(r.code / 100) !== 2) throw new HttpError("Server denied you to change to the given directory", NO_ENTRY, { status: r.code, rawHeaders: [] });
    }
    this.dir = dir;
  }

  /** The connection that the file comes through. */
  private async open(): Promise<net.Socket> {
    let port: number | null = null;
    if (this.extended) {
      const r = await this.ask("EPSV");
      const m = r.code === 229 ? /\(([!-~])\1\1([0-9]+)\1\)/.exec(r.text) : null;
      if (m) port = Number(m[2]);
      else this.extended = false;
    }
    if (port === null) {
      const r = await this.ask("PASV");
      const m = r.code === 227 ? /[0-9]+,[0-9]+,[0-9]+,[0-9]+,([0-9]+),([0-9]+)/.exec(r.text) : null;
      if (!m) throw new HttpError(`Can't find a port in the answer to PASV: ${r.code}`, STRANGE_PORT);
      port = Number(m[1]) * 256 + Number(m[2]);
    }
    // Servers behind others often name an address that nobody can reach.
    return dial({ host: this.socket.remoteAddress ?? this.host, port }, () => {});
  }

  hold(): void {
    this.socket.ref();
  }
  /** Nobody waits for this connection any more. */
  release(): void {
    this.socket.unref();
  }
  end(): void {
    this.gone = true;
    this.socket.destroy();
  }
}
