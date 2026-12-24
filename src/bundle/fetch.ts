import { HttpClient, HttpFailure } from "../http/client.js";
import { Download } from "../http/pack-download.js";
import { isDir } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { transportAllowed } from "../transport/allow.js";
import { bin, type BStr } from "../util/bytes.js";
import { GitError, isStepError } from "../util/errors.js";
import { mkdirs } from "../util/fsutil.js";
import { Bundle, isBundle } from "./header.js";
import { type BundleList, parseToken, readBundleList } from "./list.js";
import { fsckOnFetch, unpackBundle } from "./unpack.js";

/** Lists may name other lists, this often. */
const DEEPEST = 4;
const TOKEN = "fetch.bundleCreationToken";

type State = "new" | "missing" | "waiting" | "done";

/** Gets bundles that others have prepared, so that less is left for the server of the repository. */
export class BundleFetch {
  /** Whether the bundles came in an order that later fetches can make use of. */
  ordered = false;
  private readonly temporary: BStr[] = [];
  /** Downloaded, but not in the repository yet. */
  private waiting: BStr[] = [];

  constructor(private readonly repo: Repository) {}

  /** Take the bundle, or those of the list, at an address. False when that failed, which has been reported. */
  async fromUri(uri: BStr): Promise<boolean> {
    return this.run(() => this.get(uri, 0));
  }

  /** Take the bundles that a server recommends. */
  async fromList(list: BundleList): Promise<boolean> {
    return this.run(() => this.getAll(list, 1));
  }

  private async run(get: () => Promise<boolean>): Promise<boolean> {
    const { ctx } = this.repo;
    try {
      return await ctx.trace.regionAsync("fetch", "fetch-bundle-uri", async () => {
        const ok = await get();
        await this.unpackWaiting();
        return ok;
      });
    } finally {
      for (const f of this.temporary) ctx.fs.unlink(f);
    }
  }

  private async get(uri: BStr, depth: number): Promise<boolean> {
    const { ctx } = this.repo;
    if (depth > DEEPEST) {
      ctx.warning(`exceeded bundle URI recursion limit (${DEEPEST})`);
      return false;
    }
    const file = await this.download(uri);
    if (file === null) return false;
    if (this.looksGood(file)) {
      this.waiting.push(file);
      return true;
    }
    const list = readBundleList(ctx, bin(ctx.fs.readFile(ctx.abs(file))), file, directory(uri));
    const complaints = list?.complaints() ?? [];
    for (const c of complaints) ctx.error(`bundle list at '${uri}': ${c}`);
    if (list && !complaints.length && (await this.getAll(list, depth + 1))) return true;
    ctx.warning(`file at URI '${uri}' is not a bundle or bundle list`);
    return false;
  }

  private async getAll(list: BundleList, depth: number): Promise<boolean> {
    if (list.byToken) return this.getByToken(list);
    for (const b of list.bundles) if (b.uri !== null && (await this.get(b.uri, depth)) && list.any) break;
    return true;
  }

  /** From the newest bundle back to the first one that can be used, and from there on forward again. */
  private async getByToken(list: BundleList): Promise<boolean> {
    const { repo } = this;
    const { ctx } = repo;
    const known = parseToken(repo.config.entry(TOKEN.toLowerCase())?.value ?? "") ?? 0n;
    // Of equally new ones, those further down in the list are probably newer.
    const items = list.bundles.reverse().filter((b) => b.uri !== null && b.token > known).map((b) => ({ uri: b.uri!, token: b.token, file: "", state: "new" as State }));
    items.sort((a, b) => (a.token < b.token ? 1 : a.token > b.token ? -1 : 0));
    if (!items.length) return true;
    let step = 1;
    for (let i = 0; i >= 0 && i < items.length; i += step) {
      const b = items[i]!;
      if (b.state === "new") {
        const file = await this.download(b.uri);
        b.state = file === null ? "missing" : "waiting";
        b.file = file ?? "";
        if (file !== null && !this.looksGood(file)) {
          ctx.warning(`file downloaded from '${b.uri}' is not a bundle`);
          return false;
        }
      }
      if (b.state !== "waiting") continue;
      if (await this.unpack(b.file)) b.state = "done";
      step = b.state === "done" ? -1 : 1;
    }
    const done = items.filter((b) => b.state === "done");
    if (!done.length || items.some((b) => b.state === "waiting")) return false;
    repo.configFile.edit(TOKEN, String(done[0]!.token), { all: true });
    repo.reloadConfig();
    this.ordered = true;
    return true;
  }

