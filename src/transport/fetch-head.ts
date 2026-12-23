import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { displayUrl } from "./fetch-table.js";
import type { FetchTarget } from "./ref-map.js";

/** The file that remembers what was fetched, for merge and others. */
export class FetchHead {
  private lines: BStr[] = [];

  constructor(
    private readonly repo: Repository,
    private readonly url: BStr,
    /** Whether anything is written at all. */
    readonly on: boolean,
  ) {}

  static path(repo: Repository): string {
    return repo.gitPath("FETCH_HEAD");
  }

  /** Forget earlier fetches. */
  static clear(repo: Repository): void {
    repo.ctx.fs.writeFile(FetchHead.path(repo), new Uint8Array());
  }

  add(t: FetchTarget): void {
    if (!this.on || t.use === "none") return;
    const [kind, what] = describe(t.name);
    const note = what === "" ? "" : `${kind === "" ? "" : kind + " "}'${what}' of `;
    this.lines.push(`${t.oid}\t${t.use === "merge" ? "" : "not-for-merge"}\t${note}${displayUrl(this.url).replace(/\n/g, "\\n")}\n`);
  }

  /** Add what came together to the file. */
  write(): void {
    if (!this.lines.length) return;
    this.repo.ctx.fs.writeFile(FetchHead.path(this.repo), unbin(this.lines.join("")), { flag: "a" });
    this.lines = [];
  }
}

/** Kind and short name of a ref on the server. */
export function describe(name: BStr): [kind: BStr, what: BStr] {
  if (name === "HEAD") return ["", ""];
  if (name.startsWith("refs/heads/")) return ["branch", name.slice(11)];
  if (name.startsWith("refs/tags/")) return ["tag", name.slice(10)];
  if (name.startsWith("refs/remotes/")) return ["remote-tracking branch", name.slice(13)];
  return ["", name];
}
