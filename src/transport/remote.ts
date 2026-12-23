import type { Context } from "../context.js";
import { badVariable, type Config } from "../config/config.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { readText } from "../util/fsutil.js";
import { defaultBranch } from "../init.js";
import { isValidRefName } from "../refs/names.js";
import { parseRefspecs, type Refspec } from "./refspec.js";

export type RemoteOrigin = "none" | "config" | "remotes" | "branches";

/** What is known about one other repository, under a name or a bare address. */
export class Remote {
  origin: RemoteOrigin = "none";
  /** After `insteadOf`. */
  urls: BStr[] = [];
  /** Set explicitly, or through `pushInsteadOf`. Empty when `urls` serve for pushing too. */
  pushUrls: BStr[] = [];
  fetchRaw: BStr[] = [];
  pushRaw: BStr[] = [];
  tagOpt: "tags" | "no-tags" | null = null;
  prune: boolean | null = null;
  pruneTags: boolean | null = null;
  mirror = false;
  skipFetchAll = false;
  vcs: BStr | null = null;
  uploadPack: BStr | null = null;
  receivePack: BStr | null = null;
  proxy: BStr | null = null;
  proxyAuthMethod: BStr | null = null;
  serverOptions: BStr[] = [];
  negotiationRestrict: BStr[] = [];
  negotiationInclude: BStr[] = [];
  followRemoteHead: BStr | null = null;

  constructor(readonly name: BStr) {}

  /** Written down somewhere, as opposed to an address used as a name. */
  get configured(): boolean {
    return this.origin !== "none";
  }
  get pushTargets(): BStr[] {
    return this.pushUrls.length ? this.pushUrls : this.urls;
  }
  get fetchSpecs(): Refspec[] {
    return parseRefspecs(this.fetchRaw, "fetch");
  }
  get pushSpecs(): Refspec[] {
    return parseRefspecs(this.pushRaw, "push");
  }
}

export interface BranchSetup {
  name: BStr;
  remote: BStr | null;
  pushRemote: BStr | null;
  /** Refs on the remote, as written. */
  merge: BStr[];
}

interface Rewrite {
  base: BStr;
  from: BStr;
}

/** All remotes of a repository, from its configuration and the two older file layouts. */
export class Remotes {
  private readonly byName = new Map<BStr, Remote>();
  private readonly instead: Rewrite[] = [];
  private readonly pushInstead: Rewrite[] = [];

  constructor(
    readonly ctx: Context,
    readonly config: Config,
    readonly repo: Repository | null,
  ) {
    const nameless = config.entries.find((e) => e.key.startsWith("branch..") && !e.key.includes(".", 8));
    if (nameless) throw badVariable(nameless);
    for (const base of config.subsections("url")) {
      for (const from of config.list(`url.${base}.insteadof`)) this.instead.push({ base, from });
      for (const from of config.list(`url.${base}.pushinsteadof`)) this.pushInstead.push({ base, from });
    }
    for (const name of config.subsections("remote")) {
      if (name.startsWith("/")) {
        const e = config.entries.find((x) => x.key.startsWith(`remote.${name}.`))!;
        ctx.warning(`config remote shorthand cannot begin with '/': ${e.key.slice(7)}`);
        continue;
      }
      if (name === "") continue;
      this.byName.set(name, this.load(name));
    }
  }

  private load(name: BStr): Remote {
    const c = this.config;
    const k = (v: string): BStr => `remote.${name}.${v}`;
    const r = new Remote(name);
    r.origin = "config";
    const urls = c.list(k("url"), true);
    const push = c.list(k("pushurl"), true);
    r.urls = urls.map((u) => this.rewrite(u));
    if (push.length) r.pushUrls = push.map((u) => this.rewrite(u));
    else for (const u of urls) {
      const p = applyRewrite(this.pushInstead, u);
      if (p !== null) r.pushUrls.push(p);
    }
    r.fetchRaw = c.list(k("fetch"));
    r.pushRaw = c.list(k("push"));
    const tag = c.get(k("tagopt"));
    if (tag === "--no-tags") r.tagOpt = "no-tags";
    else if (tag === "--tags") r.tagOpt = "tags";
    r.prune = c.bool(k("prune"));
    r.pruneTags = c.bool(k("prunetags"));
    r.mirror = c.bool(k("mirror"), false);
    const skip = [...c.all(k("skipdefaultupdate")), ...c.all(k("skipfetchall"))];
    if (skip.length) {
      const last = skip.reduce((a, b) => (c.entries.indexOf(b) > c.entries.indexOf(a) ? b : a));
      r.skipFetchAll = c.bool(last.key, false);
    }
    r.vcs = c.get(k("vcs"));
    r.uploadPack = this.once(k("uploadpack"), "more than one uploadpack given, using the first");
    r.receivePack = this.once(k("receivepack"), "more than one receivepack given, using the first");
    r.proxy = c.get(k("proxy"));
    r.proxyAuthMethod = c.get(k("proxyauthmethod"));
    r.serverOptions = c.list(k("serveroption"), true);
    r.negotiationRestrict = c.list(k("negotiationrestrict"), true);
    r.negotiationInclude = c.list(k("negotiationinclude"), true);
    r.followRemoteHead = c.get(k("followremotehead"));
    return r;
  }
  private once(key: BStr, complaint: string): BStr | null {
    const l = this.config.list(key);
    for (let i = 1; i < l.length; i++) this.ctx.error(complaint);
    return l[0] ?? null;
  }

