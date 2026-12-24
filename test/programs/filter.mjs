#!/usr/bin/env node
// A long-running filter: clean writes upper case, smudge lower case; "wait" in a file's name delays it.
import { readSync, writeSync } from "node:fs";

function bytes(n) {
  const b = Buffer.alloc(n);
  for (let at = 0; at < n; ) {
    const got = readSync(0, b, at, n - at, null);
    if (got === 0) process.exit(0);
    at += got;
  }
  return b;
}
const packet = () => {
  const n = parseInt(bytes(4).toString(), 16);
  return n === 0 ? null : bytes(n - 4);
};
const list = () => {
  const l = [];
  for (let p = packet(); p; p = packet()) l.push(p.toString().trimEnd());
  return l;
};
const send = (...lines) => writeSync(1, lines.map((l) => (l === null ? "0000" : (l.length + 4).toString(16).padStart(4, "0") + l)).join(""));

list();
send("git-filter-server\n", "version=2\n", null);
list();
send("capability=clean\n", "capability=smudge\n", "capability=delay\n", null);
const late = new Map();
for (;;) {
  const head = Object.fromEntries(list().map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  if (head.command === "list_available_blobs") {
    send(...[...late.keys()].map((n) => `pathname=${n}\n`), null, "status=success\n", null);
    if (late.asked) late.clear();
    late.asked = true;
    continue;
  }
  let text = "";
  for (let p = packet(); p; p = packet()) text += p.toString();
  if (head.pathname.includes("wait") && head["can-delay"] === "1") {
    late.set(head.pathname, text);
    send("status=delayed\n", null);
    continue;
  }
  if (late.has(head.pathname)) text = late.get(head.pathname);
  if (text.startsWith("fail")) send("status=error\n", null);
  else send("status=success\n", null, head.command === "clean" ? text.toUpperCase() : text.toLowerCase(), null, null);
}
