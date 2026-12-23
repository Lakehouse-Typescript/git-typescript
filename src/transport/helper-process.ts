import type { ByteSource } from "../platform/types.js";
import { bin, concat, EMPTY, unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import type { Party } from "./capability.js";
import type { Channel } from "./channel.js";
import { startProgram, type Link } from "./connect.js";
import { PacketReader, type PacketTrace } from "./pktline.js";
import { parseRefspecs, type Refspec } from "./refspec.js";

const DIED = 128;

/** Lines and other data from one program. */
export class Mixed implements ByteSource {
  private buffer: Uint8Array = EMPTY;
  private coming: Promise<Uint8Array | null> | null = null;
  constructor(private readonly source: ByteSource) {}

  /** The next line without its end; null when the program has gone. */
  async line(): Promise<BStr | null> {
    for (;;) {
      const nl = this.buffer.indexOf(10);
      if (nl >= 0) {
        const s = bin(this.buffer, 0, nl);
        this.buffer = this.buffer.subarray(nl + 1);
        return s;
      }
      const c = await this.next();
      if (c === null) return null;
      this.buffer = concat([this.buffer, c]);
    }
  }

  async read(): Promise<Uint8Array | null> {
    if (!this.buffer.length) return this.next();
    const b = this.buffer;
    this.buffer = EMPTY;
    return b;
  }

  /** Pass on whatever comes until `end`, and leave the rest for later. */
  async pour(to: (data: Uint8Array) => Promise<void>, end: Promise<unknown>): Promise<void> {
    const over = end.then(
      () => null,
      () => null,
    );
    if (this.buffer.length) await to((await this.read())!);
    for (;;) {
      this.coming ??= this.source.read();
      const c = await Promise.race([over, this.coming]);
      if (c === null) return;
      this.coming = null;
      await to(c);
    }
  }

  private async next(): Promise<Uint8Array | null> {
    this.coming ??= this.source.read();
    const c = await this.coming;
    this.coming = null;
    return c;
  }
  close(): void {
    this.source.close();
  }
}

/** What a helper can do. */
export interface HelperAbilities {
  names: Set<BStr>;
  /** Where it keeps the refs of the other end. */
  refspecs: Refspec[];
  importMarks: BStr | null;
  exportMarks: BStr | null;
}

const WITH_VALUE = /^(refspec|import-marks|export-marks) (.*)$/s;
const KNOWN = new Set(["fetch", "option", "push", "import", "bidi-import", "export", "check-connectivity", "signed-tags", "no-private-update", "connect", "stateless-connect", "get", "object-format"]);

/** A running `git remote-<name>`. */
export class HelperProcess {
  readonly out: Mixed;
  can: HelperAbilities = { names: new Set(), refspecs: [], importMarks: null, exportMarks: null };
  /** It serves a connection and takes no more commands. */
  connected = false;

  private constructor(
    private readonly by: Party,
    readonly name: BStr,
    private readonly link: Link,
  ) {
    this.out = new Mixed(link.source);
  }

  static async start(by: Party, name: BStr, args: readonly BStr[]): Promise<HelperProcess> {
    const { ctx, repo } = by;
    const env = repo ? { GIT_DIR: ctx.env["GIT_DIR"] ?? placeOf(repo.gitDir, repo.top) } : {};
    const fds = name === "fd" ? /^([0-9]+)(?:,([0-9]+))?/.exec(args[1] ?? "") : null;
    const link = await startProgram(ctx, ["git", `remote-${name}`, ...args], { shell: false, cls: `remote-${name}`, env: ctx.env["GIT_DIR"] === undefined ? env : {}, cwd: repo?.top ?? ctx.cwd, ...(fds ? { share: [Number(fds[1]), Number(fds[2] ?? fds[1])] } : {}) });
    const h = new HelperProcess(by, name, link);
    await h.introduce();
    return h;
  }

  private async introduce(): Promise<void> {
    const { can } = this;
    const { ctx } = this.by;
    await this.tell("capabilities\n");
    const specs: BStr[] = [];
    for (let l = await this.out.line(); l !== ""; l = await this.out.line()) {
      if (l === null) {
        await this.link.close();
        throw fatal(`remote helper '${this.name}' aborted session`, "REMOTE_ERROR");
      }
      const must = l.startsWith("*");
      const word = must ? l.slice(1) : l;
      const m = WITH_VALUE.exec(word);
      if (m) {
        if (m[1] === "refspec") specs.push(m[2]!);
        else if (m[1] === "import-marks") can.importMarks = m[2]!;
        else can.exportMarks = m[2]!;
      } else if (KNOWN.has(word)) can.names.add(word);
      else if (must) throw fatal(`unknown mandatory capability ${word}; this remote helper probably needs newer version of Git`, "UNSUPPORTED");
    }
    can.refspecs = parseRefspecs(specs, "fetch");
    if (!specs.length && ["import", "bidi-import", "export"].some((x) => can.names.has(x))) ctx.warning("this remote helper should implement refspec capability");
  }

  async tell(text: BStr): Promise<void> {
    await this.send(unbin(text));
  }
  async send(data: Uint8Array): Promise<void> {
    try {
      await this.link.sink.write(data);
    } catch (e) {
      // It has said why it went, and we notice when it does not answer.
      if ((e as { code?: string }).code !== "EPIPE") throw e;
    }
  }

  /** Its answer to a command. */
  async hear(): Promise<BStr> {
    const l = await this.out.line();
    if (l === null) throw new ExitError(DIED);
    return l;
  }

  async option(name: BStr, value: BStr): Promise<"ok" | "unsupported" | "error"> {
    if (!this.can.names.has("option")) return "unsupported";
    await this.tell(`option ${name} ${value}\n`);
    const r = await this.hear();
    if (r === "ok" || r === "unsupported") return r;
    if (!r.startsWith("error")) this.unexpected(r);
    return "error";
  }
  unexpected(line: BStr): void {
    this.by.ctx.warning(`${this.name} unexpectedly said: '${line}'`);
  }

  /** Have it connect us with a service; false when it cannot. */
  async connect(kind: "connect" | "stateless-connect", service: BStr): Promise<boolean> {
    await this.tell(`${kind} ${service}\n`);
    const r = await this.hear();
    if (r === "fallback") return false;
    if (r !== "") throw fatal(`unknown response to connect: ${r}`, "PROTOCOL_ERROR");
    return (this.connected = true);
  }

  /** The connection as a program that serves only us. */
  asLink(): Link {
    return { source: this.out, sink: this.link.sink, close: () => this.link.close() };
  }

  /** Let it go; without the usual goodbye when it broke off or is to do so. */
  async close(how?: "break"): Promise<number> {
    if (!how && !this.connected) await this.tell("\n");
    return this.link.close();
  }
}

/** A repository as seen from the directory where programs for it run. */
function placeOf(gitDir: BStr, top: BStr): BStr {
  if (gitDir === top) return ".";
  return gitDir === `${top}/.git` ? ".git" : gitDir;
}

/** Requests that stand alone, sent through a helper. Each answer ends in a mark of its own. */
export class StatelessChannel implements Channel {
  readonly stateless = true;
  reader: PacketReader;
  constructor(
    private readonly helper: HelperProcess,
    trace: PacketTrace | null,
  ) {
    this.reader = new PacketReader(helper.out, trace);
  }
  async send(request: Uint8Array): Promise<void> {
    await this.helper.send(request);
    this.reader = new PacketReader(new OneAnswer(this.helper.out), this.reader.trace);
  }
  open(): Promise<never> {
    return Promise.reject(fatal("remote helper cannot send this", "UNSUPPORTED"));
  }
  finish(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<number> {
    return this.helper.close();
  }
}

/** Packets up to the one that ends an answer. */
class OneAnswer implements ByteSource {
  private head = "";
  private left = 0;
  private over = false;
  constructor(private readonly from: ByteSource) {}

  async read(): Promise<Uint8Array | null> {
    if (this.over) return null;
    const c = await this.from.read();
    if (c === null) return null;
    for (let at = 0; at < c.length; ) {
      if (this.left > 0) {
        const n = Math.min(this.left, c.length - at);
        this.left -= n;
        at += n;
        continue;
      }
      this.head += String.fromCharCode(c[at++]!);
      if (this.head.length < 4) continue;
      const n = parseInt(this.head, 16);
      this.head = "";
      if (n === 2) {
        this.over = true;
        return c.subarray(0, at);
      }
      this.left = Math.max(0, n - 4);
    }
    return c;
  }
  close(): void {}
}
