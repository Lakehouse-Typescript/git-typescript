import { badVariable, expandUser } from "../config/config.js";
import { splitIdent } from "../ident.js";
import { parseHeaders } from "../objects/commit.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import type { Context } from "../context.js";
import type { SpawnOptions, SpawnResult } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { bin, EMPTY, unbin, type BStr } from "../util/bytes.js";
import { strftime } from "../util/date.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { exists, removeFile } from "../util/fsutil.js";
import { splitCommand } from "../util/quote.js";
import { TempFile } from "../util/tempfile.js";
import { stripSpace } from "./message.js";

/** Signing with, and checking signatures by, the programs the user configured. */

export type SignatureFormat = "openpgp" | "x509" | "ssh";
export type TrustLevel = "undefined" | "never" | "marginal" | "fully" | "ultimate";
const TRUST: readonly string[] = ["undefined", "never", "marginal", "fully", "ultimate"];

export interface SignatureCheck {
  /** G good, B bad, U good with unknown validity, X expired, Y expired key, R revoked key, E cannot check, N none. */
  result: "G" | "B" | "U" | "X" | "Y" | "R" | "E" | "N";
  signer: BStr;
  key: BStr;
  fingerprint: BStr;
  primaryKey: BStr;
  trust: TrustLevel;
  /** The program accepted the signature and the trust level is high enough. */
  valid: boolean;
  /** Human-readable output, and the raw status lines. */
  output: BStr;
  raw: BStr;
}

/** The signing program said no; what it printed has been passed on already. */
export class SigningError extends GitError {
  constructor() {
    super("FATAL", "failed to write commit object");
  }
}

const MARKERS: readonly [BStr, SignatureFormat][] = [
  ["-----BEGIN PGP SIGNATURE-----", "openpgp"],
  ["-----BEGIN PGP MESSAGE-----", "openpgp"],
  ["-----BEGIN SIGNED MESSAGE-----", "x509"],
  ["-----BEGIN SSH SIGNATURE-----", "ssh"],
];
export function signatureFormat(signature: BStr): SignatureFormat | null {
  return MARKERS.find(([m]) => signature.startsWith(m))?.[1] ?? null;
}

/** Split text that ends in a signature, such as a signed tag. */
export function splitSignature(text: BStr): { payload: BStr; signature: BStr } {
  let start = text.length;
  for (let at = 0; at < text.length; ) {
    if (text[at] === "-" && signatureFormat(text.slice(at, at + 40))) start = at;
    const nl = text.indexOf("\n", at);
    if (nl < 0) break;
    at = nl + 1;
  }
  return { payload: text.slice(0, start), signature: text.slice(start) };
}

/** The same for a whole tag object. Signatures made for the other hash sit in its header and are not covered. */
export function splitTagSignature(tag: BStr): { payload: BStr; signature: BStr } {
  const { payload, signature } = splitSignature(tag);
  const end = payload.indexOf("\n\n") + 1;
  const header = payload.slice(0, end);
  if (!/^gpgsig(-sha256)? /m.test(header)) return { payload, signature };
  return { payload: header.replace(/^gpgsig(-sha256)? .*\n(?: .*\n)*/gm, "") + payload.slice(end), signature };
}

/** Header that holds the signature of a commit. */
export const signatureHeader = (algo: HashAlgo): BStr => (algo.name === "sha1" ? "gpgsig" : "gpgsig-sha256");

/** The signature inside a commit, and the text it covers. Null when the commit is not signed. */
export function splitCommitSignature(commit: BStr, algo: HashAlgo): { payload: BStr; signature: BStr } | null {
  const want = signatureHeader(algo) + " ";
  let signature = "";
  let payload = "";
  let found = false;
  let inside: "none" | "ours" | "other" = "none";
  let at = 0;
  while (at < commit.length) {
    let nl = commit.indexOf("\n", at);
    nl = nl < 0 ? commit.length : nl + 1;
    if (commit[at] === "\n") break;
    const line = commit.slice(at, nl);
    if (line[0] === " " && inside !== "none") {
      if (inside === "ours") signature += line.slice(1);
    } else if (line.startsWith(want)) {
      inside = "ours";
      found = true;
      signature += line.slice(want.length);
    } else if (line.startsWith("gpgsig ") || line.startsWith("gpgsig-sha256 ")) {
      inside = "other";
    } else {
      inside = "none";
      payload += line;
    }
    at = nl;
  }
  return found ? { payload: payload + commit.slice(at), signature } : null;
}

