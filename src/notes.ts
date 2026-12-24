import type { Oid } from "./objects/hash.js";
import { NotesTree, notesTip } from "./notes/tree.js";
import type { Repository } from "./repository.js";
import type { BStr } from "./util/bytes.js";
import { wildmatch } from "./util/wildmatch.js";

export const DEFAULT_NOTES_REF = "refs/notes/commits";

/** "x" and "notes/x" both mean refs/notes/x. */
export function expandNotesRef(ref: BStr): BStr {
  if (ref.startsWith("refs/notes/")) return ref;
  return ref.startsWith("notes/") ? "refs/" + ref : "refs/notes/" + ref;
}

/** Notes are only ever written below here. */
export const isNotesRef = (ref: BStr): boolean => ref.startsWith("refs/notes/");

/** The ref that notes commands use when none is named. */
export function defaultNotesRef(repo: Repository): BStr {
  return repo.ctx.env["GIT_NOTES_REF"] ?? repo.config.get("core.notesref") ?? DEFAULT_NOTES_REF;
}

/** Names from a list of refs and patterns; those that are missing get a warning. */
export function matchingNotesRefs(repo: Repository, specs: Iterable<BStr>): Set<BStr> {
  const names = new Set<BStr>();
  for (const spec of specs) {
    if (/[*?[]/.test(spec)) {
      for (const r of repo.refs.list("")) if (wildmatch(spec, r.name)) names.add(r.name);
    } else if (notesTip(repo, spec) === null) repo.ctx.warning(`notes ref ${spec} is invalid`);
    else names.add(spec);
  }
  return names;
}

/** Which notes `git log` shows, built up from its options. */
export class NotesSelection {
  /** null: only when no ref was named. */
  standard: boolean | null = null;
  /** null: up to the command. */
  show: boolean | null = null;
  readonly refs: BStr[] = [];

  add(ref: BStr): void {
    this.show = true;
    this.refs.push(expandNotesRef(ref));
  }
  addStandard(): void {
    this.show = true;
    this.standard = true;
  }
  /** --[no-]standard-notes chooses the notes, without asking for any. */
  wantStandard(on: boolean): void {
    if (on) this.show ??= false;
    this.standard = on;
  }
  clear(): void {
    this.show = false;
    this.standard = null;
    this.refs.length = 0;
  }
  open(repo: Repository): DisplayNotes {
    const names = new Set<BStr>();
    const { ctx, config } = repo;
    const add = (specs: BStr[]): void => matchingNotesRefs(repo, specs).forEach((n) => names.add(n));
    if (this.standard ?? !this.refs.length) {
      names.add(defaultNotesRef(repo));
      const env = ctx.env["GIT_NOTES_DISPLAY_REF"];
      const more = env !== undefined ? env.split(":") : config.list("notes.displayref");
      add(more.filter((r) => r !== ""));
    }
    add(this.refs);
    return new DisplayNotes([...names].map((n) => new NotesTree(repo, n)));
  }
}

export class DisplayNotes {
  constructor(readonly trees: readonly NotesTree[]) {}

  /** The notes with headings and indented, as after a commit message; or bare, as %N shows them. */
  format(oid: Oid, raw: boolean, map: (s: BStr) => BStr = (s) => s): BStr {
    let out = "";
    for (const t of this.trees) {
      let text = t.text(oid);
      if (text === null) continue;
      text = map(text);
      if (!raw) out += t.ref === DEFAULT_NOTES_REF ? "\nNotes:\n" : `\nNotes (${t.ref.replace(/^refs\/(notes\/)?/, "")}):\n`;
      if (text.endsWith("\n")) text = text.slice(0, -1);
      if (text === "") continue;
      const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split(/[\n\0]/);
      for (const l of lines) out += (raw ? "" : "    ") + l + "\n";
    }
    return out;
  }
}
