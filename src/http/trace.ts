import type { Context } from "../context.js";
import type { HttpResponse } from "../platform/types.js";
import { bin, type BStr } from "../util/bytes.js";

const LINE = 60;

/** Shows what goes over the wire under GIT_TRACE_CURL. */
export class HttpTrace {
  readonly on: boolean;
  private readonly data: boolean;
  private readonly redact: boolean;
  constructor(private readonly ctx: Context) {
    const { env } = ctx;
    this.on = ctx.trace.enabled("CURL");
    this.data = this.on && env["GIT_TRACE_CURL_NO_DATA"] === undefined && env["GIT_CURL_VERBOSE"] === undefined;
    this.redact = ctx.envBool("GIT_TRACE_REDACT", true);
  }

  private log(line: BStr): void {
    this.ctx.trace.log("CURL", line, "http.ts:1");
  }
  info(text: BStr): void {
    if (this.on) this.log(`== Info: ${text}`);
  }

  request(version: string, method: string, target: BStr, headers: readonly (readonly [BStr, BStr])[]): void {
    if (!this.on) return;
    const lines = [`${method} ${target} HTTP/${version}`, ...headers.map(([k, v]) => `${k}: ${v}`), ""];
    this.size("=> Send header", lines.reduce((n, l) => n + l.length + 2, 0));
    for (const l of lines) this.header("=> Send header", l);
  }
  response(r: HttpResponse): void {
    if (!this.on) return;
    const headers = r.rawHeaders ?? [...r.headers];
    for (const l of [`HTTP/${r.version ?? "1.1"} ${r.status} ${r.statusText}`, ...headers.map(([k, v]) => `${k}: ${v}`), ""]) {
      this.size("<= Recv header", l.length + 2);
      this.header("<= Recv header", l);
    }
  }
  sent(b: Uint8Array): void {
    this.bytes("=> Send data", b);
  }
  received(b: Uint8Array): void {
    this.bytes("<= Recv data", b);
  }

  private size(what: string, n: number): void {
    this.log(`${what}, ${String(n).padStart(10, "0")} bytes (0x${n.toString(16).padStart(8, "0")})`);
  }
  private header(what: string, line: BStr): void {
    this.log(`${what}: ${this.redact ? withoutSecrets(line) : line}`.replace(/ $/, ""));
  }
  private bytes(what: string, b: Uint8Array): void {
    if (!this.data || !b.length) return;
    this.size(what, b.length);
    for (let at = 0; at < b.length; at += LINE) this.log(`${what}: ${bin(b, at, Math.min(at + LINE, b.length)).replace(/[^\x20-\x7e]/g, ".")}`);
  }
}

function withoutSecrets(line: BStr): BStr {
  const login = /^((?:proxy-)?authorization:[ \t]*[^ \t]+)[ \t]/i.exec(line);
  if (login) return `${login[1]} <redacted>`;
  const cookies = /^(cookie:[ \t]*)(.*)$/is.exec(line);
  if (cookies) return cookies[1] + cookies[2]!.split(/;[ \t]*/).map((c) => (c.includes("=") ? `${c.slice(0, c.indexOf("="))}=<redacted>` : c)).join("; ");
  return line;
}
