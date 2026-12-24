// Loaded before an example of the documentation runs.
import assert from "node:assert/strict";
import http from "node:http";

export function __same(got, want, line) {
  assert.deepEqual(got, want, `${line}\n  is ${JSON.stringify(got)}`);
}

// A server in an example takes any free port, and the example ends without being stopped.
const { listen } = http.Server.prototype;
http.Server.prototype.listen = function (_port, ...rest) {
  return listen.call(this.unref(), 0, "127.0.0.1", ...rest.filter((r) => typeof r === "function"));
};