  rewrite(url: BStr): BStr {
    return applyRewrite(this.instead, url) ?? url;
  }

  /** In order of appearance, legacy files not included. */
  all(): Remote[] {
    return [...this.byName.values()];
  }

  branch(name: BStr): BranchSetup {
    const c = this.config;
    return { name, remote: c.get(`branch.${name}.remote`), pushRemote: c.get(`branch.${name}.pushremote`), merge: c.list(`branch.${name}.merge`) };
  }
  /** Settings of the checked-out branch, null on a detached HEAD or without a repository. */
  currentBranch(): BranchSetup | null {
    const head = this.repo?.headRef();
    return head?.startsWith("refs/heads/") ? this.branch(head.slice(11)) : null;
  }

  /** The remote used when none is named. */
  defaultName(branch = this.currentBranch()): { name: BStr; explicit: boolean } {
    if (branch?.remote != null) return { name: branch.remote, explicit: true };
    const all = [...this.byName.keys()];
    return { name: all.length === 1 ? all[0]! : "origin", explicit: false };
  }
  defaultPushName(branch = this.currentBranch()): { name: BStr; explicit: boolean } {
    if (branch?.pushRemote != null) return { name: branch.pushRemote, explicit: true };
    const d = this.config.get("remote.pushdefault");
    if (d !== null) return { name: d, explicit: true };
    return this.defaultName(branch);
  }

  known(name: BStr): Remote | null {
    return this.byName.get(name) ?? null;
  }

  /** Look up a name or address; null when no name was given and nothing is set up. */
  get(name: BStr | null, push = false): Remote | null {
    let explicit = name !== null;
    let n = name;
    if (n === null) ({ name: n, explicit } = push ? this.defaultPushName() : this.defaultName());
    let r = this.byName.get(n);
    if (!r) {
      r = new Remote(n);
      if (n !== "") this.byName.set(n, r);
    }
    if (!r.urls.length && this.repo && isPlainName(n)) this.legacy(r, this.repo);
    if (explicit && !r.urls.length) {
      const push = applyRewrite(this.pushInstead, n);
      const url = this.rewrite(n);
      if (r.origin === "none") r.urls = [url];
      else {
        const copy = Object.assign(new Remote(n), r);
        copy.urls = [url];
        copy.origin = r.origin;
        r = copy;
      }
      if (push !== null && !r.pushUrls.length) r.pushUrls = [push];
    }
    return r.urls.length ? r : null;
  }

  private legacy(r: Remote, repo: Repository): void {
    const file = readText(repo.ctx.fs, repo.gitPath(`remotes/${r.name}`));
    if (file !== null) {
      this.nominated(r.name, "remotes");
      r.origin = "remotes";
      for (const line of file.split("\n")) {
        const m = /^(URL|Push|Pull):[ \t\r]*([^]*?)[ \t\r]*$/.exec(line);
        if (!m) continue;
        if (m[1] === "URL") this.addUrl(r, m[2]!);
        else (m[1] === "Push" ? r.pushRaw : r.fetchRaw).push(m[2]!);
      }
      return;
    }
    const line = readText(repo.ctx.fs, repo.gitPath(`branches/${r.name}`));
    if (line === null) return;
    this.nominated(r.name, "branches");
    const text = line.split("\n", 1)[0]!.replace(/^[ \t\r]+|[ \t\r]+$/g, "");
    if (text === "") return;
    r.origin = "branches";
    const hash = text.indexOf("#");
    const head = hash >= 0 ? text.slice(hash + 1) : defaultBranch(repo.ctx, repo.config);
    this.addUrl(r, hash >= 0 ? text.slice(0, hash) : text);
    r.fetchRaw.push(`refs/heads/${head}:refs/heads/${r.name}`);
    r.pushRaw.push(`HEAD:refs/heads/${head}`);
  }
  private addUrl(r: Remote, url: BStr): void {
    const p = applyRewrite(this.pushInstead, url);
    r.urls.push(this.rewrite(url));
    if (p !== null) r.pushUrls.push(p);
  }
  private nominated(name: BStr, dir: string): void {
    this.ctx.warning(
      `reading remote from "${dir}/${name}", which is nominated for removal.\n\nIf you still use the "remotes/" directory it is recommended to\nmigrate to config-based remotes:\n\n\tgit remote rename ${name} ${name}\n\nIf you cannot, please let us know why you still need to use it by\nsending an e-mail to <git@vger.kernel.org>.`,
    );
  }
}

function applyRewrite(list: readonly Rewrite[], url: BStr): BStr | null {
  let best: Rewrite | null = null;
  for (const r of list) if (url.startsWith(r.from) && (!best || r.from.length > best.from.length)) best = r;
  return best ? best.base + url.slice(best.from.length) : null;
}

/** Fit to be a file name below remotes/. */
function isPlainName(n: BStr): boolean {
  return n !== "" && n !== "." && n !== ".." && !n.includes("/");
}

const cache = new WeakMap<Config, Remotes>();
/** The remotes of a repository; read again when its configuration is. */
export function remotesOf(repo: Repository): Remotes {
  let r = cache.get(repo.config);
  if (!r) cache.set(repo.config, (r = new Remotes(repo.ctx, repo.config, repo)));
  return r;
}

export function isValidRemoteName(name: BStr): boolean {
  return isValidRefName(`refs/remotes/${name}/x`);
}
