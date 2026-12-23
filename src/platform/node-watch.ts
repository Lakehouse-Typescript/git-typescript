import * as fs from "node:fs";
import type { BStr } from "../util/bytes.js";
import { bin, unbin } from "../util/bytes.js";
import type { Watcher } from "./types.js";

/** Events the system keeps for us before it starts to drop some. */
function queueLength(): number {
  try {
    return Number(fs.readFileSync("/proc/sys/fs/inotify/max_queued_events", "latin1")) || 16384;
  } catch {
    return 16384;
  }
}

export function nodeWatcher(lost: () => void): Watcher {
  // Nothing tells us that the queue was full, but then at least that many events arrive in one go.
  const many = queueLength() / 2;
  let seen = 0;
  const count = (): void => {
    if (seen++ > 0) return;
    setImmediate(() => {
      const n = seen;
      seen = 0;
      if (n >= many) lost();
    });
  };
  return {
    add(dir: BStr, changed) {
      const w = fs.watch(Buffer.from(unbin(dir)), { encoding: "buffer" }, (event, name) => {
        count();
        if (name === null) lost();
        else changed(bin(name), event === "rename");
      });
      w.on("error", lost);
      return () => w.close();
    },
    // Events and requests that are there together are read in the same turn, before the first of these.
    settled: () => new Promise((resolve) => setImmediate(() => setImmediate(resolve))),
  };
}
