import { checkSignature, signatureFormat, signBuffer, SigningError, splitSignature, type SignatureCheck } from "../commit/signature.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { SignRule } from "./settings.js";

/** Signatures of a commit by hash algorithm. */
export type Signatures = Map<string, BStr>;

const FORMATS = ["openpgp", "x509", "ssh"];

/** What a "gpgsig" command announces: "<hash algorithm> <kind of signature>". */
export function readSignatureKind(repo: Repository, spec: BStr): string {
  const space = spec.indexOf(" ");
  if (space < 0 || space === spec.length - 1) throw fatal(`expected gpgsig format: 'gpgsig <hash-algo> <signature-format>', got 'gpgsig ${spec}'`);
  const algo = spec.slice(0, space);
  const format = spec.slice(space + 1);
  if (algo !== "sha1" && algo !== "sha256") throw fatal(`unknown git hash algorithm in gpgsig: '${algo}'`);
  if (format === "unknown") repo.ctx.warning("'unknown' signature format in gpgsig");
  else if (!FORMATS.includes(format)) throw fatal(`invalid signature format in gpgsig: '${format}'`);
  return algo;
}

/** Decide about a signature before looking at it. False when it is to be left out. */
export function admitCommitSignature(repo: Repository, rule: SignRule): boolean {
  switch (rule.mode) {
    case "abort": throw fatal("encountered signed commit; use --signed-commits=<mode> to handle it");
    case "warn-verbatim": repo.ctx.warning("importing a commit signature verbatim"); return true;
    case "warn-strip": repo.ctx.warning("stripping a commit signature"); return false;
    case "strip": return false;
    default: return true;
  }
}

/** Add a signature unless there is one for the same algorithm. */
export function keepSignature(repo: Repository, all: Signatures, algo: string, signature: BStr): void {
  if (all.has(algo)) repo.ctx.warning(`multiple ${algo === "sha1" ? "SHA-1" : "SHA-256"} signatures found, ignoring additional signature`);
  else all.set(algo, signature);
}

const HEADERS: readonly [string, string][] = [["sha1", "gpgsig"], ["sha256", "gpgsig-sha256"]];

/** Header lines for the signatures. */
export function signatureLines(all: Signatures): BStr {
  return HEADERS.map(([algo, name]) => (all.has(algo) ? `${name} ${all.get(algo)!.replace(/\n/g, "\n ")}\n` : "")).join("");
}

/** How warnings tell which commit they are about: by the first line after its first paragraph. */
function subjectOf(message: BStr): BStr {
  const body = /\n\n\n*([^\n]*)/.exec(message)?.[1] ?? "";
  return body === "" ? "" : ` '${body.length > SUBJECT ? body.slice(0, SUBJECT) + "..." : body}'`;
}
const SUBJECT = 100;

function verdict(repo: Repository, payload: BStr, signature: BStr): SignatureCheck | null {
  if (signatureFormat(signature) === null) throw fatal(`bad/incompatible signature '${signature}'`);
  try {
    return checkSignature(repo, payload, signature);
  } catch {
    return null;
  }
}

function resign(repo: Repository, payload: BStr, key: BStr | null, what: string): BStr {
  try {
    return signBuffer(repo, payload, key);
  } catch (e) {
    if (e instanceof SigningError) throw fatal(`failed to sign ${what} object`);
    throw e;
  }
}

/** Apply the modes that depend on whether the signature fits the commit as it is now. */
export function reviewCommitSignatures(repo: Repository, rule: SignRule, all: Signatures, payload: BStr, message: BStr): void {
  if (all.size === 0 || !rule.mode.endsWith("-if-invalid")) return;
  const own = all.get(repo.algo.name);
  const c = own === undefined ? null : verdict(repo, payload, own);
  if (c?.valid) return;
  if (rule.mode === "abort-if-invalid") throw fatal("aborting due to invalid signature");
  const strip = rule.mode === "strip-if-invalid";
  repo.ctx.warning(`${strip ? "stripping" : "replacing"} invalid signature for commit${subjectOf(message)}\n  allegedly by ${c?.signer || "unknown"}`);
  all.clear();
  if (!strip) all.set(repo.algo.name, resign(repo, payload, rule.key, "commit"));
}

/** Treat the signature at the end of a tag's message. `head` is what the tag object holds before the message. */
export function reviewTagSignature(repo: Repository, rule: SignRule, name: BStr, head: BStr, message: BStr): BStr {
  const { payload, signature } = splitSignature(message);
  if (signature === "") return message;
  switch (rule.mode) {
    case "abort": throw fatal("encountered signed tag; use --signed-tags=<mode> to handle it");
    case "verbatim": return message;
    case "warn-verbatim":
      repo.ctx.warning(`importing a tag signature verbatim for tag '${name}'`);
      return message;
    case "warn-strip":
      repo.ctx.warning(`stripping a tag signature for tag '${name}'`);
      return payload;
    case "strip": return payload;
  }
  if (verdict(repo, head + payload, signature)?.valid) return message;
  if (rule.mode === "abort-if-invalid") throw fatal("aborting due to invalid signature");
  return rule.mode === "strip-if-invalid" ? payload : payload + resign(repo, head + payload, rule.key, "tag");
}
