import * as fs from "node:fs";
import type { Socket } from "node:net";
import type { BStr } from "../util/bytes.js";
import { toText } from "../util/bytes.js";
import { dns, net } from "./builtins.js";
import { retry, sinkOf, sourceOf } from "./node.js";
import type { Connection, Duplex, Listener, Network } from "./types.js";

function duplex(s: Socket): Duplex {
  return { source: sourceOf(s), sink: sinkOf(s), close: () => void s.destroy() };
}

const peerOf = (s: Socket): Connection["peer"] => (s.remoteAddress === undefined ? null : { address: s.remoteAddress.replace(/^::ffff:(?=\d+\.)/, ""), port: s.remotePort ?? 0 });

async function canonicalName(host: string): Promise<string> {
  const same = (name: string): boolean => name.toLowerCase() === host.toLowerCase();
  try {
    for (const line of fs.readFileSync("/etc/hosts", "latin1").split("\n")) {
      const names = line.replace(/#.*/, "").trim().split(/\s+/).slice(1);
      if (names.some(same)) return names[0]!;
    }
  } catch {
    // Not every system has the file.
  }
  let name = host;
  for (let i = 0; i < 8; i++) {
    const next = await dns().resolveCname(name).catch(() => []);
    if (!next[0]) break;
    name = next[0];
  }
  return name;
}

function connect(open: () => Socket): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const s = open();
    s.once("error", reject);
    s.once("connect", () => {
      s.off("error", reject);
      s.setNoDelay(true);
      resolve({ ...duplex(s), peer: peerOf(s) });
    });
  });
}

/** Socket names are limited to about a hundred bytes; go through the open directory when a path is longer. */
function withShortPath<T>(path: BStr, use: (p: string) => T): T {
  const full = toText(path);
  if (path.length < 100) return use(full);
  const slash = full.lastIndexOf("/");
  const dir = fs.openSync(full.slice(0, slash) || "/", "r");
  try {
    return use(`/proc/self/fd/${dir}/${full.slice(slash + 1)}`);
  } finally {
    fs.closeSync(dir);
  }
}

/** Loaded when first needed, as most commands talk to nobody. */
let client: Network["http"] | null = null;
let ftp: Network["http"] | null = null;

export const nodeNetwork: Network = {
  http: async (req) => {
    if (/^ftps?:/.test(req.url) && !/^https?$/.test(req.proxy?.kind ?? "")) return (ftp ??= (await import("./node-ftp.js")).ftpClient())(req);
    return (client ??= (await import("./node-http.js")).httpClient())(req);
  },
  tcp: (host, port, opts) => connect(() => net().connect({ host, port, family: opts?.family ?? 0 })),
  unix: (path) => connect(() => withShortPath(path, (p) => net().connect({ path: p }))),
  unixSync(path) {
    const s = withShortPath(path, (p) => net().connect({ path: p }));
    s.on("error", () => {});
    s.unref();
    // Connecting to a path is done at once; only the news of it would come later.
    const h = (s as unknown as { _handle: { fd: number; setBlocking(on: boolean): number } })._handle;
    h.setBlocking(true);
    try {
      fs.writeSync(h.fd, new Uint8Array(0));
    } catch {
      s.destroy();
      return null;
    }
    return {
      write(data) {
        for (let at = 0; at < data.length; ) at += retry(() => fs.writeSync(h.fd, data, at));
      },
      read() {
        const b = new Uint8Array(65536);
        const n = retry(() => fs.readSync(h.fd, b));
        return n === 0 ? null : b.subarray(0, n);
      },
      close: () => void s.destroy(),
    };
  },
  async resolve(host) {
    try {
      const found = await dns().lookup(host, { all: true });
      return { addresses: [...new Set(found.map((a) => a.address))], canonical: net().isIP(host) ? host : await canonicalName(host) };
    } catch {
      return null;
    }
  },
  listen(where, onConnection) {
    return new Promise<Listener>((resolve, reject) => {
      const server = net().createServer({ allowHalfOpen: true }, (s) => {
        onConnection({ ...duplex(s), peer: peerOf(s) });
      });
      server.once("error", reject);
      server.once("listening", () => {
        const a = server.address();
        resolve({
          at: a !== null && typeof a === "object" ? { address: a.address, port: a.port } : null,
          close: () => void server.close(),
        });
      });
      if ("path" in where) withShortPath(where.path, (p) => server.listen({ path: p }));
      else server.listen({ port: where.port, host: where.host });
    });
  },
};