interface Settings {
  format: SignatureFormat;
  program: Record<SignatureFormat, BStr>;
  /** null when not configured. */
  minTrust: TrustLevel | null;
  signingKey: BStr | null;
}

function settings(repo: Repository): Settings {
  const { ctx } = repo;
  const s: Settings = { format: "openpgp", program: { openpgp: "gpg", x509: "gpgsm", ssh: "ssh-keygen" }, minTrust: null, signingKey: null };
  for (const e of repo.config.entries) {
    if (!e.key.startsWith("gpg.") && e.key !== "user.signingkey") continue;
    const known = ["user.signingkey", "gpg.format", "gpg.mintrustlevel", "gpg.program", "gpg.openpgp.program", "gpg.x509.program", "gpg.ssh.program"];
    if (!known.includes(e.key)) continue;
    const v = e.value;
    if (v === null) {
      ctx.error(`missing value for '${e.key}'`);
      throw badVariable(e);
    }
    const invalid = (): GitError => {
      ctx.error(`invalid value for '${e.key}': '${v}'`);
      return badVariable(e);
    };
    switch (e.key) {
      case "user.signingkey": s.signingKey = v; break;
      case "gpg.format":
        if (v !== "openpgp" && v !== "x509" && v !== "ssh") throw invalid();
        s.format = v;
        break;
      case "gpg.mintrustlevel": {
        const t = v.toLowerCase();
        if (!TRUST.includes(t)) throw invalid();
        s.minTrust = t as TrustLevel;
        break;
      }
      case "gpg.program": case "gpg.openpgp.program": s.program.openpgp = expandUser(v, ctx); break;
      case "gpg.x509.program": s.program.x509 = expandUser(v, ctx); break;
      case "gpg.ssh.program": s.program.ssh = expandUser(v, ctx); break;
    }
  }
  return s;
}

/** Run a program and collect both outputs; prints why when it cannot be started. */
function collect(repo: Repository, argv: BStr[], stdin?: BStr, o: SpawnOptions = {}): SpawnResult {
  const { ctx } = repo;
  if (argv[0] === "") {
    ctx.error("cannot run : No such file or directory");
    return { status: -1, signal: null, stdout: EMPTY, stderr: EMPTY, error: "ENOENT" };
  }
  const r = ctx.run(argv, { cwd: repo.workTree ?? ctx.cwd, stdin: stdin === undefined ? "ignore" : unbin(stdin), stdout: "pipe", stderr: "pipe", ...o });
  if (r.error !== undefined) ctx.cannotRun(argv[0]!, r.error);
  return r;
}

// ---- signing

/** Who signs when nothing else is configured: the committer, as "Name <email>". */
export function defaultSigner(repo: Repository): BStr {
  const id = repo.ident("committer");
  return `${id.name} <${id.email}>`;
}

/** Sign with the configured program. `key` null or "" uses user.signingKey or the committer. Throws SigningError. */
export function signBuffer(repo: Repository, data: BStr, key: BStr | null = null): BStr {
  const s = settings(repo);
  if (s.format === "ssh") return signSsh(repo, s, data, key || (s.signingKey ?? defaultSshKey(repo)));
  const { ctx } = repo;
  const r = collect(repo, [s.program[s.format], "--status-fd=2", "-bsau", key || (s.signingKey ?? defaultSigner(repo))], data);
  const status = bin(r.stderr);
  if (r.status !== 0 || !/^\[GNUPG:\] SIG_CREATED /m.test(status)) {
    ctx.error(`gpg failed to sign the data:\n${status === "" ? "(no gpg output)" : status}`);
    throw new SigningError();
  }
  return stripCr(bin(r.stdout));
}

const stripCr = (s: BStr): BStr => s.replace(/\r\n/g, "\n");

/** The public key itself, when a setting holds one instead of a file name. */
function literalKey(v: BStr): BStr | null {
  if (v.startsWith("key::")) return v.slice(5);
  return v.startsWith("ssh-") ? v : null;
}

