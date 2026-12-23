import type { BundleList } from "../bundle/list.js";
import { isBundle } from "../bundle/header.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { resolve } from "../util/paths.js";
import { BundleTransport } from "./bundle.js";
import { requireTransport } from "./allow.js";
import type { Party } from "./capability.js";
import type { Channel } from "./channel.js";
import { HttpTransport } from "./http.js";
import type { FetchPackOptions, FetchPackResult, Sought } from "./fetch-common.js";
import type { ListOptions } from "./ls-refs.js";
import { NativeTransport } from "./native.js";
import type { InfoField, RemoteInfo } from "./object-info.js";
import type { PushUpdate } from "./push-match.js";
import type { SendPackOptions } from "./send-pack.js";
import type { RemoteRef } from "./remote-refs.js";
import type { Remote } from "./remote.js";
import { HelperTransport } from "./helper.js";
import { maskedFrom, type Masked } from "./sideband.js";
import { helperPrefix, isLocalPath, isUrl } from "./url.js";

export interface TransportOptions {
  /** Name in packet traces and complaints. */
  who: string;
  uploadPack?: BStr | undefined;
  uploadArchive?: BStr | undefined;
  receivePack?: BStr | undefined;
  family?: 4 | 6 | undefined;
  verbose?: number;
  quiet?: boolean;
  progress?: boolean;
  /** Whether pushes may leave out what the server has. */
  thin?: boolean;
  /** Asked for by the user, in place of those configured for the remote. */
  serverOptions?: readonly BStr[] | undefined;
  masked?: Masked | undefined;
}

/** A way to exchange refs and objects with one other repository. */
export interface Transport {
  readonly by: Party;
  readonly url: BStr;
  /** How the other end names objects; known once its refs are listed. */
  readonly algo: HashAlgo | null;
  /** What not to show of its messages. */
  readonly masked?: Masked | undefined;
  /** Told first what fetches are going to ask for, to complain about what is not possible here. */
  wish?(o: Partial<FetchPackOptions>): void;
  /** Get ready for a push before it is clear what to push, for those that do so. */
  prepare?(): Promise<void>;
  listRefs(o?: ListOptions): Promise<RemoteRef[]>;
  /** The refs as the receiving end sees them. */
  listForPush(): Promise<RemoteRef[]>;
  /** Tags of what is fetched are of interest too. */
  followTags?(): Promise<void>;
  fetch(sought: Sought[], o: FetchPackOptions): Promise<FetchPackResult>;
  /** Only find out which commits below `tips` the other end has too. Null after a warning when it cannot tell. */
  negotiate(tips: readonly Oid[], include?: readonly Oid[]): Promise<Oid[] | null>;
  /** Facts about objects without fetching them, in the order asked; null for objects the other end does not have. */
  /** Bundles that the server would like us to get before we fetch from it. */
  recommendedBundles?(): Promise<BundleList | null>;
  objectInfo(oids: readonly Oid[], fields: readonly InfoField[]): Promise<(RemoteInfo | null)[]>;
  /** Get hold of the program that makes archives. */
  openArchiver(): Promise<Channel>;
  /** Whether the server lets refs be deleted; known after listForPush. */
  readonly canDelete: boolean;
  /** Carry out updates and note in each what became of it. False when something else went wrong, null when the server never answered. */
  push(updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean | null>;
  /** Hang up; `break` without the usual goodbye. */
  close(how?: "break"): Promise<void>;
}

/** Use a transport and hang up in the end, whatever happens. After a failure that comes last, as the other end may complain about it. */
export async function using<T>(t: Transport, work: (t: Transport) => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await work(t);
  } catch (e) {
    t.by.ctx.onExit(() => void t.close("break").catch(() => {}));
    throw e;
  }
  await t.close();
  return result;
}

/** Choose the way to reach an address. */
export function openTransport(by: Party, remote: Remote | null, url: BStr, given: TransportOptions): Transport {
  const o = { ...given, masked: maskedFrom(by.ctx, by.config, url) };
  const prefix = helperPrefix(url);
  if (prefix || remote?.vcs) {
    const { name, address } = prefix ?? { name: remote!.vcs!, address: url };
    // Web servers need no program, unless the address makes no sense.
    if (/^(?:https?|ftps?)$/.test(name) && /^(?:https?|ftps?):\/\//.test(address)) return openHttp(by, address, o, remote);
    return new HelperTransport(by, name, address, url, o, remote);
  }
  if (isLocalPath(url)) {
    const path = resolve(by.repo?.top ?? by.ctx.cwd, url);
    if (isBundle(by.ctx, path)) return new BundleTransport(by, url, path, o);
  }
  const scheme = isUrl(url) ? url.slice(0, url.indexOf(":")) : null;
  if (isLocalPath(url) || scheme === null || NATIVE.has(scheme)) return new NativeTransport(by, url, o, remote);
  if (/^(?:https?|ftps?)$/.test(scheme)) return openHttp(by, url, o, remote);
  return new HelperTransport(by, scheme, url, url, o, remote);
}

/** No other program is involved, but people expect to hear of one when an address or a setting is no good. */
function openHttp(by: Party, url: BStr, o: TransportOptions, remote: Remote | null): Transport {
  const scheme = url.slice(0, url.indexOf(":"));
  requireTransport(by.ctx, by.config, scheme);
  try {
    return new HttpTransport(by, url, o, remote);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    throw new GitError(e.code, `${e.message}\nfatal: remote helper '${scheme}' aborted session`, e.detail === null ? {} : { detail: e.detail });
  }
}

const NATIVE = new Set(["file", "git", "ssh", "git+ssh", "ssh+git"]);
