import { hashAlgo } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { hungUp, PacketReader, PacketTrace, PacketWriter, pkt } from "../transport/pktline.js";
import { urlDecode, urlEncode } from "../transport/url.js";
import { isHex, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { fetchCommand } from "./fetch-command.js";
import { UploadSettings } from "./pack-request.js";
import { identityCaps } from "./protocol.js";
import { RefView } from "./ref-view.js";
import type { ServeOptions } from "./upload-pack.js";
import type { Wire } from "./wire.js";

/** One command of protocol 2 while it is being answered. */
export interface Request {
  repo: Repository;
  view: RefView;
  settings: UploadSettings;
  wire: Wire;
  trace: PacketTrace;
  /** Arguments after the delimiter, without their newlines. */
  args: AsyncIterable<BStr>;
  /** The client takes missing objects from remotes we told it about. */
  promisors: boolean;
}

/** Answer protocol 2 commands until the client has enough. */
export async function serve(repo: Repository, wire: Wire, o: ServeOptions): Promise<void> {
  const trace = new PacketTrace(repo.ctx, "upload-pack");
  const view = new RefView(repo, "uploadpack");
  const settings = new UploadSettings(repo);
  if (o.advertiseOnly || !o.stateless) {
    try {
      for (const c of capabilities(settings)) wire.write(new PacketWriter(trace).line(c + "\n").take());
    } finally {
      await wire.flush();
    }
    wire.write(new PacketWriter(trace).flush().take());
    await wire.flush();
  }
  if (o.advertiseOnly) return;
  const reader = new PacketReader(wire.source, trace);
  while (await one(reader, { repo, view, settings, wire, trace })) if (o.stateless) break;
}

type Command = (r: Request) => Promise<void> | void;

function commands(s: UploadSettings): Record<BStr, Command> {
  const { config } = s.repo;
  return {
    "ls-refs": listRefs,
    fetch: fetchCommand,
    ...(config.bool("transfer.advertiseobjectinfo") ? { "object-info": objectInfo } : {}),
    ...(config.bool("uploadpack.advertisebundleuris") ? { "bundle-uri": bundleUris } : {}),
  };
}

function* capabilities(s: UploadSettings): Generator<BStr> {
  const { repo } = s;
  const { config } = repo;
  const id = identityCaps(repo);
  yield "version 2";
  yield id.agent;
  yield unbornMode(repo) === "advertise" ? "ls-refs=unborn" : "ls-refs";
  yield ["fetch=shallow", "wait-for-done", s.allowFilter && "filter", s.allowRefInWant && "ref-in-want", s.allowSidebandAll && "sideband-all", s.packUris && "packfile-uris"].filter((x) => x).join(" ");
  yield "server-option";
  yield `object-format=${repo.algo.name}`;
  if (id.session) yield id.session;
  if (config.bool("transfer.advertiseobjectinfo")) yield "object-info=size type";
  if (config.bool("uploadpack.advertisebundleuris")) yield "bundle-uri";
  const promisors = promisorInfo(repo);
  if (promisors) yield `promisor-remote=${promisors}`;
}

function unbornMode(repo: Repository): "advertise" | "allow" | "ignore" {
  const v = repo.config.get("lsrefs.unborn");
  if (v === null) return "advertise";
  if (v !== "advertise" && v !== "allow" && v !== "ignore") throw fatal(`invalid value for 'lsrefs.unborn': '${v}'`);
  return v;
}

/** Our own promisor remotes, for clients that want to use them directly. */
function promisorInfo(repo: Repository): BStr | null {
  const { config } = repo;
  if (!config.bool("promisor.advertise")) return null;
  const fields = (config.get("promisor.sendfields") ?? "").split(/[, \t\n]+/).filter((f) => /^(partialclonefilter|token)$/i.test(f));
  const out: BStr[] = [];
  const enc = (v: BStr): BStr => urlEncode(v);
  for (const name of promisorRemotes(repo)) {
    const url = config.get(`remote.${name}.url`);
    if (url === null || url === "") continue;
    const parts = [`name=${enc(name)}`, `url=${enc(url)}`];
    for (const f of fields) {
      const full = f.toLowerCase() === "token" ? "token" : "partialCloneFilter";
      const v = config.get(`remote.${name}.${full.toLowerCase()}`);
      if (v) parts.push(`${full}=${enc(v)}`);
    }
    out.push(parts.join(","));
  }
  return out.length ? out.join(";") : null;
}

/** Remotes that hold the objects a partial clone left out. */
export function promisorRemotes(repo: Repository): BStr[] {
  const { config } = repo;
  const own = config.get("extensions.partialclone");
  const names = config.subsections("remote").filter((n) => n === own || config.bool(`remote.${n}.promisor`) || config.get(`remote.${n}.partialclonefilter`) !== null);
  // The one named by the repository format is asked last.
  return own === null ? names : [...names.filter((n) => n !== own), own];
}

/** Read and answer one request; false at the end of the conversation. */
async function one(reader: PacketReader, base: Omit<Request, "args" | "promisors">): Promise<boolean> {
  const known = commands(base.settings);
  const { repo } = base;
  let command: BStr | null = null;
  let promisors = false;
  let lines = 0;
  let mark;
  for (;;) {
    const l = await reader.line();
    mark = l.mark;
    if (l.text === null) break;
    lines++;
    const eq = l.text.indexOf("=");
    const key = eq < 0 ? l.text : l.text.slice(0, eq);
    const value = eq < 0 ? null : l.text.slice(eq + 1);
    if (key === "command" && value !== null) {
      if (command !== null) throw fatal(`command '${value}' requested after already requesting command '${command}'`);
      if (!(value in known)) throw fatal(`invalid command '${value}'`);
      command = value;
    } else if (key === "object-format") {
      const algo = hashAlgo(value ?? "");
      if (!algo) throw fatal(`unknown object format '${value ?? ""}'`);
      if (algo !== repo.algo) throw fatal(`mismatched object format: server ${repo.algo.name}; client ${algo.name}`);
    } else if (key === "session-id") {
      if (value) repo.ctx.trace.data("transfer", "client-sid", value);
    } else if (key === "promisor-remote" && value !== null) {
      promisors = acceptedPromisors(repo, value);
    } else if (key !== "agent" && key !== "server-option") {
      throw fatal(`unknown capability '${l.text}'`);
    }
  }
  if (!lines) return false;
  if (mark === "eof") throw hungUp();
  if (command === null) throw fatal("no command requested");
  await known[command]!({ ...base, args: argumentsOf(base.wire, reader, mark === "delim", command), promisors });
  await base.wire.flush();
  return true;
}

function acceptedPromisors(repo: Repository, value: BStr): boolean {
  const names = promisorRemotes(repo);
  let any = false;
  for (const raw of value.split(";")) {
    const name = urlDecode(raw);
    if (names.includes(name)) any = true;
    else repo.ctx.warning(`accepted promisor remote '${name}' not found`);
  }
  return any;
}

async function* argumentsOf(wire: Wire, reader: PacketReader, some: boolean, command: BStr): AsyncGenerator<BStr> {
  if (!some) return;
  for (;;) {
    const l = await reader.line();
    if (l.text === null) {
      if (l.mark === "flush") return;
      if (l.mark === "eof") throw hungUp();
      if (command === "ls-refs" || command === "fetch") throw fatal(`expected flush after ${command} arguments`);
      const why = `${command}: expected flush after arguments`;
      if (command === "object-info") wire.write(unbin(pkt(`ERR ${why}`)));
      throw fatal(why);
    }
    yield l.text;
  }
}

// ---- ls-refs

async function listRefs(r: Request): Promise<void> {
  const { view, repo } = r;
  const prefixes: BStr[] = [];
  let peel = false;
  let symrefs = false;
  let unborn = false;
  const unbornAllowed = unbornMode(repo) !== "ignore";
  for await (const a of r.args) {
    if (a === "peel") peel = true;
    else if (a === "symrefs") symrefs = true;
    else if (a === "unborn") unborn = unbornAllowed;
    else if (a.startsWith("ref-prefix ")) prefixes.push(a.slice(11));
    else throw fatal(`unexpected line: '${a}'`);
  }
  // So many prefixes hardly leave anything out, and would be slow to compare.
  const all = !prefixes.length || prefixes.length >= 65536;
  const wanted = (name: BStr): boolean => all || prefixes.some((p) => name.startsWith(p));
  const w = new PacketWriter(r.trace);
  const head = view.head();
  if (wanted("HEAD") && !view.hidden("HEAD", view.base + "HEAD")) {
    if (head.oid) w.line(`${head.oid} HEAD${symrefs && head.target !== null ? ` symref-target:${head.target}` : ""}\n`);
    else if (unborn && symrefs && head.target !== null) w.line(`unborn HEAD symref-target:${head.target}\n`);
  }
  for (const ref of view.list(all ? "refs/" : commonPrefix(prefixes))) {
    if (!wanted(ref.name)) continue;
    const target = symrefs && ref.symref !== undefined ? ` symref-target:${ref.symref}` : "";
    const peeled = peel ? (ref.peeled === undefined ? repo.peelTag(ref.oid!) : ref.peeled) : null;
    w.line(`${ref.oid} ${ref.name}${target}${peeled ? ` peeled:${peeled}` : ""}\n`);
    if (w.size > 65536) r.wire.write(w.take());
  }
  r.wire.write(w.flush().take());
}

/** Longest directory that holds everything the prefixes can name. */
function commonPrefix(list: readonly BStr[]): BStr {
  const refs = list.filter((p) => p.startsWith("refs/"));
  if (!refs.length) return "refs/";
  let p = refs[0]!;
  for (const x of refs) while (!x.startsWith(p)) p = p.slice(0, -1);
  return p.slice(0, p.lastIndexOf("/") + 1) || "refs/";
}

// ---- object-info

async function objectInfo(r: Request): Promise<void> {
  const { odb, algo } = r.repo;
  const w = new PacketWriter(r.trace);
  const names: BStr[] = [];
  const attrs = new Set<"size" | "type">();
  let problem: BStr | null = null;
  for await (const a of r.args) {
    if (problem) continue;
    if (a === "size" || a === "type") attrs.add(a);
    else if (a.startsWith("oid ")) names.push(a.slice(4));
    else problem = `object-info: unexpected line: '${a}'`;
  }
  for (const a of ["size", "type"] as const) if (attrs.has(a) && !problem) w.line(a);
  for (const oid of problem ? [] : names) {
    if (oid.length !== algo.hexsz || !isHex(oid)) {
      problem = `object-info: protocol error, expected to get oid, not '${oid}'`;
      break;
    }
    const i = odb.tryInfo(oid);
    const cols = i ? [attrs.has("size") && ` ${i.size}`, attrs.has("type") && ` ${i.type}`].filter((x) => x !== false) : [" "];
    w.line(oid + (attrs.size ? cols.join("") : ""));
  }
  r.wire.write(w.take());
  if (problem) r.wire.write(unbin(pkt(`ERR ${problem}`)));
  r.wire.write(w.flush().take());
}

// ---- bundle-uri

async function bundleUris(r: Request): Promise<void> {
  for await (const a of r.args) throw fatal(`bundle-uri: unexpected argument: '${a}'`);
  const w = new PacketWriter(r.trace);
  for (const e of r.repo.config.entries) if (e.key.startsWith("bundle.")) w.line(`${e.key}=${e.value ?? ""}`);
  r.wire.write(w.flush().take());
}
