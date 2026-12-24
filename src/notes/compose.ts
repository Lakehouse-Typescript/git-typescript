import { fileFromTop } from "../cli/filename.js";
import { runGit } from "../cli/nested.js";
import { launchEditor } from "../commit/editor.js";
import { commentLines, commentPrefix, stripSpace } from "../commit/message.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { removeFile, writeText } from "../util/fsutil.js";

/** Where the text of a note comes from: said on the command line, a file ("-" for standard input), or another blob. */
export interface NotePart {
  from: "text" | "file" | "blob";
  value: BStr;
  /** Not cleaned up by default. */
  verbatim?: boolean;
}

export interface NoteText {
  parts: NotePart[];
  /** Goes between the parts; null for nothing. */
  separator: BStr | null;
  /** Clean up white space; null leaves it to the kind of the part. */
  strip: boolean | null;
  edit: boolean;
}

const stripped = (t: NoteText, last: NotePart | undefined): boolean => t.strip ?? !last?.verbatim;

function read(repo: Repository, part: NotePart): BStr {
  const { ctx } = repo;
  if (part.from === "text") return part.value;
  if (part.from === "file") {
    try {
      return bin(part.value === "-" ? ctx.stdin.readAll() : ctx.fs.readFile(fileFromTop(repo, part.value)));
    } catch (e) {
      throw fatal(`could not open or read '${part.value}': ${strerror(e)}`);
    }
  }
  const oid = resolveObject(repo, part.value);
  const o = repo.odb.tryRead(oid);
  if (!o) throw fatal(`failed to read object '${part.value}'.`, "OBJECT_NOT_FOUND");
  if (o.type !== "blob") throw fatal(`cannot read note data from non-blob object '${part.value}'.`, "OBJECT_TYPE_MISMATCH");
  return bin(o.data);
}

/** The parts put together. */
export function joinParts(repo: Repository, t: NoteText): BStr {
  let text = "";
  for (const part of t.parts) {
    const more = read(repo, part);
    if (text !== "" && t.separator !== null) text += t.separator;
    text += more;
    if (stripped(t, part)) text = stripSpace(text);
  }
  return text;
}

export function resolveObject(repo: Repository, name: BStr): Oid {
  const at = revisions(repo).find(name);
  if (!at) throw fatal(`failed to resolve '${name}' as a valid ref.`, "REVISION_NOT_FOUND");
  return at.oid;
}

const HEADING = "\nWrite/edit the notes for the following object:\n\n";

/** Let the user change the text of a note, with the object shown below it. */
export async function editNote(repo: Repository, oid: Oid, start: BStr, t: NoteText): Promise<BStr> {
  const { ctx } = repo;
  const file = repo.gitPath("NOTES_EDITMSG");
  const prefix = commentPrefix(repo);
  const shown = await runGit(ctx, ["show", "--stat", "--no-notes", oid], { stderr: "inherit" });
  if (shown.status) throw fatal(`failed to finish 'show' for object '${oid}'`);
  writeText(ctx.fs, file, `${start}\n${commentLines(HEADING, prefix)}${commentLines(shown.stdout, prefix)}`);
  let text: BStr;
  try {
    text = await launchEditor(repo, file);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.error(e.message);
    throw fatal("please supply the note contents using either -m or -F option");
  }
  removeFile(ctx.fs, file);
  return stripped(t, t.parts.at(-1)) ? stripSpace(text, prefix) : text;
}