function signSsh(repo: Repository, s: Settings, data: BStr, key: BStr): BStr {
  const { ctx } = repo;
  if (key === "") {
    ctx.error("user.signingKey needs to be set for ssh signing");
    throw new SigningError();
  }
  const literal = literalKey(key);
  const keyFile = literal === null ? null : TempFile.create(ctx, ".git_signing_key_tmp", literal);
  const input = TempFile.create(ctx, ".git_signing_buffer_tmp", data);
  const sigPath = input.path + ".sig";
  try {
    const file = keyFile?.path ?? (key.startsWith("~") ? (expandHome(repo, key) ?? key) : key);
    const r = collect(repo, [s.program.ssh, "-Y", "sign", "-n", "git", "-f", file, ...(keyFile ? ["-U"] : []), input.path], undefined, { stdout: "inherit" });
    if (r.status !== 0) {
      const text = bin(r.stderr);
      if (text.includes("usage:")) ctx.error("ssh-keygen -Y sign is needed for ssh signing (available in openssh version 8.2p1+)");
      ctx.error(text);
      throw new SigningError();
    }
    try {
      return stripCr(bin(ctx.fs.readFile(sigPath)));
    } catch (e) {
      ctx.error(`failed reading ssh signing data buffer from '${sigPath}': ${strerror(e)}`);
      throw new SigningError();
    }
  } finally {
    keyFile?.remove();
    input.remove();
    removeFile(ctx.fs, sigPath);
  }
}

function expandHome(repo: Repository, p: BStr): BStr | null {
  const { ctx } = repo;
  const slash = p.indexOf("/");
  const who = p.slice(1, slash < 0 ? p.length : slash);
  const home = who === "" ? ctx.home() : ctx.homeOf(who);
  return home === null ? null : home + (slash < 0 ? "" : p.slice(slash));
}

/** First key named by gpg.ssh.defaultKeyCommand; "" when it does not name one. */
function defaultSshKey(repo: Repository): BStr {
  const { ctx } = repo;
  const cmd = repo.config.get("gpg.ssh.defaultkeycommand");
  if (cmd === null) throw fatal("either user.signingkey or gpg.ssh.defaultKeyCommand needs to be configured", "CONFIG_INVALID");
  const r = collect(repo, splitCommand(cmd) ?? [""]);
  const [out, err] = [bin(r.stdout), bin(r.stderr)];
  if (r.status !== 0) {
    ctx.warning(`gpg.ssh.defaultKeyCommand failed: ${err} ${out}`);
    return "";
  }
  const first = out.split("\n", 1)[0]!;
  if (literalKey(first) !== null) return first;
  ctx.warning(`gpg.ssh.defaultKeyCommand succeeded but returned no keys: ${err} ${out}`);
  return "";
}

/** Short name of the signing key for people, as used in push certificates. */
export function signingKeyId(repo: Repository): BStr {
  const s = settings(repo);
  if (s.format !== "ssh") return s.signingKey ?? defaultSigner(repo);
  const key = s.signingKey ?? defaultSshKey(repo);
  const literal = literalKey(key);
  const r = literal === null ? collect(repo, [s.program.ssh, "-lf", key]) : collect(repo, [s.program.ssh, "-lf", "-"], literal);
  if (r.status !== 0) throw fatal(`failed to get the ssh fingerprint for key '${key}'`);
  const id = bin(r.stdout).split(" ")[1];
  if (!id) throw fatal(`failed to get the ssh fingerprint for key '${key}'`);
  return id;
}

// ---- checking

class NoSignatureFile extends GitError {}

const signatureFile = (ctx: Context, signature: BStr): TempFile =>
  TempFile.create(ctx, ".git_vtag_tmp", signature, undefined, (_, why) => new NoSignatureFile("FATAL", `could not create temporary file: ${why}`));

const blank = (): SignatureCheck => ({ result: "N", signer: "", key: "", fingerprint: "", primaryKey: "", trust: "undefined", valid: false, output: "", raw: "" });

export function checkSignature(repo: Repository, payload: BStr, signature: BStr): SignatureCheck {
  const s = settings(repo);
  const format = signatureFormat(signature);
  const c = blank();
  if (format === null) throw fatal("bad/incompatible signature");
  let accepted = false;
  try {
    accepted = format === "ssh" ? checkSsh(repo, s, c, payload, signature) : checkGpg(repo, s, format, c, payload, signature);
  } catch (e) {
    if (!(e instanceof NoSignatureFile)) throw e;
    repo.ctx.error(e.message);
  }
  c.valid = accepted && (c.result === "G" || c.result === "U") && meetsTrust(c, s.minTrust ?? "undefined");
  return c;
}

