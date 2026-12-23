import type { Repository } from "./repository.js";
import { revisions } from "./revision/parse.js";
import { bin, trimBytes, type BStr } from "./util/bytes.js";
import { isErrno, strerror } from "./util/errors.js";

interface Target {
  name: BStr | null;
  email: BStr | null;
}
interface Entry extends Target {
  /** Replacements that also depend on the old name, by lower-case name. */
  byName: Map<BStr, Target>;
}

/** Canonical names and addresses of people, from .mailmap and friends. */
export class Mailmap {
  private readonly byEmail = new Map<BStr, Entry>();

  get size(): number {
    return this.byEmail.size;
  }

  addText(text: BStr): void {
    for (const line of text.split("\n")) this.addLine(line);
  }

  private addLine(line: BStr): void {
    if (line.startsWith("#")) return;
    const one = nameAndEmail(line, false);
    if (!one) return;
    const two = nameAndEmail(line.slice(one.end), true);
    if (two) this.add(one.name, one.email, two.name, two.email);
    else this.add(one.name, null, null, one.email);
  }

  private add(name: BStr | null, email: BStr | null, oldName: BStr | null, oldEmail: BStr): void {
    const key = oldEmail.toLowerCase();
    let e = this.byEmail.get(key);
    if (!e) this.byEmail.set(key, (e = { name: null, email: null, byName: new Map() }));
    if (oldName !== null) {
      e.byName.set(oldName.toLowerCase(), { name, email });
      return;
    }
    if (name !== null) e.name = name;
    if (email !== null) e.email = email;
  }

  /** The canonical form; parts without a replacement come back as they are. */
  map(name: BStr, email: BStr): { name: BStr; email: BStr } {
    const e = this.byEmail.get(email.toLowerCase());
    const t = e && (e.byName.get(name.toLowerCase()) ?? e);
    return t ? { name: t.name ?? name, email: t.email ?? email } : { name, email };
  }

  /** A commit or tag with the people of its header replaced. */
  mapHeader(text: BStr): BStr {
    const end = text.indexOf("\n\n") + 1 || text.length;
    const head = text.slice(0, end).replace(/^(author|committer|tagger) ([^<\n]*)<([^>\n]*)>/gm, (all: BStr, role: BStr, name: BStr, email: BStr) => {
      const was = trimBytes(name);
      const is = this.map(was, email);
      return is.name === was && is.email === email ? all : `${role} ${is.name} <${is.email}>`;
    });
    return head + text.slice(end);
  }

  /** Everything the repository's configuration names, later files taking precedence. A link in the work tree is not trusted. */
  static load(repo: Repository | null, followLinks = false): Mailmap {
    const m = new Mailmap();
    if (!repo) return m;
    const { config } = repo;
    if (repo.workTree !== null) m.addFile(repo, repo.workTree + "/.mailmap", ".mailmap", followLinks);
    const blob = config.get("mailmap.blob") ?? (repo.bare ? "HEAD:.mailmap" : null);
    if (blob !== null) m.addBlob(repo, blob);
    const file = config.path("mailmap.file", repo.ctx);
    if (file !== null) m.addFile(repo, repo.ctx.abs(file), file, true);
    return m;
  }

  /** Read a file; one that does not exist adds nothing. */
  addFile(repo: Repository, path: BStr, shown: BStr, followLinks: boolean): void {
    const { fs } = repo.ctx;
    if (!followLinks && ((fs.lstat(path)?.mode ?? 0) & 0o170000) === 0o120000) {
      repo.ctx.error(`unable to open mailmap at ${shown}: Too many levels of symbolic links`);
      return;
    }
    try {
      this.addText(bin(fs.readFile(path)));
    } catch (e) {
      if (!isErrno(e, "ENOENT", "EISDIR", ...(followLinks ? [] : ["ENOTDIR"]))) repo.ctx.error(`unable to open mailmap at ${shown}: ${strerror(e)}`);
    }
  }

  addBlob(repo: Repository, spec: BStr): void {
    const oid = findObject(repo, spec);
    if (oid === null) return;
    const o = repo.odb.tryRead(oid);
    if (!o) repo.ctx.error(`unable to read mailmap object at ${spec}`);
    else if (o.type !== "blob") repo.ctx.error(`mailmap is not a blob: ${spec}`);
    else this.addText(bin(o.data));
  }
}

function nameAndEmail(s: BStr, emptyEmail: boolean): { name: BStr | null; email: BStr; end: number } | null {
  const lt = s.indexOf("<");
  const gt = lt < 0 ? -1 : s.indexOf(">", lt + 1);
  if (gt < 0 || (!emptyEmail && gt === lt + 1)) return null;
  const name = trimBytes(s.slice(0, lt));
  return { name: name === "" ? null : name, email: s.slice(lt + 1, gt), end: gt + 1 };
}

function findObject(repo: Repository, spec: BStr): BStr | null {
  try {
    return revisions(repo).find(spec, { quiet: true })?.oid ?? null;
  } catch {
    return null;
  }
}

const cache = new WeakMap<Repository, Mailmap>();
/** The repository's mailmap, read once. */
export function mailmap(repo: Repository): Mailmap {
  let m = cache.get(repo);
  if (!m) cache.set(repo, (m = Mailmap.load(repo)));
  return m;
}
