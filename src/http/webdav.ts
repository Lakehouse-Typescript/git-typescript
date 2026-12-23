import type { Context } from "../context.js";
import { drain } from "../transport/pktline.js";
import { urlDecode } from "../transport/url.js";
import { bin, EMPTY, unbin, type BStr } from "../util/bytes.js";
import { HttpFailure, type Ask, type HttpClient } from "./client.js";

const PROLOG = '<?xml version="1.0" encoding="utf-8" ?>\n';
/** Seconds that a lock is asked for. */
const TERM = 600;

export interface Lock {
  /** Relative to the repository. */
  path: BStr;
  token: BStr;
  /** Seconds that the server grants, and when it did so. */
  term: number;
  since: number;
}

/** What WebDAV adds to HTTP: locks, directories and changes to files. Paths are relative to `base`, which ends in a slash. */
export class WebDav {
  constructor(
    private readonly ctx: Context,
    private readonly client: HttpClient,
    readonly base: BStr,
  ) {}

  private async ask(method: string, path: BStr, headers: readonly (readonly [BStr, BStr])[] = [], body?: Uint8Array): Promise<Uint8Array> {
    const ask: Ask = { method, url: this.base + path, base: this.base.length, headers, ...(body ? { body } : {}) };
    return drain((await this.client.ask(ask)).body);
  }

  async get(path: BStr): Promise<Uint8Array | null> {
    try {
      return await this.ask("GET", path, [["Pragma", "no-cache"]]);
    } catch (e) {
      if (e instanceof HttpFailure) return null;
      throw e;
    }
  }
  async exists(path: BStr): Promise<boolean> {
    try {
      await this.ask("HEAD", path);
      return true;
    } catch (e) {
      if (e instanceof HttpFailure) return false;
      throw e;
    }
  }

  private async properties(path: BStr, depth: 0 | 1, what: BStr): Promise<BStr> {
    const body = unbin(`${PROLOG}<D:propfind xmlns:D="DAV:">\n${what}\n</D:propfind>`);
    return bin(await this.ask("PROPFIND", path, [["Depth", String(depth)], ["Content-Type", "text/xml"]], body));
  }

  /** Whether files can be locked for writing. */
  async canLock(): Promise<boolean> {
    const said = await this.properties("", 0, `<D:prop xmlns:R="${escape(this.base)}">\n<D:supportedlock/>\n</D:prop>`);
    return elements(said, "lockentry").some((e) => elements(e, "exclusive").length > 0 && elements(e, "write").length > 0);
  }

  /** What is in a directory, given with a slash at the end; so are those directories in it. */
  async list(dir: BStr): Promise<BStr[]> {
    const root = pathOf(this.base);
    const out: BStr[] = [];
    for (const r of elements(await this.properties(dir, 1, "<D:allprop/>"), "response")) {
      const href = elements(r, "href")[0];
      if (href === undefined) continue;
      let path = urlDecode(pathOf(unescape(href)));
      if (!path.startsWith(urlDecode(root))) continue;
      path = path.slice(urlDecode(root).length);
      if (elements(r, "collection").length && !path.endsWith("/")) path += "/";
      if (path !== dir && path.startsWith(dir)) out.push(path);
    }
    return out;
  }

  /** Make a directory; fine when it is there already. */
  async mkdir(dir: BStr): Promise<void> {
    try {
      await this.ask("MKCOL", dir, [["Pragma", "no-cache"]]);
    } catch (e) {
      if (!(e instanceof HttpFailure) || e.status !== 405) throw e;
    }
  }

  async lock(path: BStr, email: BStr): Promise<Lock> {
    const body = `${PROLOG}<D:lockinfo xmlns:D="DAV:">\n<D:lockscope><D:exclusive/></D:lockscope>\n<D:locktype><D:write/></D:locktype>\n<D:owner>\n<D:href>mailto:${escape(email)}</D:href>\n</D:owner>\n</D:lockinfo>`;
    const said = bin(await this.ask("LOCK", path, [["Timeout", `Second-${TERM}`], ["Content-Type", "text/xml"]], unbin(body)));
    const token = elements(elements(said, "locktoken")[0] ?? "", "href")[0];
    if (token === undefined) throw new HttpFailure("The server gave no lock", 0);
    return { path, token: unescape(token).trim(), ...this.granted(said) };
  }
  private granted(said: BStr): { term: number; since: number } {
    const term = /Second-([0-9]+)/i.exec(elements(said, "timeout")[0] ?? "");
    return { term: term ? Number(term[1]) : Infinity, since: this.now() };
  }
  private now(): number {
    return this.ctx.platform.now() / 1000;
  }

  /** Ask for more time when little is left. */
  async keep(lock: Lock): Promise<void> {
    if (this.now() - lock.since < lock.term - 30) return;
    Object.assign(lock, this.granted(bin(await this.ask("LOCK", lock.path, [["If", `(<${lock.token}>)`], ["Timeout", `Second-${TERM}`]]))));
  }
  async unlock(lock: Lock): Promise<void> {
    await this.ask("UNLOCK", lock.path, [["Lock-Token", `<${lock.token}>`]]);
  }

  async put(path: BStr, data: Uint8Array, lock?: Lock): Promise<void> {
    await this.ask("PUT", path, [lock ? ["If", `(<${lock.token}>)`] : ["Pragma", "no-cache"]], data.length ? data : EMPTY);
  }
  async move(from: BStr, to: BStr): Promise<void> {
    await this.ask("MOVE", from, [["Destination", this.base + to], ["Overwrite", "T"]]);
  }
  async remove(path: BStr): Promise<void> {
    await this.ask("DELETE", path, [["Pragma", "no-cache"]]);
  }
}

const pathOf = (url: BStr): BStr => url.replace(/^[^:/]+:\/\/[^/]*/, "");
const escape = (s: BStr): BStr => s.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const unescape = (s: BStr): BStr => s.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi, (all, hex?: string, dec?: string, name?: string) => (name ? (NAMED[name] ?? all) : String.fromCharCode(hex ? parseInt(hex, 16) : Number(dec))));

/** Contents of all elements with a name, whatever its prefix. They must not contain each other. */
function elements(xml: BStr, name: string): BStr[] {
  const n = `(?:[^\\s<>/:]+:)?${name}`;
  return [...xml.matchAll(new RegExp(`<${n}(?:\\s[^>]*?)?(?:/>|>([^]*?)</${n}\\s*>)`, "g"))].map((m) => m[1] ?? "");
}
