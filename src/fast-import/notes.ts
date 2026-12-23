import { isDir } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import type { TreeNode, WorkingTree } from "./tree.js";

/** How many directory levels a given number of notes is spread over. */
export function fanoutFor(notes: number): number {
  let levels = 0;
  for (; notes > 0xff; notes = Math.floor(notes / 256)) levels++;
  return levels;
}

/** Where the note for an object lies: every level takes two digits of its name. */
export function notePath(oid: BStr, fanout: number): BStr {
  let path = "";
  for (let i = 0; i < fanout; i++) path += oid.slice(i * 2, i * 2 + 2) + "/";
  return path + oid.slice(fanout * 2);
}

const HEX = /^[0-9a-f]+$/;

/** Notes below a directory. `left` is the number of digits that are still missing on the way here. */
export function countNotes(tree: WorkingTree, dir: TreeNode, left: number): number {
  if (dir.notes !== null) return dir.notes;
  let n = 0;
  for (const [name, k] of tree.kidsOf(dir)) {
    if (!HEX.test(name)) continue;
    if (!isDir(k.mode)) {
      if (name.length === left) n++;
    } else if (name.length === 2 && left > 2) n += countNotes(tree, k, left - 2);
  }
  return (dir.notes = n);
}

function* findNotes(tree: WorkingTree, dir: TreeNode, left: number, above: BStr): Generator<{ path: BStr; node: TreeNode }> {
  for (const [name, node] of tree.kidsOf(dir)) {
    if (!HEX.test(name)) continue;
    if (!isDir(node.mode)) {
      if (name.length === left) yield { path: above + name, node };
    } else if (name.length === 2 && left > 2) yield* findNotes(tree, node, left - 2, `${above}${name}/`);
  }
}

/** Move all notes to where they belong with this fanout. */
export function spreadNotes(tree: WorkingTree, digits: number, fanout: number): void {
  for (const { path, node } of [...findNotes(tree, tree.root, digits, "")]) {
    const to = notePath(path.replaceAll("/", ""), fanout);
    if (to === path) continue;
    tree.remove(path);
    tree.set(to, node);
  }
}