export function meetsTrust(c: SignatureCheck, least: TrustLevel): boolean {
  return TRUST.indexOf(c.trust) >= TRUST.indexOf(least);
}
/** gpg.minTrustLevel, or null when it is not set. */
export function minTrustLevel(repo: Repository): TrustLevel | null {
  return settings(repo).minTrust;
}

/** Check the signature of a commit; result "N" when it has none. */
export function checkCommitSignature(repo: Repository, commit: BStr): SignatureCheck & { payload: BStr } {
  const p = splitCommitSignature(commit, repo.algo);
  return p ? { ...checkSignature(repo, p.payload, p.signature), payload: p.payload } : { ...blank(), payload: "" };
}

/** Print a verdict the way verify-commit and verify-tag do. */
/** Refuse a commit without a good signature by somebody who is trusted. */
export function requireSignature(repo: Repository, commit: Oid, verbosity: number): void {
  const c = checkCommitSignature(repo, bin(repo.odb.read(commit, "commit").data));
  const id = revisions(repo).abbrev(commit);
  const good = c.result === "G" || c.result === "U";
  if (good && !meetsTrust(c, minTrustLevel(repo) ?? "marginal")) throw fatal(`Commit ${id} has an untrusted GPG signature, allegedly by ${c.signer}.`);
  if (c.result === "B") throw fatal(`Commit ${id} has a bad GPG signature allegedly by ${c.signer}.`);
  if (!good) throw fatal(`Commit ${id} does not have a GPG signature.`);
  if (verbosity >= 0) repo.ctx.out(`Commit ${id} has a good GPG signature by ${c.signer}\n`);
}

export function reportSignature(repo: Repository, c: SignatureCheck & { payload: BStr }, o: { verbose?: boolean; raw?: boolean } = {}): void {
  const { ctx } = repo;
  if (o.verbose) ctx.out(c.payload);
  ctx.err(o.raw ? c.raw : c.output);
}

const KINDS: Record<string, SignatureCheck["result"]> = { GOODSIG: "G", BADSIG: "B", EXPSIG: "X", EXPKEYSIG: "Y", REVKEYSIG: "R", ERRSIG: "E" };

/** Read the machine-readable lines of gpg and gpgsm. */
function readStatus(c: SignatureCheck, text: BStr): void {
  const PREFIX = "[GNUPG:] ";
  let verdicts = 0;
  // Fields end at a blank, which on a malformed line may only come much later.
  const word = (at: number): [BStr, number] => {
    const sp = text.indexOf(" ", at);
    const e = sp < 0 ? text.length : sp;
    return [text.slice(at, e), e];
  };
  const eol = (at: number): number => {
    const nl = text.indexOf("\n", at);
    return nl < 0 ? text.length : nl;
  };
  const broken = (): void => {
    c.result = "E";
    c.key = c.signer = c.fingerprint = c.primaryKey = "";
  };
  for (let at = 0; at < text.length; at = eol(at) + 1) {
    if (!text.startsWith(PREFIX, at)) continue;
    const from = at + PREFIX.length;
    const line = text.slice(from, eol(at));
    const name = /^[A-Z]+/.exec(line)?.[0] ?? "";
    const kind = KINDS[name];
    if (kind && line[name.length] === " ") {
      if (++verdicts > 1) return broken();
      c.result = kind;
      const [key, end] = word(from + name.length + 1);
      c.key = key;
      if (kind !== "E" && end < text.length) c.signer = text.slice(end + 1, eol(end + 1));
    } else if (line.startsWith("VALIDSIG ")) {
      let [fingerprint, end] = word(from + 9);
      c.fingerprint = fingerprint;
      const stop = eol(from);
      let left = 9;
      while (left > 0 && end < stop) {
        const next = text.indexOf(" ", end + 1);
        left--;
        if (left === 0) break;
        if (next < 0 || next >= stop) break;
        end = next;
      }
      if (left === 0) c.primaryKey = text.slice(end + 1, stop);
    } else if (line.startsWith("TRUST_")) {
      const level = line.slice(6).split(" ")[0]!.toLowerCase();
      if (!TRUST.includes(level)) return broken();
      c.trust = level as TrustLevel;
    }
  }
}

