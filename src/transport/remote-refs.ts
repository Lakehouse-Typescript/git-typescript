import type { Context } from "../context.js";
import { hashAlgo, SHA1, type HashAlgo, type Oid } from "../objects/hash.js";
import { isValidRefName } from "../refs/names.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { ProtocolVersion } from "./connect.js";
import { hungUp, type PacketReader } from "./pktline.js";

/** What a server says about itself and its refs when a conversation starts. */

export interface RemoteRef {
  name: BStr;
  /** The null id for a HEAD on an unborn branch. */
  oid: Oid;
  /** The other end cannot tell the value before the ref is fetched. */
  pending?: boolean;
  /** For symbolic refs, when the server tells. */
  target?: BStr;
  /** What an annotated tag points at in the end. */
  peeled?: Oid;
}

/** Words such as "side-band-64k" and "agent=git/2.0". */
export class Capabilities {
  constructor(readonly words: readonly BStr[]) {}
  has(name: BStr): boolean {
    return this.words.some((w) => w === name || w.startsWith(name + "="));
  }
  get(name: BStr): BStr | null {
    return this.words.find((w) => w.startsWith(name + "="))?.slice(name.length + 1) ?? null;
  }
  all(name: BStr): BStr[] {
    return this.words.filter((w) => w.startsWith(name + "=")).map((w) => w.slice(name.length + 1));
  }
  /** Whether a value that is a list of words holds one. */
  lists(name: BStr, feature: BStr): boolean {
    return (this.get(name) ?? "").split(" ").includes(feature);
  }
}

export interface Greeting {
  version: ProtocolVersion;
  caps: Capabilities;
  algo: HashAlgo;
  /** Only with versions 0 and 1; version 2 answers a request for them. */
  refs: RemoteRef[];
  /** Ends of the server's own history when that is shallow. */
  shallow: Oid[];
}

export function noAccess(): GitError {
  return new GitError("REMOTE_ERROR", "Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.");
}

export async function readGreeting(reader: PacketReader, o: { push?: boolean } = {}): Promise<Greeting> {
  let version: ProtocolVersion = 0;
  const first = await reader.peek().catch((e: unknown) => {
    throw e instanceof GitError && e.message === hungUp().message ? noAccess() : e;
  });
  if (first === null) throw noAccess();
  if (typeof first !== "string") {
    const text = lineOf(first);
    const m = /^version ([0-9]+)$/.exec(text);
    if (m) {
      if (m[1] !== "1" && m[1] !== "2") throw new GitError("PROTOCOL_ERROR", `server is speaking an unknown protocol`);
      version = m[1] === "1" ? 1 : 2;
      await reader.read();
    }
  }
  if (version === 2) return readCapabilities(reader);
  return readClassic(reader, version, !!o.push);
}

const lineOf = (p: Uint8Array): BStr => {
  let s = "";
  for (const c of p) s += String.fromCharCode(c);
  return s.endsWith("\n") ? s.slice(0, -1) : s;
};

async function readCapabilities(reader: PacketReader): Promise<Greeting> {
  const words: BStr[] = [];
  for (;;) {
    const l = await reader.line();
    if (l.text !== null) words.push(l.text);
    else if (l.mark === "flush") break;
    else throw new GitError("PROTOCOL_ERROR", "expected flush after capabilities");
  }
  const caps = new Capabilities(words);
  return { version: 2, caps, algo: algoOf(caps), refs: [], shallow: [] };
}

function algoOf(caps: Capabilities): HashAlgo {
  const name = caps.get("object-format");
  if (name === null) return SHA1;
  const algo = hashAlgo(name);
  if (!algo) throw new GitError("PROTOCOL_ERROR", `unknown object format '${name}' specified by server`);
  return algo;
}

async function readClassic(reader: PacketReader, version: ProtocolVersion, push: boolean): Promise<Greeting> {
  let caps = new Capabilities([]);
  let algo = SHA1;
  const refs: RemoteRef[] = [];
  const shallow: Oid[] = [];
  let started = false;
  for (;;) {
    const l = await reader.line().catch((e: unknown) => {
      throw e instanceof GitError && e.message === hungUp().message ? new GitError("PROTOCOL_ERROR", "the remote end hung up upon initial contact") : e;
    });
    if (l.text === null) {
      if (l.mark === "flush") break;
      if (l.mark === "eof") throw started ? new GitError("PROTOCOL_ERROR", "the remote end hung up upon initial contact") : noAccess();
      throw new GitError("PROTOCOL_ERROR", "invalid packet");
    }
    let { text } = l;
    if (!started) {
      started = true;
      const nul = text.indexOf("\0");
      if (nul >= 0) {
        caps = new Capabilities(text.slice(nul + 1).split(" ").filter((w) => w !== ""));
        algo = algoOf(caps);
        text = text.slice(0, nul);
      }
    }
    if (text.startsWith("shallow ")) {
      shallow.push(text.slice(8));
      continue;
    }
    const oid = text.slice(0, algo.hexsz);
    const name = text.slice(algo.hexsz + 1);
    if (oid.length !== algo.hexsz || !/^[0-9a-f]+$/.test(oid) || text[algo.hexsz] !== " ") throw new GitError("PROTOCOL_ERROR", `protocol error: unexpected '${text}'`);
    if (name === "capabilities^{}" || name === ".have" && !push) continue;
    if (name.endsWith("^{}")) {
      const of = refs[refs.length - 1];
      if (of?.name === name.slice(0, -3)) of.peeled = oid;
      continue;
    }
    refs.push({ name, oid });
  }
  for (const s of caps.all("symref")) {
    const colon = s.indexOf(":");
    const ref = refs.find((r) => r.name === s.slice(0, colon));
    if (ref && isValidRefName(s.slice(colon + 1), { onelevel: true })) ref.target = s.slice(colon + 1);
  }
  return { version, caps, algo, refs, shallow };
}

/** One line of an answer to ls-refs. */
export function parseRefLine(ctx: Context, line: BStr, algo: HashAlgo): RemoteRef {
  const [oid = "", name = "", ...more] = line.split(" ");
  const bad = (): GitError => new GitError("PROTOCOL_ERROR", `invalid ls-refs response: ${line}`);
  if (name === "") throw bad();
  const ref: RemoteRef = { name, oid };
  if (oid === "unborn") ref.oid = algo.nullOid;
  else if (oid.length !== algo.hexsz || !/^[0-9a-f]+$/.test(oid)) throw bad();
  for (const m of more) {
    if (m.startsWith("symref-target:")) {
      const target = m.slice(14);
      if (target.startsWith("refs/") && isValidRefName(target)) ref.target = target;
      else ctx.warning(`remote advertised invalid symref-target '${target}', ignoring`);
    }
    else if (m.startsWith("peeled:")) {
      ref.peeled = m.slice(7);
      if (ref.peeled.length !== algo.hexsz || !/^[0-9a-f]+$/.test(ref.peeled)) throw bad();
    }
  }
  return ref;
}
