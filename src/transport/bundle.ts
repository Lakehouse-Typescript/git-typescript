import { Bundle } from "../bundle/header.js";
import { RECEIVING, unpackBundle } from "../bundle/unpack.js";
import type { HashAlgo } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Party } from "./capability.js";
import { noSubservice } from "./pktline.js";
import type { FetchPackOptions, FetchPackResult, Sought } from "./fetch-common.js";
import type { RemoteRef } from "./remote-refs.js";
import { readFsckSettings } from "./take-pack.js";
import type { Transport, TransportOptions } from "./transport.js";

/** Fetches from a file made by `git bundle`. */
export class BundleTransport implements Transport {
  private bundle: Bundle | null = null;
  readonly canDelete = false;

  constructor(
    private readonly by: Party,
    readonly url: BStr,
    private readonly path: BStr,
    private readonly o: TransportOptions,
  ) {}

  get algo(): HashAlgo | null {
    return this.bundle?.header.algo ?? null;
  }

  private open(): Bundle {
    return (this.bundle ??= Bundle.open(this.by.ctx, this.path));
  }

  wish(o: Partial<FetchPackOptions>): void {
    ignoreWishes(this.by, this.url, { uploadPack: this.o.uploadPack, ...o });
  }

  /** The last one in the file comes first. */
  async listRefs(): Promise<RemoteRef[]> {
    return [...this.open().header.refs].reverse();
  }
  listForPush(): Promise<RemoteRef[]> {
    return this.listRefs();
  }

  async fetch(sought: Sought[], o: FetchPackOptions): Promise<FetchPackResult> {
    const { repo } = this.by;
    if (!repo) throw fatal("Need a repository to unbundle.", "NOT_A_REPOSITORY");
    const bundle = this.open();
    const refs = sought.map((s) => ({ name: s.name, oid: s.oid }));
    for (const s of sought) s.status = "found";
    // The pack can only be read once.
    this.bundle = null;
    try {
      const { config } = repo;
      const strict = config.bool("fetch.fsckobjects") ?? config.bool("transfer.fsckobjects") ?? false;
      const ok = await unpackBundle(repo, bundle, { progress: o.progress && !o.quiet ? RECEIVING : null, fsck: strict ? readFsckSettings(repo, "fetch") : null });
      return { refs, packs: [], connected: false, ...(ok ? {} : { failed: "status" }) };
    } finally {
      bundle.close();
    }
  }

  negotiate(): Promise<null> {
    this.by.ctx.warning("protocol does not support --negotiate-only, exiting");
    return Promise.resolve(null);
  }
  objectInfo(): Promise<never> {
    return Promise.reject(fatal("object-info requires protocol v2", "UNSUPPORTED"));
  }
  openArchiver(): Promise<never> {
    return Promise.reject(noSubservice("git-upload-archive"));
  }
  push(): Promise<boolean> {
    return Promise.resolve(false);
  }
  close(): Promise<void> {
    this.bundle?.close();
    this.bundle = null;
    return Promise.resolve();
  }
}

/** Say which of the things asked for a transport knows nothing about. */
export function ignoreWishes(by: Party, url: BStr, o: Partial<FetchPackOptions> & { uploadPack?: BStr | undefined }): void {
  const ignored: [string, unknown][] = [
    ["uploadpack", o.uploadPack !== undefined],
    ["keep", o.keep],
    ["depth", o.depth],
    ["deepen-since", o.since !== undefined],
    ["deepen-not", o.not?.length],
    ["deepen-relative", o.deepenRelative],
    ["updateshallow", o.updateShallow],
    ["refetch", o.refetch],
    ["filter", o.filter !== undefined],
    ["from-promisor", o.promisor],
  ];
  for (const [name, on] of ignored) if (on) by.ctx.warning(`option "${name}" is ignored for ${url}`);
  if (o.tips) by.ctx.warning("ignoring --negotiation-restrict because the protocol does not support it");
}
