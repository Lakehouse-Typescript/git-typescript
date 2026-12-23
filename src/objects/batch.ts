import { mailmap } from "../mailmap.js";
import type { Repository } from "../repository.js";
import type { FilterSpec } from "../revision/filter.js";
import { revisions } from "../revision/parse.js";
import type { InfoField, RemoteInfo } from "../transport/object-info.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { fieldFormat } from "../util/fields.js";
import { BlobView } from "../worktree/blob-view.js";
import type { Oid } from "./hash.js";
import type { FullObjectInfo } from "./odb.js";
import { readForShow } from "./show.js";
import { followInTree } from "./tree-links.js";
import { MODE_FILE, MODE_GITLINK, modeStr } from "./tree.js";

export interface BatchOptions {
  /** Null for the usual name, type and size. */
  format: BStr | null;
  /** Ends every line and every content. */
  end: BStr;
  convert: "textconv" | "filters" | null;
  followLinks: boolean;
  filter: FilterSpec | null;
  useMailmap: boolean;
}

interface Shown {
  readonly oid: Oid;
  readonly mode: BStr;
  readonly rest: BStr;
  readonly type: BStr;
  readonly size: BStr;
  readonly disk: BStr;
  readonly base: BStr;
}

type Field = keyof Shown;
const FIELDS: Record<BStr, Field> = {
  objectname: "oid",
  objectmode: "mode",
  objecttype: "type",
  objectsize: "size",
  "objectsize:disk": "disk",
  deltabase: "base",
  rest: "rest",
};

/** Prints objects one after the other, in a format of the caller's choice. */
export class BatchPrinter {
  useMailmap: boolean;
  /** Fields that the format mentions. */
  private readonly used = new Set<Field>();
  private readonly line: (x: Shown) => BStr;
  private readonly needsInfo: boolean;
  private readonly view: BlobView;

  constructor(
    private readonly repo: Repository,
    private readonly o: BatchOptions,
  ) {
    this.useMailmap = o.useMailmap;
    this.view = new BlobView(repo);
    this.line = fieldFormat<Shown>(
      o.format ?? "%(objectname) %(objecttype) %(objectsize)",
      "cat-file",
      (name) => {
        const f = Object.hasOwn(FIELDS, name) ? FIELDS[name]! : null;
        if (f === null) return null;
        this.used.add(f);
        return (x) => x[f];
      },
      true,
    );
    this.needsInfo = (["type", "size", "disk", "base"] as const).some((f) => this.used.has(f));
  }

  /** Whether the name of an object ends at the first space and more may follow. */
  get splits(): boolean {
    return this.used.has("rest") || this.o.convert !== null;
  }

  /** An object that somebody asked for by name. */
  named(name: BStr, rest: BStr, contents: boolean): void {
    const { repo, o } = this;
    if (o.followLinks) {
      const at = revisions(repo).place(name, { idsOnly: true });
      if (at) {
        const f = followInTree(repo, at.tree, at.path);
        if (f.kind === "found") this.show(name, f.oid, f.mode, rest, contents);
        else if (f.kind === "missing") this.say(`${name} missing`);
        else if (f.kind === "outside") this.say(`symlink ${f.target.length}`, f.target);
        else this.say(`${f.kind} ${name.length}`, name);
        return;
      }
    }
    const found = revisions(repo).find(name, { idsOnly: true });
    if (found) this.show(name, found.oid, found.mode ?? null, rest, contents);
    else this.say(`${name} ${revisions(repo).isAmbiguous(name) ? "ambiguous" : "missing"}`);
  }

  private show(name: BStr, oid: Oid, mode: number | null, rest: BStr, contents: boolean): void {
    const needed = contents || this.needsInfo || this.o.filter !== null;
    const info = needed ? this.repo.odb.tryInfo(oid) : null;
    if (needed ? info === null : !this.repo.odb.has(oid)) this.say(mode === MODE_GITLINK ? `${oid} submodule` : `${name} missing`);
    else if (info && !this.passes(info)) this.say(`${name} excluded`);
    else this.print(oid, mode, rest, info, contents);
  }

  /** One of all objects there are, never replaced by another. */
  listed(oid: Oid, contents: boolean): void {
    const needed = contents || this.needsInfo || this.o.filter !== null;
    const info = needed ? this.repo.odb.tryInfo(oid, false) : null;
    if (needed && info === null) this.say(`${oid} missing`);
    else if (!info || this.passes(info)) this.print(oid, null, "", info, contents, false);
  }

  private passes(info: FullObjectInfo): boolean {
    const f = this.o.filter;
    if (f?.kind === "type") return info.type === f.type;
    if (info.type !== "blob") return true;
    return f?.kind === "blob:limit" ? info.size < f.limit : f?.kind !== "blob:none";
  }

  private print(oid: Oid, mode: number | null, rest: BStr, info: FullObjectInfo | null, contents: boolean, replace = true): void {
    const { repo, o } = this;
    const people = this.useMailmap && (info?.type === "commit" || info?.type === "tag") ? mailmap(repo) : null;
    let data: Uint8Array | null = null;
    const read = (): Uint8Array => (data ??= readForShow(repo, oid, info!.type, people, replace));
    repo.ctx.out(
      this.line({
        oid,
        mode: mode === null ? "" : modeStr(mode),
        rest,
        type: info?.type ?? "",
        get size() {
          return String(people ? read().length : info!.size);
        },
        get disk() {
          return String(info!.diskSize);
        },
        get base() {
          return info!.deltaBase;
        },
      }) + o.end,
    );
    if (!contents) return;
    repo.ctx.stdout.write(info!.type === "blob" && o.convert ? this.converted(oid, rest, read) : read());
    repo.ctx.out(o.end);
  }

  private converted(oid: Oid, path: BStr, read: () => Uint8Array): Uint8Array {
    if (path === "") throw fatal(`missing path for '${oid}'`, "INVALID_ARGUMENT");
    if (this.o.convert === "filters") return this.view.filtered(path, MODE_FILE, oid, this.repo.odb.read(oid).data);
    return this.view.text(path, MODE_FILE, oid) ?? read();
  }

  /** What a server has to be asked to print its objects. */
  get remoteFields(): InfoField[] {
    return (["size", "type"] as const).filter((f) => this.used.has(f));
  }

  remote(oid: Oid, info: RemoteInfo | null): void {
    if (!info) this.say(`${oid} missing`);
    else this.say(this.line({ oid, mode: "", rest: "", type: info.type ?? "", size: info.size ?? "", disk: "", base: "" }));
  }

  private say(...lines: BStr[]): void {
    this.repo.ctx.out(lines.map((l) => l + this.o.end).join(""));
  }
}
