import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { readText } from "../util/fsutil.js";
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

  /** Full source names after the remote resolved short names and exclusions were applied. */
  static names(repo: Repository): Set<BStr> {
    const names = new Set<BStr>();
    for (const line of (readText(repo.ctx.fs, FetchHead.path(repo)) ?? "").split("\n")) {
      if (!line) continue;
      // A ref name cannot contain a space. The URL after " of " can contain any of these words.
      const m = /^[^\t]+\t[^\t]*\t(?:(branch|tag|remote-tracking branch) )?'([^ ]+)' of /.exec(line);
      if (!m) names.add("HEAD");
      else {
        const prefix = m[1] === "branch" ? "refs/heads/" : m[1] === "tag" ? "refs/tags/" : m[1] === "remote-tracking branch" ? "refs/remotes/" : "";
        names.add(prefix + m[2]);
      }
    }
    return names;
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
