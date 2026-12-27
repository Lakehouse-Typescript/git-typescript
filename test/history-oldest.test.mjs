import assert from "node:assert/strict";
import { test } from "node:test";
import { newRepo } from "./helpers.mjs";

test("oldest matching commits keep the requested order across queue wraps", async () => {
  const { repo } = await newRepo();
  for (let i = 1; i <= 11; i++) {
    await repo.commit({ message: `${i % 2 ? "odd" : "even"} ${i}`, allowEmpty: true });
  }
  const all = await repo.log();
  for (const n of [0, 1, 3, 4, 11, 2147483647]) {
    const options = { maxCountOldest: n };
    const expected = n ? all.slice(-n) : [];
    assert.deepEqual(await repo.log(options), expected);
    assert.deepEqual(await Array.fromAsync(repo.walk({ ...options, reverse: true })), [...expected].reverse());
  }
  const oldest = await repo.log({ maxCountOldest: 2, grep: "odd" });
  assert.deepEqual(oldest.map((c) => c.subject), ["odd 3", "odd 1"]);
});

test("oldest counts reject invalid limits and conflicting pagination", async () => {
  const { repo } = await newRepo();
  for (const options of [
    { maxCountOldest: -1 }, { maxCountOldest: 0.5 }, { maxCountOldest: 2147483648 },
    { maxCountOldest: 1, maxCount: 0 }, { maxCountOldest: 3, skip: 1 },
  ]) {
    await assert.rejects(repo.log(options), { code: "INVALID_ARGUMENT" });
    await assert.rejects(repo.walk(options).next(), { code: "INVALID_ARGUMENT" });
  }
});

test("each retained reflog entry keeps its selector and message", async () => {
  const { repo } = await newRepo();
  for (let i = 1; i <= 6; i++) await repo.commit({ message: `m${i}`, allowEmpty: true });
  const args = ["log", "-g", "--format=%gD %gs %s"];
  const all = (await repo.run(args)).stdout.trimEnd().split("\n");
  const kept = (await repo.run([...args, "--max-count-oldest=3"])).stdout.trimEnd().split("\n");
  assert.deepEqual(kept, all.slice(-3));
  assert.deepEqual(kept.map((line) => line.split(" ")[0]), ["HEAD@{3}", "HEAD@{4}", "HEAD@{5}"]);
});
