import * as net from "node:net";
import type { Network } from "./types.js";
import { sinkOf } from "./node.js";

export const nodeNetwork: Network = {
  http() {
    return Promise.reject(new Error("http transport not wired yet"));
  },
  tcp(host, port) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host, port });
      s.once("error", reject);
      s.once("connect", () => {
        const it = s[Symbol.asyncIterator]();
        resolve({
          source: {
            async read() {
              const r = await it.next();
              return r.done ? null : (r.value as Uint8Array);
            },
            close: () => void s.destroy(),
          },
          sink: sinkOf(s),
          close: () => void s.destroy(),
        });
      });
    });
  },
};
