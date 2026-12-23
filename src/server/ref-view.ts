import type { Oid } from "../objects/hash.js";
import type { RefRecord } from "../refs/backend.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { missingValue } from "../config/config.js";
import { fatal } from "../util/errors.js";
import { isValidRefName } from "../refs/names.js";

interface HideRule {
  prefix: BStr;
  /** "!": show what an earlier rule hides. */
  show: boolean;
  /** "^": compare with the name before the namespace is taken off. */
  full: boolean;
}

/** The refs a server lets its clients see: one namespace, without what transfer.hideRefs hides. */
export class RefView {
  /** Where the namespace lives, "" for the whole repository. */
  readonly base: BStr;
  private readonly rules: HideRule[] = [];

  constructor(
    readonly repo: Repository,
    section: "uploadpack" | "receive",
  ) {
    this.base = namespaceBase(repo.ctx.env["GIT_NAMESPACE"] ?? "");
    for (const e of repo.config.entries) {
      if (e.key !== "transfer.hiderefs" && e.key !== `${section}.hiderefs`) continue;
      if (e.value === null) throw missingValue(e);
      let v = e.value.replace(/\/+$/, "");
      const show = v.startsWith("!");
      if (show) v = v.slice(1);
      const full = v.startsWith("^");
      if (full) v = v.slice(1);
      this.rules.unshift({ prefix: v, show, full });
    }
  }

  get hides(): boolean {
    return this.rules.length > 0;
  }

  /** `name` is null for refs outside the namespace. */
  hidden(name: BStr | null, full: BStr): boolean {
    for (const r of this.rules) {
      const n = r.full ? full : name;
      if (n !== null && n.startsWith(r.prefix) && (n.length === r.prefix.length || n[r.prefix.length] === "/")) return !r.show;
    }
    return false;
  }

  /** Name inside the namespace, or null for refs of others. */
  strip(full: BStr): BStr | null {
    return full.startsWith(this.base) ? full.slice(this.base.length) : null;
  }

  head(): { oid: Oid | null; target: BStr | null } {
    const { refs } = this.repo;
    const target = refs.symref(this.base + "HEAD");
    return { oid: refs.resolve(this.base + "HEAD")?.oid ?? null, target: target === null ? null : (this.strip(target) ?? target) };
  }

  /** Visible refs by their name inside the namespace. Refs with contents that make no sense stand there with the null id. */
  list(prefix: BStr = "refs/"): (RefRecord & { oid: Oid })[] {
    const out: (RefRecord & { oid: Oid })[] = [];
    for (const r of this.repo.refs.list(this.base + prefix, { broken: true })) {
      if (r.broken && r.symref !== undefined) continue;
      const name = r.name.slice(this.base.length);
      if (this.rules.length && this.hidden(name, r.name)) continue;
      const symref = r.symref === undefined ? {} : { symref: this.strip(r.symref) ?? r.symref };
      out.push({ ...r, name, ...symref, ...(r.broken || r.oid === null ? { oid: this.repo.algo.nullOid, peeled: null } : { oid: r.oid }) });
    }
    return out;
  }
}

export function namespaceBase(ns: BStr): BStr {
  if (ns === "") return "";
  const base = ns
    .split("/")
    .filter((c) => c !== "")
    .map((c) => `refs/namespaces/${c}/`)
    .join("");
  if (!isValidRefName(base.slice(0, -1))) throw fatal(`bad git namespace path "${ns}"`);
  return base;
}
