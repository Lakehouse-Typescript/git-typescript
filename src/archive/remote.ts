import { runGit } from "../cli/nested.js";
import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { openServed } from "../server/served-repo.js";
import { inputSource } from "../server/wire.js";
import { connect } from "../transport/connect.js";
import { hungUp, PacketReader, PacketTrace, PacketWriter, sideband } from "../transport/pktline.js";
import { demultiplex, RemoteText } from "../transport/sideband.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Output } from "../util/io.js";
import { writeArchive } from "./write.js";

const MAX_ARGUMENTS = 63;

/** Let another repository make the archive. */
export async function fetchArchive(ctx: Context, config: Config, url: BStr, o: { program: BStr; cwd: BStr; args: readonly BStr[]; out: Output }): Promise<number> {
  const link = await connect(ctx, url, { config, service: "git-upload-archive", program: o.program, cwd: o.cwd, version: 0, who: "git" });
  const trace = new PacketTrace(ctx, "git");
  const reader = new PacketReader(link.source, trace);
  const w = new PacketWriter(trace);
  for (const a of o.args) w.line(`argument ${a}\n`);
  await link.sink.write(w.flush().take()).catch(() => {});
  const { text, mark } = await reader.line();
  if (mark === "eof") throw hungUp();
  if (text === null) throw fatal("git archive: expected ACK/NAK, got a flush packet");
  if (text !== "ACK") throw fatal(text.startsWith("NACK ") ? `git archive: NACK ${text.slice(5)}` : "git archive: protocol error");
  const next = await reader.read();
  if (next === null) throw hungUp();
  if (next !== "flush") throw fatal("git archive: expected a flush");
  const show = new RemoteText(ctx, config, url);
  const bands = demultiplex(ctx, reader, show, "archive");
  for (let b = await bands.read(); b !== null; b = await bands.read()) o.out.write(b);
  await link.close();
  return bands.failed ? 1 : 0;
}

/** Answer such a request: another program writes, and what it says goes out in bands. */
export async function serveArchive(ctx: Context, args: readonly BStr[]): Promise<void> {
  const trace = new PacketTrace(ctx, "git");
  const send = (data: Uint8Array): void => {
    ctx.stdout.write(data);
    ctx.stdout.flush();
  };
  send(new PacketWriter(trace).line("ACK\n").flush().take());
  const { status } = await runGit(ctx, ["upload-archive--writer", ...args], { stdin: "inherit", stdout: new Band(1, send), stderr: new Band(2, send) });
  if (status !== 0) {
    const message = "git upload-archive: archiver died with error";
    send(sideband(3, unbin(message)));
    throw fatal(`sent error to the client: ${message}`);
  }
  send(new PacketWriter(trace).flush().take());
}

/** Everything written goes into packets of one band. */
class Band implements Output {
  readonly isTTY = false;
  readonly fd = null;
  constructor(
    private readonly band: number,
    private readonly send: (data: Uint8Array) => void,
  ) {}
  write(data: BStr | Uint8Array): void {
    if (data.length) this.send(sideband(this.band, typeof data === "string" ? unbin(data) : data));
  }
  flush(): void {}
}

/** The program that does the work for another repository. */
export async function writeForClient(ctx: Context, dir: BStr): Promise<void> {
  const repo = openServed(ctx, dir, false);
  const reader = new PacketReader(inputSource(ctx.stdin), new PacketTrace(ctx, "git"));
  const args: BStr[] = [];
  for (;;) {
    const p = await reader.read();
    if (p === null) throw hungUp();
    if (typeof p === "string") break;
    if (args.length >= MAX_ARGUMENTS + 1) throw fatal(`Too many options (>${MAX_ARGUMENTS})`);
    const text = bin(p).replace(/\n$/, "");
    if (!text.startsWith("argument ")) throw fatal("'argument' token or flush expected");
    args.push(text.slice(9));
  }
  await writeArchive({ ctx: repo.ctx, config: repo.config, repo: () => repo, remote: true, out: repo.ctx.stdout }, args);
}