function checkGpg(repo: Repository, s: Settings, format: "openpgp" | "x509", c: SignatureCheck, payload: BStr, signature: BStr): boolean {
  using file = signatureFile(repo.ctx, signature);
  const extra = format === "openpgp" ? ["--keyid-format=long"] : [];
  const r = collect(repo, [s.program[format], ...extra, "--status-fd=1", "--verify", file.path, "-"], payload);
  c.raw = bin(r.stdout);
  c.output = bin(r.stderr);
  readStatus(c, c.raw);
  if (c.result === "G" && (c.trust === "undefined" || c.trust === "never")) c.result = "U";
  return r.status === 0 && c.raw.includes("\n[GNUPG:] GOODSIG ");
}

/** When the signed text says it was made, for keys that are valid only for a time. */
function payloadTime(repo: Repository, payload: BStr): BStr | null {
  const h = parseHeaders(payload).headers.find((x) => x.key === "committer" || x.key === "tagger" || x.key === "pusher");
  const date = h ? splitIdent(h.value)?.date : null;
  if (!date) return null;
  const tz = repo.ctx.clock.offset(date.time);
  return strftime("%Y%m%d%H%M%S", new Date((date.time + tz * 60) * 1000), tz, "", date.time);
}

function checkSsh(repo: Repository, s: Settings, c: SignatureCheck, payload: BStr, signature: BStr): boolean {
  const { ctx, config } = repo;
  const allowed = config.path("gpg.ssh.allowedsignersfile", ctx);
  if (allowed === null) {
    ctx.error("gpg.ssh.allowedSignersFile needs to be configured and exist for ssh signature verification");
    return false;
  }
  const program = s.program.ssh;
  const when = payloadTime(repo, payload);
  const time = when === null ? [] : [`-Overify-time=${when}`];
  using file = signatureFile(ctx, signature);
  const find = collect(repo, [program, "-Y", "find-principals", "-f", allowed, "-s", file.path, ...time]);
  const found = bin(find.stdout);
  const notes = bin(find.stderr);
  if (find.status !== 0 && notes.includes("usage:")) {
    ctx.error("ssh-keygen -Y find-principals/verify is needed for ssh signature verification (available in openssh version 8.2p1+)");
    return false;
  }
  let run: SpawnResult | null = null;
  let ok = false;
  if (find.status !== 0 || found === "") {
    run = collect(repo, [program, "-Y", "check-novalidate", "-n", "git", "-s", file.path, ...time], payload);
  } else {
    const revoked = config.path("gpg.ssh.revocationfile", ctx);
    let revocation: BStr[] = [];
    if (revoked) {
      if (exists(ctx.fs, repo.workTree !== null && revoked[0] !== "/" ? `${repo.workTree}/${revoked}` : ctx.abs(revoked))) revocation = ["-r", revoked];
      else ctx.warning(`ssh signing revocation file configured but not found: ${revoked}`);
    }
    for (const line of found.split("\n")) {
      if (line === "") continue;
      const principal = line.replace(/\r$/, "");
      run = collect(repo, [program, "-Y", "verify", "-n", "git", "-f", allowed, "-I", principal, "-s", file.path, ...time, ...revocation], payload);
      ok = run.status === 0 && bin(run.stdout, 0, 4) === "Good";
      if (ok) break;
    }
  }
  c.raw = c.output = stripSpace(bin(run?.stdout ?? EMPTY)) + notes + stripSpace(bin(run?.stderr ?? EMPTY));
  readSshVerdict(c, c.output);
  return ok;
}

/** `Good "git" signature for <principal> with <type> key <fingerprint>` */
function readSshVerdict(c: SignatureCheck, text: BStr): void {
  c.result = "B";
  c.trust = "never";
  const line = text.split("\n", 1)[0]!;
  const trusted = 'Good "git" signature for ';
  let rest: BStr;
  if (line.startsWith(trusted)) {
    const at = line.lastIndexOf(" with ");
    if (at < trusted.length) return;
    c.result = "G";
    c.trust = "fully";
    c.signer = line.slice(trusted.length, at);
    rest = line.slice(at + 6);
  } else if (line.startsWith('Good "git" signature with ')) {
    c.result = "G";
    c.trust = "undefined";
    rest = line.slice(26);
  } else return;
  const key = rest.indexOf("key ");
  if (key < 0) {
    c.result = "B";
    c.trust = "never";
    c.signer = "";
    return;
  }
  c.fingerprint = c.key = rest.slice(key + 4);
  if (c.trust === "undefined") c.result = "U";
}

