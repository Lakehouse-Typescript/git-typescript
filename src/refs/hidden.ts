import type { Repository } from "../repository.js";
import { missingValue } from "../config/config.js";
import type { BStr } from "../util/bytes.js";

export type HiddenSection = "fetch" | "receive" | "uploadpack";

interface Rule {
  prefix: BStr;
  /** "!": show what an earlier rule hides. */
  show: boolean;
  /** "^": compare with the name before the namespace is taken off. */
  full: boolean;
}

/** What transfer.hideRefs and the setting of one kind of transfer hide. */
export class HiddenRefs {
  private readonly rules: Rule[] = [];
  private readonly namespace: BStr;

  constructor(repo: Repository, section: HiddenSection) {
    const ns = repo.ctx.env["GIT_NAMESPACE"] ?? "";
    this.namespace = ns.split("/").filter((p) => p !== "").map((p) => `refs/namespaces/${p}/`).join("");
    for (const e of repo.config.entries) {
      if (e.key !== "transfer.hiderefs" && e.key !== `${section}.hiderefs`) continue;
      if (e.value === null) throw missingValue(e);
      const m = /^(!?)(\^?)([^]*?)\/*$/.exec(e.value)!;
      this.rules.unshift({ show: m[1] !== "", full: m[2] !== "", prefix: m[3]! });
    }
  }

  hides(ref: BStr): boolean {
    const name = ref.startsWith(this.namespace) ? ref.slice(this.namespace.length) : null;
    for (const r of this.rules) {
      const n = r.full ? ref : name;
      if (n === null || !n.startsWith(r.prefix)) continue;
      if (n.length === r.prefix.length || n[r.prefix.length] === "/") return !r.show;
    }
    return false;
  }
}
