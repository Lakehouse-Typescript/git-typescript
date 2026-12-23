import * as fs from "node:fs";
import * as net from "node:net";
import type { BStr } from "../util/bytes.js";
import { toText } from "../util/bytes.js";
import { sinkOf, sourceOf } from "./node.js";
import type { Connection, Duplex, Listener, Network } from "./types.js";

function duplex(s: net.Socket): Duplex {
  return { source: sourceOf(s), sink: sinkOf(s), close: () => void s.destroy() };
}

const peerOf = (s: net.Socket): Connection["peer"] => (s.remoteAddress === undefined ? null : { address: s.remoteAddress, port: s.remotePort ?? 0 });

function connect(open: () => net.Socket): Promise<Connection> {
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

export const nodeNetwork: Network = {
  http() {
    return Promise.reject(new Error("http transport not wired yet"));
  },
  tcp: (host, port, opts) => connect(() => net.connect({ host, port, family: opts?.family ?? 0 })),
  unix: (path) => connect(() => withShortPath(path, (p) => net.connect({ path: p }))),
  listen(where, onConnection) {
    return new Promise<Listener>((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true }, (s) => {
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
