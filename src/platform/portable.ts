import type { BStr } from "../util/bytes.js";
import { pureHash, pureHasher, pureHmac } from "./hash/sha.js";
import { MemoryFileSystem } from "./memory-fs.js";
import { offsetFor } from "./timezone.js";
import type { FileSystem, HashName, Network, Platform, Zlib } from "./types.js";
import { deflateBare, deflateZlib, gunzip, gzip } from "./zlib/deflate.js";
import { crc32, inflateRaw } from "./zlib/inflate.js";

/** A platform that needs nothing but the language itself: browsers, workers, edge runtimes, tests. */

export const portableZlib: Zlib = {
  inflate: (input, size) => inflateRaw(input, size),
  inflatePrefix: (input, count) => inflateRaw(input, undefined, count).data,
  deflate: deflateZlib,
  deflatePart: deflateBare,
  gzip,
  gunzip,
  crc32,
};

export interface PortableOptions {
  fs?: FileSystem | undefined;
  network?: Network | undefined;
  /** Milliseconds since the epoch. */
  now?: (() => number) | undefined;
  /** Shown in reflogs when no name is configured. */
  user?: { name: BStr; home?: BStr } | undefined;
}

export function portablePlatform(o: PortableOptions = {}): Platform {
  const now = o.now ?? ((): number => Date.now());
  const home = o.user?.home ?? "/home/user";
  return {
    name: "browser",
    fs: o.fs ?? new MemoryFileSystem(now),
    zlib: portableZlib,
    hash: (algo: HashName, ...parts) => pureHash(algo, ...parts),
    createHash: (algo) => pureHasher(algo),
    hmac: (algo, key, data) => pureHmac(algo, key, data),
    randomBytes(n) {
      const out = new Uint8Array(n);
      // The API hands out at most 64 KiB per call.
      for (let at = 0; at < n; at += 65536) globalThis.crypto.getRandomValues(out.subarray(at, Math.min(n, at + 65536)));
      return out;
    },
    now,
    tzOffset: (epochSec, tz) => offsetFor(epochSec, tz, (s) => -new Date(s * 1000).getTimezoneOffset()),
    pid: () => 1,
    uid: () => 0,
    umask: () => 0o022,
    hostname: () => "localhost",
    facts: () => ({ system: "browser", release: "unknown", version: "unknown", machine: "unknown", runtime: [] }),
    user: () => (o.user ? { name: o.user.name, gecos: o.user.name, home } : null),
    homeOf: () => null,
    cpus: () => 1,
    sleep(ms) {
      const until = Date.now() + ms;
      while (Date.now() < until);
    },
    ...(o.network ? { network: o.network } : {}),
    isatty: () => false,
    columns: () => null,
  };
}
