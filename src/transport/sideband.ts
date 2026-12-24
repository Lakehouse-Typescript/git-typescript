import { missingValue, type Config } from "../config/config.js";
import { urlSettings } from "../config/urlmatch.js";
import type { Context } from "../context.js";
import type { ByteSource } from "../platform/types.js";
import { bin, toText, type BStr } from "../util/bytes.js";
import { autoColor, colorWhen, parseColor } from "../util/color.js";
import { parseBool } from "../config/config.js";
import { TELL_MS } from "../util/progress.js";
import type { PacketReader } from "./pktline.js";

const KEYWORDS: Record<BStr, BStr> = { hint: "yellow", warning: "bold yellow", success: "bold green", error: "bold red" };

/** Final letters of the escape sequences that each keyword lets through. */
const SEQUENCES: Record<BStr, BStr> = { color: "m", cursor: "ABCDEFGHf", erase: "JKMPX" };

/** What the other side says to the user, shown line by line behind "remote: ". */
export class RemoteText {
  private line = "";
  private told = 0;
  private readonly colors = new Map<BStr, BStr>();
  /** Clears the line that a progress bar may have left, before the text or behind it. */
  private readonly before: BStr;
  private readonly behind: BStr;
  constructor(
    private readonly ctx: Context,
    config: Config,
    private readonly masked: Masked = maskedFrom(ctx, config, null),
    /** Whether the user wants to see how the other side gets on. */
    private readonly progress = true,
  ) {
    const term = ctx.env["TERM"];
    const smart = ctx.stderr.isTTY && term !== undefined && term !== "dumb";
    this.before = smart ? "\x1b[Kremote: " : "remote: ";
    this.behind = smart ? "" : "        ";
    if (wantsColor(ctx, config)) {
      for (const [word, standard] of Object.entries(KEYWORDS)) {
        const e = config.entry(`color.remote.${word}`);
        if (e?.value === null) throw missingValue(e);
        const own = e ? parseColor(e.value!) : null;
        if (e && own === null) ctx.error(`invalid color value: ${e.value}`);
        this.colors.set(word, own ?? parseColor(standard)!);
      }
    }
  }

  write(data: Uint8Array): void {
    const { ctx } = this;
    let text = this.line + bin(data);
    let out = "";
    for (let m = /[\n\r]/.exec(text); m; m = /[\n\r]/.exec(text)) {
      const line = text.slice(0, m.index);
      const bar = this.tell(line);
      if (!bar && line !== "") ctx.onRemoteMessage?.(toText(line));
      if (!(ctx.onProgress && bar) || this.progress) out += `${this.before}${this.dress(line)}${line === "" ? "" : this.behind}${m[0]}`;
      text = text.slice(m.index + 1);
    }
    this.line = text;
    if (out !== "") ctx.err(out);
  }

  /** Pass on the state of a progress bar; false for a line that is something else. */
  private tell(line: BStr): boolean {
    if (!this.ctx.onProgress && !this.ctx.onRemoteMessage) return false;
    const m = /^([A-Z][^:%]*): +(?:\d+% \((\d+)\/(\d+)\)|(\d+))(?:, [^,]*)??(, done\.)?$/.exec(line);
    if (!m) return false;
    const now = this.ctx.platform.now();
    const finished = m[5] !== undefined;
    if (finished || now - this.told >= TELL_MS) {
      this.told = now;
      this.ctx.onProgress?.({ title: toText(m[1]!), done: Number(m[2] ?? m[4]), total: Number(m[3] ?? 0), finished, remote: true });
    }
    return true;
  }

  /** Show what came without a line end. */
  finish(): void {
    if (this.line === "") return;
    this.ctx.onRemoteMessage?.(toText(this.line));
    this.ctx.err(`${this.before}${this.dress(this.line)}\n`);
    this.line = "";
  }

  /** What the other side says before it hangs up. */
  last(data: Uint8Array): void {
    this.finish();
    this.ctx.onRemoteMessage?.(toText(bin(data)).trimEnd());
    this.ctx.err(`${this.before}${this.dress(bin(data))}\n`);
  }

  private dress(line: BStr): BStr {
    const m = this.colors.size ? /^([ \t\v\f]*)(hint|warning|success|error)(?![A-Za-z0-9])/i.exec(line) : null;
    if (!m) return this.mask(line);
    return m[1]! + `${this.colors.get(m[2]!.toLowerCase())!}${m[2]!}\x1b[m` + this.mask(line.slice(m[0].length));
  }

  private mask(s: BStr): BStr {
    if (!this.masked) return s;
    return s.replace(this.masked, (all, sequence: unknown) => (typeof sequence === "string" ? sequence : `^${String.fromCharCode(all.charCodeAt(0) ^ 64)}`));
  }
}

function wantsColor(ctx: Context, config: Config): boolean {
  const e = config.entry("color.remote") ?? config.entry("color.ui");
  const w = e ? colorWhen(e.value, e.key) : "auto";
  return w === "always" || (w === "auto" && autoColor(ctx, config, ctx.stderr));
}

/** Matches control characters, with the sequences to keep as a group; null when nothing is to be masked. */
export type Masked = RegExp | null;

export function maskedFrom(ctx: Context, config: Config, url: BStr | null): RegExp | null {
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
  return new RegExp(`${finals === "" ? "" : `(\\x1b\\[[0-9;:]*[${finals}])|`}[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]`, "g");
}

export interface Demultiplexed extends ByteSource {
  /** The bands ended with an error, which has been shown. */
  readonly failed: boolean;
}

/** Band 1 of the packets that follow, up to the flush packet. Band 2 is shown, and so is what goes wrong. */
export function demultiplex(ctx: Context, reader: PacketReader, show: RemoteText, who: string): Demultiplexed {
  let over = false;
  let failed = false;
  const trace = reader.trace;
  reader.voice = null;
  reader.trace = trace?.as("sideband") ?? null;
  const end = (): void => {
    over = true;
    reader.trace = trace;
    show.finish();
  };
  const stop = (complaint: BStr): void => {
    failed = true;
    end();
    ctx.err(complaint);
  };
  return {
    get failed() {
      return failed;
    },
    async read(): Promise<Uint8Array | null> {
      while (!over) {
        const p = await reader.read();
        if (p === null) stop(`${who}: unexpected disconnect while reading sideband packet\n`);
        else if (typeof p === "string") end();
        else {
          const data = p.subarray(1);
          switch (p[0]) {
            case undefined: stop(`${who}: protocol error: missing sideband designator\n`); break;
            case 1:
              if (data.length) return data;
              break;
            case 2: show.write(data); break;
            case 3:
              show.last(data);
              stop("");
              break;
            default: stop(`${who}: protocol error: bad band #${p[0]}\n`);
          }
        }
      }
      return null;
    },
    close: () => reader.close(),
  };
}
