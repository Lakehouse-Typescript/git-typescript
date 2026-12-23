import { missingValue } from "../config/config.js";
import { isNotesRef, matchingNotesRefs } from "../notes.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { COMBINE, type Combine, type CombineMode } from "./combine.js";
import { commitNotes } from "./commit.js";
import { NotesTree } from "./tree.js";

const isMode = (v: BStr): v is CombineMode => Object.hasOwn(COMBINE, v);

/** Copies notes from commits to their rewritten versions, as the notes.rewrite* settings ask for. */
export class NotesRewriter {
  private constructor(
    private readonly trees: readonly NotesTree[],
    private readonly combine: Combine,
  ) {}

  /** Null when `command` ("amend", "rebase") does not carry any notes over. */
  static open(repo: Repository, command: BStr): NotesRewriter | null {
    const { ctx, config } = repo;
    if (!config.bool(`notes.rewrite.${command}`, true)) return null;
    const complain = (what: string, value: BStr): CombineMode => {
      ctx.error(`Bad ${what} value: '${value}'`);
      return "ignore";
    };
    const fromEnv = ctx.env["GIT_NOTES_REWRITE_MODE"];
    const fromConfig = config.get("notes.rewritemode");
    let mode: CombineMode = "concatenate";
    if (fromConfig !== null && fromEnv === undefined) mode = isMode(fromConfig) ? fromConfig : complain("notes.rewriteMode", fromConfig);
    if (fromEnv !== undefined) mode = isMode(fromEnv) ? fromEnv : complain("GIT_NOTES_REWRITE_MODE", fromEnv);
    const wanted: BStr[] = [];
    const refs = ctx.env["GIT_NOTES_REWRITE_REF"];
    if (refs !== undefined) wanted.push(...refs.split(":").filter((r) => r !== ""));
    else {
      for (const e of config.all("notes.rewriteref")) {
        if (e.value === null) throw missingValue(e);
        const r = e.value;
        if (isNotesRef(r)) wanted.push(r);
        else ctx.warning(`Refusing to rewrite notes in ${r} (outside of refs/notes/)`);
      }
    }
    const names = matchingNotesRefs(repo, wanted);
    return names.size ? new NotesRewriter([...names].map((n) => new NotesTree(repo, n)), COMBINE[mode]) : null;
  }

  copy(from: Oid, to: Oid): void {
    for (const t of this.trees) copyNote(t, from, to, true, this.combine);
  }

  finish(message: BStr): void {
    for (const t of this.trees) commitNotes(t, message);
  }
}

/** Let notes follow commits that `command` replaced, given as pairs of old and new. */
export function copyRewrittenNotes(repo: Repository, command: "amend" | "rebase", pairs: readonly (readonly [Oid, Oid])[]): void {
  const rewriter = NotesRewriter.open(repo, command);
  if (!rewriter) return;
  for (const [from, to] of pairs) rewriter.copy(from, to);
  rewriter.finish(`Notes added by 'git ${command === "amend" ? "commit --amend" : "notes copy"}'`);
}

/** Give `to` the note of `from`. False when it has one already that must stay. */
export function copyNote(notes: NotesTree, from: Oid, to: Oid, force: boolean, combine: Combine = COMBINE.overwrite): boolean {
  const note = notes.find(from);
  const old = notes.find(to);
  if (old !== null && !force) return false;
  const now = old === null || old === note ? note : combine(notes.repo, old, note);
  if (now !== null) notes.set(to, now);
  else notes.remove(to);
  return true;
}