  /** Bundles may need others, whatever order they are listed in. */
  private async unpackWaiting(): Promise<void> {
    for (let progress = true; progress && this.waiting.length; ) {
      progress = false;
      const left: BStr[] = [];
      for (const file of this.waiting) {
        if (await this.unpack(file)) progress = true;
        else left.push(file);
      }
      this.waiting = left;
    }
  }

  private async unpack(file: BStr): Promise<boolean> {
    const { repo } = this;
    const bundle = Bundle.open(repo.ctx, file);
    try {
      if (!(await unpackBundle(repo, bundle, { fsck: fsckOnFetch(repo), maybe: true }))) return false;
    } finally {
      bundle.close();
    }
    for (const r of bundle.header.refs) {
      if (!r.name.startsWith("refs/")) continue;
      const name = `refs/bundles/${r.name.slice(5)}`;
      try {
        repo.refs.update(name, r.oid, undefined, { message: "fetched bundle" });
      } catch (e) {
        if (!isStepError(e)) throw e;
        repo.ctx.error(`update_ref failed for ref '${name}': ${e.message}`);
      }
    }
    return true;
  }

  private looksGood(file: BStr): boolean {
    const { ctx } = this.repo;
    if (!isBundle(ctx, ctx.abs(file))) return false;
    try {
      Bundle.open(ctx, file).close();
      return true;
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      if (!e.message.startsWith("unrecognized header")) ctx.error(e.message);
      return false;
    }
  }

  // ---- getting files

  /** A file with what is at the address. */
  private async download(uri: BStr): Promise<BStr | null> {
    const file = /^https?:/.test(uri) ? await this.fromWeb(uri) : this.local(uri.startsWith("file://") ? uri.slice(7) : uri);
    if (file === null) this.repo.ctx.warning(`failed to download bundle from URI '${uri}'`);
    return file;
  }

  private local(path: BStr): BStr | null {
    const { ctx } = this.repo;
    const st = path === "" ? null : ctx.fs.stat(ctx.abs(path));
    if (st && isDir(st.mode)) ctx.error("copy-fd: read returned: Is a directory");
    return st && !isDir(st.mode) ? path : null;
  }

  private async fromWeb(uri: BStr): Promise<BStr | null> {
    const { repo } = this;
    const { ctx, config, odb } = repo;
    const dir = `${odb.dir}/bundles`;
    const path = `${dir}/${odb.tmpName("tmp_uri_")}`;
    const file = odb.shown(path);
    const malformed = [/\n/.test(file) && "filename", /[ \n]/.test(uri) && "URI"].find((x) => x);
    if (malformed) {
      ctx.error(`bundle-uri: ${malformed} is malformed: '${file}'`);
      return null;
    }
    mkdirs(ctx.fs, dir);
    const child = ctx.traceChild(["git-remote-https", uri]);
    let status = 128;
    try {
      const kind = uri.slice(0, uri.indexOf(":"));
      if (!uri.startsWith(`${kind}://`)) ctx.error("insufficient capabilities");
      else if (transportAllowed(ctx, config, kind)) {
        const client = new HttpClient(ctx, config, uri, { allowed: (scheme) => transportAllowed(ctx, config, scheme, false) });
        try {
          (await Download.start(ctx, client, uri, path)).close();
        } finally {
          client.close();
          if (ctx.fs.stat(path)) this.temporary.push(path);
        }
        status = 0;
        return path;
      }
    } catch (e) {
      if (!(e instanceof GitError || e instanceof HttpFailure)) throw e;
    } finally {
      child.exit(0, status);
    }
    return null;
  }
}

/** Relative addresses in a list start where the list is. */
function directory(uri: BStr): BStr {
  const slash = uri.lastIndexOf("/");
  return slash < 0 ? "." : uri.slice(0, slash) || "/";
}
