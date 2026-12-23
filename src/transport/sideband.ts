import type { Config } from "../config/config.js";
import { urlSettings } from "../config/urlmatch.js";
import type { Context } from "../context.js";
import type { ByteSource } from "../platform/types.js";
import { bin, type BStr } from "../util/bytes.js";
import { autoColor, colorWhen, paint, parseColor } from "../util/color.js";
import { parseBool } from "../config/config.js";
import { GitError } from "../util/errors.js";
import type { PacketReader } from "./pktline.js";
import { hungUp } from "./pktline.js";

const KEYWORDS: Record<BStr, BStr> = { hint: "yellow", warning: "bold yellow", success: "bold green", error: "bold red" };

/** Final letters of the escape sequences that each keyword lets through. */
const SEQUENCES: Record<BStr, BStr> = { color: "m", cursor: "ABCDEFGHf", erase: "JKMPX" };

/** What the other side says to the user, shown line by line behind "remote: ". */
export class RemoteText {
  private line = "";
  private readonly colors = new Map<BStr, BStr>();
  private readonly suffix: BStr;
  /** Escape sequences to pass on; null passes everything. */
  private readonly allowed: RegExp | null;

  constructor(
    private readonly ctx: Context,
    config: Config,
    url: BStr | null = null,
  ) {
    const term = ctx.env["TERM"];
    this.suffix = ctx.stderr.isTTY && term !== undefined && term !== "dumb" ? "\x1b[K" : "        ";
    if (wantsColor(ctx, config)) {
      for (const [word, standard] of Object.entries(KEYWORDS)) this.colors.set(word, config.color(`color.remote.${word}`, parseColor(standard)!));
    }
    this.allowed = passable(ctx, config, url);
  }

  write(data: Uint8Array): void {
    let text = this.line + bin(data);
    let out = "";
    for (let m = /[\n\r]/.exec(text); m; m = /[\n\r]/.exec(text)) {
      const line = text.slice(0, m.index);
      out += `remote: ${this.dress(line)}${line === "" ? "" : this.suffix}${m[0]}`;
      text = text.slice(m.index + 1);
    }
    this.line = text;
    if (out !== "") this.ctx.err(out);
  }

  /** Show what came without a line end. */
  finish(): void {
    if (this.line === "") return;
    this.ctx.err(`remote: ${this.dress(this.line)}\n`);
    this.line = "";
  }

  private dress(line: BStr): BStr {
    const m = this.colors.size ? /^([ \t\v\f]*)(hint|warning|success|error)(?![A-Za-z0-9])/i.exec(line) : null;
    if (!m) return this.mask(line);
    return m[1]! + paint(this.colors.get(m[2]!.toLowerCase())!, m[2]!) + this.mask(line.slice(m[0].length));
  }

  private mask(s: BStr): BStr {
    if (!this.allowed) return s;
    return s.replace(this.allowed, (all, sequence: BStr | undefined) => (sequence !== undefined ? sequence : `^${String.fromCharCode(all.charCodeAt(0) ^ 64)}`));
  }
}

function wantsColor(ctx: Context, config: Config): boolean {
  const e = config.entry("color.remote") ?? config.entry("color.ui");
  const w = e ? colorWhen(e.value, e.key) : "auto";
  return w === "always" || (w === "auto" && autoColor(ctx, config, ctx.stderr));
}

/** Matches control characters, with the sequences to keep as a group; null when nothing is to be masked. */
function passable(ctx: Context, config: Config, url: BStr | null): RegExp | null {
  const e = url === null ? config.entry("sideband.allowcontrolcharacters") : (urlSettings(config, "sideband", url).get("allowcontrolcharacters")?.entry ?? null);
  let finals = SEQUENCES["color"]!;
  if (e) {
    const whole = e.value === null ? true : parseBool(e.value);
    if (whole === true) return null;
    finals = "";
    if (whole === null) {
      for (const word of e.value!.split(/[, \t]+/)) {
        const kind = SEQUENCES[word.toLowerCase()];
        if (kind !== undefined) finals += kind;
        else if (parseBool(word) === true && word !== "") return null;
        else if (word !== "" && parseBool(word) === null) ctx.warning(`unrecognized value for 'sideband.allowcontrolcharacters': '${word}'`);
      }
    }
  }
  return new RegExp(`${finals === "" ? "" : `(\\x1b\\[[0-9;:]*[${finals}])|`}[\\x00-\\x08\\x0b-\\x1f\\x7f]`, "g");
}

/** Band 1 of the packets that follow; band 2 is shown, and band 3 ends in an error. Reads up to the flush packet. */
export function demultiplex(reader: PacketReader, show: (text: Uint8Array) => void, o: { who: string; markers?: boolean } = { who: "fetch-pack" }): ByteSource {
  let over = false;
  return {
    async read(): Promise<Uint8Array | null> {
      while (!over) {
        const p = await reader.read();
        if (p === null) throw o.markers ? hungUp() : new GitError("PROTOCOL_ERROR", `${o.who}: unexpected disconnect while reading sideband packet`);
        if (typeof p === "string") {
          over = true;
          break;
        }
        const band = p[0];
        if (band === undefined) throw new GitError("PROTOCOL_ERROR", `${o.who}: protocol error: no band designator`);
        const data = p.subarray(1);
        if (band === 1) {
          if (data.length) return data;
        } else if (band === 2) show(data);
        else if (band === 3) throw new RemoteFailure(bin(data));
        else throw new GitError("PROTOCOL_ERROR", `${o.who}: protocol error: bad band #${band}`);
      }
      return null;
    },
    close: () => reader.close(),
  };
}

/** The other side gave up; its last words have to be shown as remote text. */
export class RemoteFailure extends GitError {
  constructor(readonly words: BStr) {
    super("REMOTE_ERROR", words);
  }
}
