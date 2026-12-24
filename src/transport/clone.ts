import { Bundle, isBundle, noBundle } from "../bundle/header.js";
import { splitAssignment } from "../cli/main.js";
import { defaultTemplateDir } from "../cli/install.js";
import { canonicalKey, keyProblem } from "../config/config.js";
import type { Context } from "../context.js";
import type { RefFormat, StorageUri } from "../format.js";
import { defaultBranch, finishRepository, initRepository } from "../init.js";
import { isNullOid, SHA1, type Oid } from "../objects/hash.js";
import { follow } from "../refs/tracking.js";
import { Repository } from "../repository.js";
import { filterText, type FilterSpec } from "../revision/filter.js";
import { checkOwner, realPlace } from "../setup.js";
import { adviceOn } from "../util/advice.js";
import { removeFile } from "../util/fsutil.js";
import type { BStr } from "../util/bytes.js";
import { anonymizeUrl, parseAddress } from "./url.js";
import { fatal, GitError } from "../util/errors.js";
import { originOfHead } from "../worktree/origin.js";
import { detachedAdvice } from "../worktree/switch.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { WorkTree } from "../worktree/worktree.js";
import { addReferences, borrowFrom } from "./borrow.js";
import { ClonePlace } from "./clone-place.js";
import { checkConnected } from "./connected.js";
import { directoryName } from "./directory-name.js";
import { isDeepening, type FetchPackOptions } from "./fetch-common.js";
import { sought } from "./fetch-pack.js";
import { runGit } from "../cli/nested.js";
import { copyObjects, findLocal, openLocal, under, type LocalSource } from "./local-source.js";
import { makePartial } from "./partial.js";
import { ALL_TAGS, LOOKUP, mapRefs } from "./ref-map.js";
import { headTarget } from "./remote-head.js";
import { parseRefspec, type Refspec } from "./refspec.js";
import type { RemoteRef } from "./remote-refs.js";
import { isValidRemoteName, Remote, remotesOf } from "./remote.js";
import { openTransport, using, type Transport } from "./transport.js";

export interface CloneOptions {
  /** Name of the new directory; null derives it from the source. */
  dir: BStr | null;
  verbosity: number;
  progress: boolean;
  bare: boolean;
  /** Keep all refs of the source up to date, in a bare repository. */
  mirror: boolean;
  checkout: boolean;
  remote: BStr | null;
  branch: BStr | null;
  /** Get only this ref or commit, and no branch. */
  revision: BStr | null;
  /** Copy files instead of talking to a server: null when that is possible. */
  local: boolean | null;
  hardlinks: boolean;
  /** Borrow the objects of the source instead of copying them. */
  shared: boolean;
  references: { path: BStr; optional: boolean }[];
  /** Stop borrowing objects in the end. */
  dissociate: boolean;
  template: BStr | null;
  separateDir: BStr | null;
  refs: StorageUri<RefFormat> | null;
  objects: StorageUri<"files"> | null;
  /** Settings for the new repository as "key=value". */
  config: BStr[];
  history: Pick<FetchPackOptions, "depth" | "since" | "not">;
  /** Null: when only a part of the history is wanted. */
  singleBranch: boolean | null;
  tags: boolean;
  filter: FilterSpec | null;
  rejectShallow: boolean | null;
  sparse: boolean;
  uploadPack: BStr | null;
  serverOptions: BStr[];
  family?: 4 | 6 | undefined;
  /** Null: no submodules. An empty pathspec stands for all of them. */
  submodules: BStr[] | null;
  jobs: number | null;
  shallowSubmodules: boolean;
  remoteSubmodules: boolean;
  /** Null: as configured. */
  filterSubmodules: boolean | null;
  /** Get bundles from here first. */
  bundleUri: BStr | null;
}

/** What is copied: a ref or commit of the source and, maybe, its name here. */
interface Wanted {
  name: BStr;
  oid: Oid;
  dst: BStr | null;
}

interface Selection {
  wanted: Wanted[];
  /** The ref that HEAD is made from: a branch, a tag, or a commit. */
  head: { name: BStr; oid: Oid } | null;
  /** The branch the source's HEAD is on, by its short name. */
  theirs: BStr | null;
}

