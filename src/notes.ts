import type { Oid } from "./objects/hash.js";
import type { Repository } from "./repository.js";
import { bin, type BStr } from "./util/bytes.js";
import { wildmatch } from "./util/wildmatch.js";

/** Reading the notes attached to objects. */

export const DEFAULT_NOTES_REF = "refs/notes/commits";

/** "x" and "notes/x" both mean refs/notes/x. */
export function expandNotesRef(ref: BStr): BStr {
  if (ref.startsWith("refs/notes/")) return ref;
  return ref.startsWith("notes/") ? "refs/" + ref : "refs/notes/" + ref;
}

/** The ref that notes commands use when none is named. */
export function defaultNotesRef(repo: Repository): BStr {
  return repo.ctx.env["GIT_NOTES_REF"] ?? repo.config.get("core.notesref") ?? DEFAULT_NOTES_REF;
}

/** The notes of one ref. Directories of the fan-out are read when something in them is asked for. */
export class NotesTree {
  private readonly dirs = new Map<Oid, Map<BStr, Oid>>();
  private readonly root: Oid | null;
  constructor(
    readonly repo: Repository,
    readonly ref: BStr,
  ) {
    const oid = repo.refs.oid(ref);
    this.root = oid === null ? null : repo.peelTo(oid, "tree");
  }

  private dir(tree: Oid): Map<BStr, Oid> {
    let m = this.dirs.get(tree);
    if (!m) this.dirs.set(tree, (m = new Map(this.repo.tree(tree).map((e) => [e.name, e.oid]))));
    return m;
  }

  /** The object holding the note for `oid`. */
  find(oid: Oid): Oid | null {
    let tree = this.root;
    for (let at = 0; tree !== null; at += 2) {
      const d = this.dir(tree);
      const note = d.get(oid.slice(at));
      if (note !== undefined) return note;
      tree = d.get(oid.slice(at, at + 2)) ?? null;
    }
    return null;
  }

  text(oid: Oid): BStr | null {
    const note = this.find(oid);
    if (note === null) return null;
    const o = this.repo.odb.tryRead(note);
    return o?.type === "blob" && o.data.length ? bin(o.data) : null;
  }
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
  clear(): void {
    this.show = false;
    this.standard = null;
    this.refs.length = 0;
  }
  open(repo: Repository): DisplayNotes {
    const names = new Set<BStr>();
    const { ctx, config } = repo;
    const add = (spec: BStr): void => {
      if (/[*?[]/.test(spec)) {
        for (const r of repo.refs.list("")) if (wildmatch(spec, r.name)) names.add(r.name);
      } else if (repo.refs.oid(spec) === null) ctx.warning(`notes ref ${spec} is invalid`);
      else names.add(spec);
    };
    if (this.standard ?? !this.refs.length) {
      names.add(defaultNotesRef(repo));
      const env = ctx.env["GIT_NOTES_DISPLAY_REF"];
      const more = env !== undefined ? env.split(":") : config.list("notes.displayref");
      for (const r of more) if (r !== "") add(r);
    }
    this.refs.forEach(add);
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
      const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
      for (const l of lines) out += (raw ? "" : "    ") + l + "\n";
    }
    return out;
  }
}
