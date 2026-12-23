import { checkCommitSignature, checkSignature, splitSignature } from "../commit/signature.js";
import { diffColors } from "../diff/colors.js";
import type { CommitNode, Repository } from "../repository.js";
import { bin, type BStr } from "../util/bytes.js";

/** What --show-signature adds: the verdict on a commit and on the signed tags it merges. */
export function signatureLines(repo: Repository, c: CommitNode, color: boolean): BStr {
  const colors = diffColors(repo.config, color);
  const paint = (text: BStr, good: boolean): BStr => {
    const start = good ? colors.frag : colors.whitespace;
    return text.replace(/[^\n]*\n|[^\n]+$/g, (l) => {
      const nl = l.endsWith("\n");
      return start + (nl ? l.slice(0, -1) : l) + colors.reset + (nl ? "\n" : "");
    });
  };
  const raw = bin(repo.odb.read(c.oid, "commit").data);
  const own = checkCommitSignature(repo, raw);
  let out = own.result === "N" && own.output === "" ? "" : paint(own.output, own.valid);
  for (const tag of mergedTags(raw)) {
    const name = /^object ([0-9a-f]+)\ntype commit\ntag ([^\n]*)\n/.exec(tag);
    const { payload, signature } = splitSignature(tag);
    let head = "malformed mergetag\n";
    let known = false;
    if (name) {
      const at = c.parents.indexOf(name[1]!);
      known = at >= 0;
      if (!known) head = `tag ${name[2]} names a non-parent ${name[1]}\n`;
      else head = c.parents.length <= 2 ? `merged tag '${name[2]}'\n` : `parent #${at + 1}, tagged '${name[2]}'\n`;
    }
    const check = signature === "" ? null : checkSignature(repo, payload, signature);
    const good = known && (check?.valid ?? false);
    out += paint(head + (check ? check.output || "No signature\n" : ""), good);
  }
  return out;
}

/** The tags recorded in "mergetag" headers. */
function mergedTags(raw: BStr): BStr[] {
  const end = raw.indexOf("\n\n");
  const head = raw.slice(0, end < 0 ? raw.length : end + 1);
  return [...head.matchAll(/^mergetag ([^\n]*(?:\n [^\n]*)*)/gm)].map((m) => m[1]!.replace(/\n /g, "\n") + "\n");
}
