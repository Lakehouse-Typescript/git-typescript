import type { HashAlgo, Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import { hungUp, type PacketReader } from "../transport/pktline.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/** What became of a ref, where that differs from what was asked. */
export interface PushOutcome {
  ref?: BStr;
  old?: Oid;
  new?: Oid;
  forced?: boolean;
}

export interface PushCommand {
  ref: BStr;
  old: Oid;
  new: Oid;
  /** Why it failed. */
  problem: BStr | null;
  /** Left to the proc-receive hook. */
  toHook: boolean;
  /** Another command changes the same ref. */
  alias: boolean;
  /** Asked to delete something that was not there. */
  nothing: boolean;
  outcomes: PushOutcome[];
}

export interface PushRequest {
  commands: PushCommand[];
  shallow: Oid[];
  features: Set<BStr>;
  /** Text of the push certificate. */
  certificate: BStr | null;
}

export const isDelete = (c: PushCommand): boolean => isNullOid(c.new);

function command(line: BStr, algo: HashAlgo): PushCommand {
  const { hexsz } = algo;
  const old = line.slice(0, hexsz);
  const now = line.slice(hexsz + 1, 2 * hexsz + 1);
  const hex = /^[0-9a-f]+$/;
  const wrong = (): Error => fatal(`protocol error: expected old/new/ref, got '${line}'`, "PROTOCOL_ERROR");
  if (old.length !== hexsz || now.length !== hexsz || !hex.test(old) || !hex.test(now) || line[hexsz] !== " " || line[2 * hexsz + 1] !== " ") throw wrong();
  return { ref: line.slice(2 * hexsz + 2), old, new: now, problem: null, toHook: false, alias: false, nothing: false, outcomes: [] };
}

/** Read what a client wants changed, up to the flush packet. */
export async function readPushRequest(reader: PacketReader, algo: HashAlgo): Promise<PushRequest> {
  const out: PushRequest = { commands: [], shallow: [], features: new Set(), certificate: null };
  for (;;) {
    let { text, mark } = await reader.line();
    if (mark === "eof") throw hungUp();
    if (text === null) return out;
    if (text.startsWith("shallow ")) {
      const oid = text.slice(8);
      if (oid.length !== algo.hexsz || !/^[0-9a-f]+$/.test(oid)) throw fatal(`protocol error: expected shallow sha, got '${oid}'`, "PROTOCOL_ERROR");
      out.shallow.push(oid);
      continue;
    }
    const nul = text.indexOf("\0");
    if (nul >= 0) {
      for (const f of text.slice(nul + 1).split(" ")) if (f) out.features.add(f);
      text = text.slice(0, nul);
      const format = [...out.features].find((f) => f.startsWith("object-format="))?.slice(14) ?? "sha1";
      if (format !== algo.name) throw fatal(`error: unsupported object format '${format}'`);
    }
    if (text === "push-cert") {
      if (out.commands.length) throw fatal("protocol error: got both push certificate and unsigned commands", "PROTOCOL_ERROR");
      out.certificate = await readCertificate(reader);
      out.commands.push(...certificateCommands(out.certificate, algo));
      continue;
    }
    if (out.certificate !== null) throw fatal("protocol error: got both push certificate and unsigned commands", "PROTOCOL_ERROR");
    out.commands.push(command(text, algo));
  }
}

async function readCertificate(reader: PacketReader): Promise<BStr> {
  let out = "";
  for (;;) {
    const { text, mark } = await reader.line();
    if (mark === "eof") throw hungUp();
    if (text === null) throw fatal("protocol error: got a flush packet inside a push certificate", "PROTOCOL_ERROR");
    if (text === "push-cert-end") return out;
    out += text + "\n";
  }
}

function certificateCommands(text: BStr, algo: HashAlgo): PushCommand[] {
  const start = text.indexOf("\n\n");
  if (start < 0) throw fatal("malformed push certificate");
  const end = text.search(/^-----BEGIN /m);
  return text
    .slice(start + 2, end < 0 ? text.length : end)
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => command(l, algo));
}

export async function readPushOptions(reader: PacketReader): Promise<BStr[]> {
  const out: BStr[] = [];
  for (;;) {
    const { text, mark } = await reader.line();
    if (mark === "eof") throw hungUp();
    if (text === null) return out;
    out.push(text);
  }
}