/** Make a copy of another repository. Returns the exit status: that of the post-checkout hook, if there is one. */
export async function cloneRepository(ctx: Context, source: BStr, o: CloneOptions): Promise<number> {
  return new Clone(ctx, source, o).run();
}

class Clone {
  private readonly ctx: Context;
  private readonly quiet: boolean;
  private readonly bare: boolean;
  private readonly found: LocalSource | null;
  /** The address that the clone remembers. */
  private readonly url: BStr;
  /** Source whose files can be used directly. */
  private near: Repository | null = null;
  /** There was nothing to clone. */
  private gotNothing = false;
  private origin = "origin";
  private repo!: Repository;
  private message = "";

  constructor(outer: Context, private readonly source: BStr, private readonly o: CloneOptions) {
    const env = { ...outer.env };
    for (const k of ["GIT_DIR", "GIT_PREFIX", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete env[k];
    this.ctx = outer.derive({ env });
    this.quiet = o.verbosity < 0;
    this.bare = o.bare || o.mirror;
    this.found = findLocal(this.ctx, source);
    if (this.found) this.url = under(this.ctx.cwd, source);
    else if (source.includes(":")) this.url = source;
    else throw fatal(`repository '${source}' does not exist`, "NOT_A_REPOSITORY");
    this.outerTree = outer.env["GIT_WORK_TREE"] ?? null;
  }
  private shownTree: BStr = "";
  /** A work tree somewhere else than around the repository. */
  private readonly outerTree: BStr | null;

  async run(): Promise<number> {
    const place = new ClonePlace(this.ctx);
    try {
      this.create(place);
      const { head, unborn } = await this.fill();
      place.keep();
      return await this.finish(head, unborn);
    } catch (e) {
      place.discard();
      throw e;
    } finally {
      this.near?.close();
    }
  }

  // ---- the empty repository

  private create(place: ClonePlace): void {
    const { ctx, o, bare } = this;
    const shown = (o.dir ?? directoryName(this.source, { bare, bundle: this.found?.bundle ?? false })).replace(/([^/])\/+$/, "$1");
    const dir = ctx.abs(shown);
    if (ClonePlace.taken(ctx, shown)) throw fatal(`destination path '${shown}' already exists and is not an empty directory.`, "INVALID_ARGUMENT");
    if (o.separateDir !== null && ClonePlace.taken(ctx, o.separateDir)) throw fatal(`repository path '${o.separateDir}' already exists and is not an empty directory.`, "INVALID_ARGUMENT");
    const apart = bare ? null : this.outerTree;
    if (apart !== null && ctx.fs.stat(ctx.abs(apart))) throw fatal(`working tree '${apart}' already exists.`, "INVALID_ARGUMENT");
    const tree = bare ? null : apart === null ? dir : ctx.abs(apart);
    this.shownTree = apart ?? shown;
    if (tree !== null) place.make(tree, this.shownTree);
    const gitDir = bare || apart !== null ? dir : `${dir}/.git`;
    if (tree !== dir) place.parents(gitDir, shown);
    place.expect(gitDir);
    if (!this.quiet) ctx.err(`Cloning into ${bare ? "bare repository " : ""}'${shown}'...\n`);

    let separateDir: BStr | null = null;
    if (o.separateDir !== null) {
      separateDir = realPlace(ctx, ctx.abs(o.separateDir));
      if (ctx.fs.stat(separateDir)) throw fatal(`${o.separateDir} already exists`, "INVALID_ARGUMENT");
      place.expect(separateDir);
    }
    const workTree = tree === null ? null : ctx.fs.realpath(tree);
    const { repo } = initRepository(ctx, {
      gitDir: realPlace(ctx, gitDir),
      workTree,
      separateDir,
      template: o.template === null || o.template === "" ? o.template : ctx.abs(o.template),
      defaultTemplate: defaultTemplateDir(),
      recordWorkTree: apart !== null,
      algo: SHA1,
      refs: o.refs,
      objects: o.objects,
      quiet: true,
      unfinished: true,
    });
    this.repo = repo;
    // Programs we start from here on work for the new repository.
    ctx.env["GIT_DIR"] = repo.gitDir;
    if (apart !== null) ctx.env["GIT_WORK_TREE"] = repo.workTree!;
    this.configure();
  }

  private configure(): void {
    const { o, repo } = this;
    const file = repo.configFile;
    for (const given of o.config) {
      const [key, value] = splitAssignment(given);
      const canonical = canonicalKey(key);
      if (canonical === null) {
        const detail = key === "" ? `bogus config parameter: ${given}` : keyProblem(key);
        throw new GitError("CONFIG_INVALID", "unable to write parameters to config file", { detail });
      }
      file.add(canonical, value ?? "true");
      // Older versions must not touch such a repository.
      if (canonical === "extensions.submodulepathconfig") file.set("core.repositoryformatversion", "1");
    }
    repo.reloadConfig();
    this.origin = o.remote ?? repo.config.get("clone.defaultremotename") ?? "origin";
    if (!isValidRemoteName(this.origin)) throw fatal(`'${this.origin}' is not a valid remote name`, "INVALID_ARGUMENT");
    if (o.revision !== null && o.branch !== null) throw fatal("options '--revision' and '--branch' cannot be used together", "USAGE");
    if (o.revision !== null && o.mirror) throw fatal("options '--revision' and '--mirror' cannot be used together", "USAGE");
    if (o.revision !== null) {
      this.asked = parseRefspec(o.revision, "fetch");
      if (this.asked.negative) this.asked.src = o.revision;
    }
    if (o.filterSubmodules && !o.filter) throw fatal("the option '--also-filter-submodules' requires '--filter'", "USAGE");
    if (o.submodules) {
      for (const p of o.submodules) file.add("submodule.active", p === "" ? "." : p);
      if (o.references.length) {
        file.set("submodule.alternatelocation", "superproject");
        file.set("submodule.alternateerrorstrategy", o.references.every((r) => r.optional) ? "info" : "die");
      }
      if (repo.config.bool("submodule.stickyrecursiveclone", false)) file.set("submodule.recurse", "true");
    }
    file.edit(`remote.${this.origin}.url`, this.url, { all: true });
    repo.reloadConfig();
    this.message = `clone: from ${anonymizeUrl(this.url)}`;
    if (o.references.length) addReferences(repo, o.references);
  }

  // ---- refs and objects

  private get remote(): Remote {
    return remotesOf(this.repo).get(this.origin)!;
  }

  private async fill(): Promise<{ head: Selection["head"]; unborn: BStr | null }> {
    const { ctx, o, found } = this;
    this.checkSource();
    const { remote } = this;
    const by = { ctx, config: this.repo.config, repo: this.repo };
    const t = openTransport(by, remote, found?.path ?? remote.urls[0]!, {
      who: "clone",
      uploadPack: o.uploadPack ?? remote.uploadPack ?? undefined,
      family: o.family,
      verbose: Math.max(0, o.verbosity),
      quiet: this.quiet,
      progress: o.progress,
      serverOptions: o.serverOptions.length ? o.serverOptions : undefined,
    });
    t.wish?.({ ...o.history, filter: o.filter ? filterText(o.filter) : undefined, promisor: !!o.filter, includeTag: this.single });
    return using(t, async () => {
      const theirs = await t.listRefs({ prefixes: this.prefixes() });
      const accepted = this.repo.acceptedPromisors;
      this.repo = finishRepository(this.repo, t.algo ?? SHA1);
      this.repo.acceptedPromisors.push(...accepted);
      by.repo = this.repo;
      by.config = this.repo.config;
      const s = this.select(theirs);
      this.rememberSpecs(s);
      if (o.filter) makePartial(this.repo, this.origin, filterText(o.filter));
      if (o.bundleUri !== null || this.repo.config.bool("transfer.bundleuri", false)) await this.takeBundles(t);
      if (!this.near) await this.fetch(t, s);
      const refs = theirs.filter((r) => r.name !== "HEAD" || r.target === undefined || s.head);
      this.gotNothing = !refs.length || !s.wanted.length;
      if (this.gotNothing) ctx.warning("You appear to have cloned an empty repository.");
      const unborn = s.head ? null : this.unborn(theirs);
      if (this.near) {
        this.takeObjects(this.near);
        if (!this.quiet) ctx.err("done.\n");
      }
      this.storeRefs(theirs, s);
      return { head: s.head, unborn };
    });
  }

  /** Whether the source's own files can be used. */
  private checkSource(): void {
    const { ctx, o, found, repo } = this;
    // Files are not looked at when the path would not do as an address. Links can lead somewhere only now that our own directories are there.
    const { source } = this;
    if (found ? !found.bundle : source.includes("://") && findLocal(ctx, source)) parseAddress(under(ctx.cwd, source));
    if (found?.bundle && !isBundle(ctx, found.path)) ctx.error(noBundle(found.path));
    else if (found?.bundle) {
      const b = Bundle.open(ctx, found.path);
      b.close();
      if (b.header.filter) throw fatal("cannot clone from filtered bundle", "UNSUPPORTED");
    } else if (found && o.local !== false) {
      const { depth, since, not } = o.history;
      const ignored = (on: boolean, name: string): void => {
        if (on) ctx.warning(`${name} is ignored in local clones; use file:// instead.`);
      };
      ignored(depth !== undefined, "--depth");
      ignored(since !== undefined, "--shallow-since");
      ignored(!!not?.length, "--shallow-exclude");
      ignored(o.filter !== null, "--filter");
      checkOwner(ctx, found.path, null, null);
      const near = this.openSource(found.path);
      if (!near) return;
      if (ctx.fs.stat(`${near.commonDir}/shallow`)) {
        near.close();
        if (this.rejectsShallow) throw fatal("source repository is shallow, reject to clone.", "REMOTE_ERROR");
        if (o.local) ctx.warning("source repository is shallow, ignoring --local");
      } else if (near.layout.objectPayload !== null || repo.layout.objectPayload !== null) {
        near.close();
        if (o.local) throw fatal("cannot perform local clone with non-default object storage format", "UNSUPPORTED");
        ctx.warning("falling back to non-local clone because of non-default object storage format");
      } else this.near = near;
    }
    if (!this.near && o.local) ctx.warning("--local is ignored");
  }

  /** The source, unless it is broken: then the program that serves it tells what is wrong. */
  private openSource(path: BStr): Repository | null {
    try {
      return openLocal(this.ctx, path);
    } catch (e) {
      if (e instanceof GitError && e.code !== "CONFIG_INVALID") return null;
      throw e;
    }
  }

  private get rejectsShallow(): boolean {
    return this.o.rejectShallow ?? this.repo.config.bool("clone.rejectshallow", false);
  }

  /** Only one branch, or tag, is wanted. */
  private get single(): boolean {
    return this.o.singleBranch ?? isDeepening(this.o.history);
  }

  /** The beginnings of the names of refs that matter. */
  private prefixes(): BStr[] {
    const { o } = this;
    const forms = (name: BStr): BStr[] => LOOKUP.map((f) => f(name));
    if (o.revision !== null) return this.isId(o.revision) ? ["HEAD"] : forms(this.asked!.src);
    const out = this.remote.fetchSpecs.filter((s) => !s.negative && !s.exact).flatMap((s) => (s.pattern ? [s.src.slice(0, s.src.indexOf("*"))] : forms(s.src)));
    out.push(o.mirror ? "refs/" : "refs/heads/");
    if (!o.mirror && o.tags) out.push("refs/tags/");
    if (o.branch !== null) out.push(...forms(o.branch));
    if (o.branch === null || !this.single) out.push("HEAD");
    return out;
  }

  /** What --revision asks for. */
  private asked: Refspec | null = null;

  private isId(text: BStr): boolean {
    return /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(text);
  }

  /** Where a ref of the source goes here. */
  private get ownSpec(): BStr {
    if (this.o.mirror) return "+refs/*:refs/*";
    return `+refs/heads/*:${this.room}*`;
  }
  private get room(): BStr {
    return this.bare ? "refs/heads/" : `refs/remotes/${this.origin}/`;
  }

  private select(theirs: readonly RemoteRef[]): Selection {
    const { o } = this;
    const real = theirs.filter((r) => r.name !== "HEAD" || r.pending || !isNullOid(r.oid));
    const byName = new Map(real.map((r) => [r.name, r]));
    const { single } = this;
    if (o.revision !== null) {
      const { revision } = o;
      const r = this.isId(revision) ? { name: revision, oid: revision } : LOOKUP.map((f) => byName.get(f(this.asked!.src))).find((x) => x);
      if (!r) throw fatal(`Remote revision ${revision} not found in upstream ${this.origin}`, "REF_NOT_FOUND");
      return { wanted: [{ name: r.name, oid: r.oid, dst: null }], head: r, theirs: null };
    }
    const short = headTarget(theirs, this.usualBranch.slice(11));
    const branch = short === null ? null : (byName.get(`refs/heads/${short}`) ?? null);
    let head: Selection["head"] = branch ?? byName.get("HEAD") ?? null;
    // A server that says nothing about its HEAD may still have the branch that everybody has.
    if (!theirs.some((r) => r.name === "HEAD")) head = byName.get(this.usualBranch) ?? null;
    if (o.branch !== null) {
      head = byName.get(`refs/heads/${o.branch}`) ?? byName.get(`refs/tags/${o.branch}`) ?? null;
      if (!head) throw fatal(`Remote branch ${o.branch} not found in upstream ${this.origin}`, "REF_NOT_FOUND");
    }
    const wanted: Wanted[] = [];
    const theirHead = byName.get("HEAD");
    if (theirHead && (!single || o.branch === null)) wanted.push({ ...theirHead, dst: null });
    if (single) {
      if (head && head.name !== "HEAD") wanted.push({ name: head.name, oid: head.oid, dst: this.placeOf(head.name) });
    } else {
      const all = new Remote(this.origin);
      all.fetchRaw = [...this.remote.fetchRaw, this.ownSpec, ...(o.mirror || !o.tags ? [] : [ALL_TAGS.raw])];
      wanted.push(...mapRefs(this.repo, all, theirs, [], { tags: "none" }).targets.filter((x) => x.dst !== null));
    }
    return { wanted, head, theirs: branch ? short : null };
  }

  private placeOf(name: BStr): BStr {
    return this.o.mirror || !name.startsWith("refs/heads/") ? name : this.room + name.slice(11);
  }

  /** Write down what later fetches should get. */
  private rememberSpecs(s: Selection): void {
    const { o, repo, origin } = this;
    const file = repo.configFile;
    if (!o.tags || o.mirror) file.edit(`remote.${origin}.tagOpt`, "--no-tags", { all: true });
    if (o.revision === null && (!this.bare || o.mirror)) {
      if (!this.single || o.mirror) file.add(`remote.${origin}.fetch`, this.ownSpec);
      else if (s.head && s.head.name !== "HEAD") file.add(`remote.${origin}.fetch`, `+${s.head.name}:${this.placeOf(s.head.name)}`);
    }
    if (o.mirror) file.edit(`remote.${origin}.mirror`, "true", { all: true });
    repo.reloadConfig();
  }

  /** Bundles can spare the server work. The clone works without them. */
  private async takeBundles(t: Transport): Promise<void> {
    const { ctx, o, repo } = this;
    const { bundleUri: uri } = o;
    const { BundleFetch } = await import("../bundle/fetch.js");
    const bundles = new BundleFetch(repo);
    if (uri === null) {
      const list = await t.recommendedBundles?.();
      if (list?.bundles.length && !(await bundles.fromList(list))) ctx.warning("failed to fetch advertised bundles");
    } else if (!(await bundles.fromUri(uri))) ctx.warning(`failed to fetch objects from bundle URI '${uri}'`);
    else if (bundles.ordered) repo.configFile.edit("fetch.bundleuri", uri, { all: true });
    repo.reloadConfig();
  }

  private async fetch(t: Transport, s: Selection): Promise<void> {
    const { o, repo, ctx } = this;
    if (!s.wanted.length) return;
    const filter = o.filter === null ? undefined : filterText(o.filter);
    const wanted = s.wanted.map((w) => sought(w.name, w.oid, w.name === w.oid));
    const got = await t.fetch(wanted, {
      who: "clone",
      cloning: true,
      thin: true,
      keep: true,
      lock: true,
      selfContained: !isDeepening(o.history) && filter === undefined,
      quiet: this.quiet,
      verbose: o.verbosity > 1,
      progress: o.progress,
      includeTag: this.single,
      rejectShallow: this.rejectsShallow,
      filter,
      promisor: filter !== undefined,
      ...o.history,
    });
    // Asked for by name, refs may have moved since they were listed.
    const now = new Map(wanted.map((w) => [w.name, w.oid]));
    for (const r of s.head ? [...s.wanted, s.head] : s.wanted) r.oid = now.get(r.name) ?? r.oid;
    try {
      if (got.failed === "status") throw fatal("remote transport reported error", "REMOTE_ERROR");
      if (got.failed) throw fatal("remote did not send all necessary objects", "PROTOCOL_ERROR");
      repo.odb.refresh();
      repo.resetGrafts();
      if (!got.connected && !(await checkConnected(repo, wanted.map((w) => w.oid), { progress: o.progress }))) {
        throw fatal("remote did not send all necessary objects", "PROTOCOL_ERROR");
      }
    } finally {
      for (const p of got.packs) if (p.kept) removeFile(ctx.fs, `${p.base}.keep`);
    }
  }

  private takeObjects(from: Repository): void {
    const { o, repo, ctx } = this;
    if (o.shared) {
      borrowFrom(repo, from.objectDir);
      return;
    }
    copyObjects(ctx, from.objectDir, repo.objectDir, o.hardlinks, (dir) => borrowFrom(repo, dir));
    repo.odb.refresh();
  }

  // ---- our refs

  private storeRefs(theirs: readonly RemoteRef[], s: Selection): void {
    const { o, repo, message } = this;
    const { refs } = repo;
    const t = refs.transaction();
    const taken = new Set<BStr>();
    for (const w of s.wanted) {
      if (w.dst === null || taken.has(w.dst)) continue;
      taken.add(w.dst);
      if (isNullOid(w.oid)) throw fatal(`'${w.dst}' has neither a valid OID nor a target`, "REF_INVALID");
      t.update(w.dst, w.oid, undefined, { message, skipLog: true });
    }
    if (s.wanted.length) t.commit({ initial: true });
    if (this.single && o.tags && !o.mirror && o.revision === null) {
      const more = refs.transaction();
      for (const r of theirs) {
        if (r.name.startsWith("refs/tags/") && !taken.has(r.name) && repo.odb.has(r.oid, true)) more.update(r.name, r.oid, undefined, { message });
      }
      if (more.size) more.commit();
    }
    const tracking = this.room + s.theirs;
    if (s.theirs !== null && !this.bare && refs.exists(tracking)) refs.setSymref(`${this.room}HEAD`, tracking, { message });
  }

  /** The branch to be on when there is nothing to check out. */
  private unborn(theirs: readonly RemoteRef[]): BStr {
    const head = theirs.find((r) => r.name === "HEAD");
    return head?.target?.startsWith("refs/heads/") ? head.target : `refs/heads/${defaultBranch(this.ctx, this.repo.config)}`;
  }
  private get usualBranch(): BStr {
    return `refs/heads/${defaultBranch(this.ctx, this.repo.config, true)}`;
  }

  // ---- HEAD and files

  private async finish(head: Selection["head"], unborn: BStr | null): Promise<number> {
    const { o, repo, message } = this;
    const { refs } = repo;
    let commit: Oid | null = null;
    let detached = false;
    if (unborn !== null) {
      refs.setSymref("HEAD", unborn);
      if (!this.bare) follow(repo, unborn.slice(11), this.origin, [unborn], true);
    } else if (head!.name.startsWith("refs/heads/") && o.revision === null) {
      commit = head!.oid;
      refs.setSymref("HEAD", head!.name);
      if (!this.bare) {
        refs.update("HEAD", commit, undefined, { message });
        follow(repo, head!.name.slice(11), this.origin, [head!.name], true);
      }
    } else {
      commit = this.commitOf(head!);
      detached = true;
      const t = refs.transaction();
      t.update("HEAD", commit, undefined, { message, noDeref: true });
      t.commit();
    }
    if (o.dissociate) await this.dissociate();
    return this.checkOut(commit, detached);
  }

  private commitOf(ref: { name: BStr; oid: Oid }): Oid {
    const { repo, ctx } = this;
    const oid = repo.peelTag(ref.oid) ?? ref.oid;
    const type = repo.odb.typeOf(oid);
    if (type !== "commit") throw new GitError("OBJECT_TYPE_MISMATCH", `could not parse ${ref.name}`, { detail: `object ${oid} is a ${type}, not a commit` });
    if (oid !== ref.oid) ctx.warning(`${ref.name} ${ref.oid} is not a commit!`);
    return oid;
  }

  /** Get our own copies of what was borrowed. */
  private async dissociate(): Promise<void> {
    const { ctx, repo } = this;
    const file = `${repo.objectDir}/info/alternates`;
    if (!ctx.fs.stat(file)) return;
    const r = await runGit(ctx, ["repack", "-a", "-d"], { env: { GIT_DIR: repo.gitDir }, stdout: "ignore" });
    if (r.status !== 0) throw fatal("cannot repack to clean up", "FATAL");
    ctx.fs.unlink(file);
    repo.odb.refresh();
  }

  private async checkOut(commit: Oid | null, detached: boolean): Promise<number> {
    const { ctx, o, repo } = this;
    if (this.bare || !o.checkout) return 0;
    const forget = ctx.onExit(() => ctx.err("warning: Clone succeeded, but checkout failed.\nYou can inspect what was checked out with 'git status'\nand retry with 'git restore --source=HEAD :/'\n\n"));
    if (o.sparse) await this.sparse();
    if (commit === null) {
      forget();
      if (!this.gotNothing) ctx.warning("remote HEAD refers to nonexistent ref, unable to checkout");
      return 0;
    }
    if (detached && adviceOn(ctx, repo.config, "detachedHead")) ctx.err(detachedAdvice(commit));
    this.writeFiles(commit);
    const status = repo.hook("post-checkout", [repo.algo.nullOid, commit, "1"], { env: { GIT_DIR: repo.gitDir } }) ?? 0;
    forget();
    if (status === 0 && o.submodules) return this.submodules();
    return status;
  }

  private writeFiles(commit: Oid): void {
    const { repo } = this;
    const lock = repo.lockIndex();
    try {
      const ix = repo.readIndex();
      const wt = new WorkTree(repo, () => ix);
      const r = unpackTrees(repo, ix, wt, { trees: [repo.node(commit).tree], merge: true, update: true, command: "clone", origin: originOfHead(repo) });
      if (!r.ok) {
        reportFailures(repo, r.failures, "clone");
        throw fatal("unable to checkout working tree", "FATAL");
      }
      ix.writeTo(lock);
    } finally {
      lock.rollback();
    }
  }

  private async sparse(): Promise<void> {
    const { ctx, repo } = this;
    const r = await runGit(ctx, ["-C", this.shownTree, "sparse-checkout", "set"], { stdout: "inherit" });
    if (r.status !== 0) throw fatal("failed to initialize sparse-checkout", "FATAL");
    repo.layout.extensions.set("worktreeconfig", "true");
    repo.reloadConfig();
  }

  private async submodules(): Promise<number> {
    const { ctx, o, repo } = this;
    const args = ["submodule", "update", "--require-init", "--recursive"];
    if (o.shallowSubmodules) args.push("--depth=1");
    if (o.jobs !== null) args.push(`--jobs=${o.jobs}`);
    if (o.progress) args.push("--progress");
    if (this.quiet) args.push("--quiet");
    if (o.refs) args.push(`--ref-storage-format=${o.refs.name}`);
    if (o.remoteSubmodules) args.push("--remote", "--no-fetch");
    if (o.filter && (o.filterSubmodules ?? repo.config.bool("clone.filtersubmodules", false))) args.push(`--filter=${filterText(o.filter)}`);
    const single = o.singleBranch ?? (isDeepening(o.history) ? true : null);
    if (single !== null) args.push(single ? "--single-branch" : "--no-single-branch");
    return (await runGit(ctx, args, { cwd: repo.workTree!, stdout: "inherit" })).status;
  }
}
