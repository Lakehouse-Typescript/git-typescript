import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { HashAlgo } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { FetchPackOptions, FetchPackResult, Sought } from "./fetch-common.js";
import type { ListOptions } from "./ls-refs.js";
import { NativeTransport } from "./native.js";
import type { PushUpdate } from "./push-match.js";
import type { SendPackOptions } from "./send-pack.js";
import type { RemoteRef } from "./remote-refs.js";
import type { Remote } from "./remote.js";
import { helperPrefix, isLocalPath, isUrl } from "./url.js";

/** Who wants to talk; listing refs needs no repository. */
export interface Party {
  ctx: Context;
  config: Config;
  repo: Repository | null;
}

export interface TransportOptions {
  /** Name in packet traces and complaints. */
  who: string;
  uploadPack?: BStr | undefined;
  receivePack?: BStr | undefined;
  family?: 4 | 6 | undefined;
  verbose?: number;
  quiet?: boolean;
  progress?: boolean;
  serverOptions?: readonly BStr[] | undefined;
}

/** A way to exchange refs and objects with one other repository. */
export interface Transport {
  readonly url: BStr;
  /** How the other end names objects; known once its refs are listed. */
  readonly algo: HashAlgo | null;
  listRefs(o?: ListOptions): Promise<RemoteRef[]>;
  /** The refs as the receiving end sees them. */
  listForPush(): Promise<RemoteRef[]>;
  fetch(sought: Sought[], o: FetchPackOptions): Promise<FetchPackResult>;
  /** Whether the server lets refs be deleted; known after listForPush. */
  readonly canDelete: boolean;
  /** Carry out updates and note in each what became of it. False when something else went wrong. */
  push(updates: readonly PushUpdate[], o: SendPackOptions): Promise<boolean>;
  close(): Promise<void>;
}

/** Choose the way to reach an address. */
export function openTransport(by: Party, remote: Remote | null, url: BStr, o: TransportOptions): Transport {
  const helper = remote?.vcs ?? helperPrefix(url)?.name ?? null;
  const scheme = isUrl(url) ? url.slice(0, url.indexOf(":")) : null;
  if (helper === null && (isLocalPath(url) || scheme === null || NATIVE.has(scheme))) return new NativeTransport(by, url, o);
  throw fatal(`unable to find remote helper for '${helper ?? scheme}'`, "UNSUPPORTED");
}

const NATIVE = new Set(["file", "git", "ssh", "git+ssh", "ssh+git"]);
