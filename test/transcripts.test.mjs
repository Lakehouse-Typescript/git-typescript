import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { folder, names, parse, play } from "./transcripts.mjs";

const wanted = process.env.TRANSCRIPT;
for (const name of names().filter((n) => !wanted || n === wanted)) {
  const t = parse(fs.readFileSync(`${folder}${name}.md`, "utf8"));
  for (const where of t.only.filter((p) => !process.env.GIT_BINARY || p !== "memory"))
    test(`${name} (${where})`, () => play(t, where, (s, got) => assert.deepEqual(got, s.want, `${name}.md:${s.at} $ ${s.command}`)));
}
