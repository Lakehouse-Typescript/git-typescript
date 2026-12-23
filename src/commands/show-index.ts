import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { hashAlgo, SHA1, type HashAlgo } from "../objects/hash.js";
import { toHex, u32, u64, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

export function showIndex(c: Invocation): number {
  const { ctx } = c;
  let algo: HashAlgo | null = c.maybeRepo?.algo ?? null;
  const o = new Options(ctx, ["git show-index [--object-format=<hash-algorithm>] < <pack-idx-file>"]);
  let name: BStr | null = null;
  o.str("object-format", "hash-algorithm", "specify the hash algorithm to use", (v) => (name = v));
  if (o.parse(c.args).length > 0) throw o.usageError();
  if (name !== null) {
    algo = hashAlgo(name);
    if (!algo) throw fatal("Unknown hash algorithm");
  }
  if (!algo) {
    ctx.warning("assuming SHA-1; use --object-format to override");
    algo = SHA1;
  }
  const raw = algo.rawsz;
  const input = ctx.stdin;
  const take = (n: number, what: string): Uint8Array => {
    const b = input.read(n);
    if (b.length !== n) throw fatal(`unable to read ${what}`);
    return b.slice();
  };
  const head = take(8, "header");
  let table: Uint8Array;
  const v2 = u32(head, 0) === 0xff744f63;
  if (v2) {
    const version = u32(head, 4);
    if (version !== 2) throw fatal("unknown index version");
    table = take(1024, "index");
  } else {
    const rest = take(1016, "index");
    table = new Uint8Array(1024);
    table.set(head);
    table.set(rest, 8);
  }
  let count = 0;
  for (let i = 0; i < 256; i++) {
    const n = u32(table, i * 4);
    if (n < count) throw fatal("corrupt index file");
    count = n;
  }
  if (!v2) {
    for (let i = 0; i < count; i++) {
      const e = take(4 + raw, `entry ${i}/${count}`);
      ctx.out(`${u32(e, 0)} ${toHex(e, 4)}\n`);
    }
    return 0;
  }
  const oids = Array.from({ length: count }, (_, i) => toHex(take(raw, `sha1 ${i}/${count}`)));
  const crcs = Array.from({ length: count }, (_, i) => u32(take(4, `crc ${i}/${count}`), 0));
  const small = Array.from({ length: count }, (_, i) => u32(take(4, `32b offset ${i}/${count}`), 0));
  let wide = 0;
  for (let i = 0; i < count; i++) {
    let offset = small[i]!;
    if (offset >= 0x80000000) {
      if (offset - 0x80000000 !== wide) throw fatal("inconsistent 64b offset index");
      offset = u64(take(8, `64b offset ${wide}`), 0);
      wide++;
    }
    ctx.out(`${offset} ${oids[i]} (${crcs[i]!.toString(16).padStart(8, "0")})\n`);
  }
  return 0;
}
