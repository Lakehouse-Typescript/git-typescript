import { checkSignature, splitSignature } from "../commit/signature.js";
import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";

/** Nonces that prove that a push certificate was made for this server, now. */
export class NonceMaker {
  readonly issued: BStr | null;
  private readonly seed: BStr | null;
  constructor(private readonly repo: Repository) {
    this.seed = repo.config.get("receive.certnonceseed");
    this.issued = this.seed === null ? null : this.make(repo.ctx.clock.now());
  }

  private make(stamp: number): BStr {
    const { platform } = this.repo.ctx;
    return `${stamp}-${platform.hmac(this.repo.algo.name, unbin(this.seed!), unbin(`${this.repo.gitDir}:${stamp}`))}`;
  }

  /** Judge the nonce of a certificate. `stateless` allows for one issued by an earlier process. */
  judge(given: BStr | null, stateless: boolean): Record<string, BStr> {
    if (this.issued === null) return {};
    const say = (status: BStr, more: Record<string, BStr> = {}): Record<string, BStr> => ({ GIT_PUSH_CERT_NONCE: this.issued!, GIT_PUSH_CERT_NONCE_STATUS: status, ...more });
    if (given === null) return say("MISSING");
    if (given === this.issued) return say("OK");
    const m = /^(\d+)-/.exec(given);
    if (!stateless || !m) return say("BAD");
    const stamp = Number(m[1]);
    if (this.make(stamp) !== given) return say("BAD");
    const slop = Number(/^\d+/.exec(this.issued)![0]) - stamp;
    const allowed = this.repo.config.int("receive.certnonceslop", 0);
    // Close enough: as good as the one we would have issued.
    if (Math.abs(slop) <= allowed) return { ...say("OK"), GIT_PUSH_CERT_NONCE: given };
    return say("SLOP", { GIT_PUSH_CERT_NONCE_SLOP: String(-slop) });
  }
}

export function certificateHeader(text: BStr, name: BStr): BStr[] {
  const head = text.slice(0, text.indexOf("\n\n") + 1);
  return head.split("\n").filter((l) => l.startsWith(name + " ")).map((l) => l.slice(name.length + 1));
}

/** Store the certificate, check it, and describe it to hooks. */
export function certificateEnv(store: Repository, text: BStr, nonces: NonceMaker, stateless: boolean): Record<string, BStr> {
  const oid = store.odb.write("blob", unbin(text));
  const { payload, signature } = splitSignature(text);
  const c = signature ? checkSignature(store, payload, signature) : null;
  return {
    GIT_PUSH_CERT: oid,
    GIT_PUSH_CERT_SIGNER: c?.signer ?? "",
    GIT_PUSH_CERT_KEY: c?.key ?? "",
    GIT_PUSH_CERT_STATUS: c?.result ?? "N",
    ...nonces.judge(certificateHeader(text, "nonce")[0] ?? null, stateless),
  };
}
