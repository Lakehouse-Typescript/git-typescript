import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { Options } from "../cli/options.js";
import { EditorError, runEditor } from "../commit/editor.js";
import { graftCommit } from "../objects/graft.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { prettyObject } from "../objects/show.js";
import { refuseMalformed } from "../objects/store.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError, strerror } from "../util/errors.js";
import { readText, removeFile } from "../util/fsutil.js";
import { wildmatch } from "../util/wildmatch.js";

type Mode = "list" | "delete" | "edit" | "graft" | "convert";

export async function replace(c: Invocation): Promise<number> {
  const { ctx } = c;
  let mode = null as Mode | null;
  let force = false;
  let raw = false;
  let format = null as BStr | null;
  const p = new Options(ctx, [
    "git replace [-f] <object> <replacement>",
    "git replace [-f] --edit <object>",
    "git replace [-f] --graft <commit> [<parent>...]",
    "git replace [-f] --convert-graft-file",
    "git replace -d <object>...",
    "git replace [--format=<format>] [-l [<pattern>]]",
  ]);
  p.mode("l,list", "list replace refs", () => (mode = "list"));
  p.mode("d,delete", "delete replace refs", () => (mode = "delete"));
  p.mode("e,edit", "edit existing object", () => (mode = "edit"));
  p.mode("g,graft", "change a commit's parents", () => (mode = "graft"));
  p.mode("convert-graft-file", "convert existing graft file", () => (mode = "convert"));
  p.bool("f,force", "replace the ref if it exists", (v) => (force = v), { complete: "never" });
  p.bool("raw", "do not pretty-print contents for --edit", (v) => (raw = v));
  p.str("format", "format", "use this format", (v) => (format = v));
  const args = p.parse(c.args);
  const act = mode ?? (args.length ? "replace" : "list");
  const problem =
    format !== null && act !== "list" ? "--format cannot be used when not listing"
    : force && (act === "list" || act === "delete") ? "-f only makes sense when writing a replacement"
    : raw && act !== "edit" ? "--raw only makes sense with --edit"
    : act === "delete" && !args.length ? "-d needs at least one argument"
    : act === "replace" && args.length !== 2 ? "bad number of arguments"
    : act === "edit" && args.length !== 1 ? "-e needs exactly one argument"
    : act === "graft" && !args.length ? "-g needs at least one argument"
    : act === "convert" && args.length ? "--convert-graft-file takes no argument"
    : act === "list" && args.length > 1 ? "only one pattern can be given with -l"
    : null;
  if (problem) throw p.usageFatal(problem);

  const { repo } = c;
  // Everything here is about the objects themselves.
  repo.seeStored();
  const r = new Replacer(repo, force);
  try {
    switch (act) {
      case "list": r.list(args[0] ?? "*", format ?? "short"); return 0;
      case "delete": return r.remove(args);
      case "replace": r.replace(args[0]!, args[1]!); return 0;
      case "edit": await r.edit(args[0]!, raw); return 0;
      case "graft": r.graft(args); return 0;
      case "convert": return r.convertGrafts();
    }
  } catch (e) {
    if (!(e instanceof GitError) || !(e.code === "INVALID_ARGUMENT" || e.code.startsWith("REF_"))) throw e;
    ctx.error(e.message);
    throw new ExitError(255);
  }
}

const refusal = (message: string): GitError => fatal(message, "INVALID_ARGUMENT");

class Replacer {
  constructor(
    private readonly repo: Repository,
    private readonly force: boolean,
  ) {}

  list(pattern: BStr, format: BStr): void {
    const { repo } = this;
    if (!["", "short", "medium", "long"].includes(format)) throw refusal(`invalid replace format '${format}'\nvalid formats are 'short', 'medium' and 'long'`);
    const base = repo.replaceBase;
    for (const { name, oid } of repo.refs.list(base)) {
      const from = name.slice(base.length);
      if (oid === null || !wildmatch(pattern, from, { pathname: false })) continue;
      if (format === "medium") repo.ctx.out(`${from} -> ${oid}\n`);
      else if (format === "long") {
        const id = this.find(from);
        if (id === null) {
          repo.ctx.error(unresolved(from));
          return;
        }
        repo.ctx.out(`${from} (${this.typeOf(id)}) -> ${oid} (${this.typeOf(oid)})\n`);
      } else repo.ctx.out(from + "\n");
    }
  }

  remove(names: readonly BStr[]): number {
    const { repo } = this;
    let failed = 0;
    for (const n of names) {
      const oid = this.find(n);
      const ref = repo.replaceBase + oid;
      const to = oid === null ? null : repo.refs.oid(ref);
      if (oid === null) repo.ctx.error(unresolved(n));
      else if (to === null) repo.ctx.error(`replace ref '${oid}' not found`);
      else {
        repo.refs.delete(ref, to);
        repo.ctx.out(`Deleted replace ref '${oid}'\n`);
        continue;
      }
      failed = 1;
    }
    return failed;
  }

  replace(name: BStr, by: BStr): void {
    const oid = this.find(name);
    const to = this.find(by);
    if (oid === null) throw refusal(unresolved(name));
    if (to === null) throw refusal(unresolved(by));
    this.put(oid, to, name, by);
  }

  private put(oid: Oid, to: Oid, name: BStr = oid, by: BStr = to): void {
    const { repo, force } = this;
    const from = this.typeOf(oid);
    const type = this.typeOf(to);
    if (!force && from !== type) {
      throw refusal(`Objects must be of the same type.\n'${name}' points to a replaced object of type '${from}'\nwhile '${by}' points to a replacement object of type '${type}'.`);
    }
    const old = this.free(oid);
    repo.refs.update(repo.replaceBase + oid, to, old);
  }

  /** What an object is replaced by now; without force that must be nothing. */
  private free(oid: Oid): Oid {
    const ref = this.repo.replaceBase + oid;
    const old = this.repo.refs.oid(ref);
    if (old !== null && !this.force) throw refusal(`replace ref '${ref}' already exists`);
    return old ?? this.repo.algo.nullOid;
  }

  async edit(name: BStr, raw: boolean): Promise<void> {
    const { repo } = this;
    const { ctx } = repo;
    const oid = this.find(name);
    if (oid === null) throw refusal(`not a valid object name: '${name}'`);
    const type = repo.odb.typeOf(oid);
    if (type === null) throw refusal(`unable to get object type for ${oid}`);
    this.free(oid);
    const file = repo.gitPath("REPLACE_EDITOBJ");
    ctx.fs.writeFile(file, raw || type !== "tree" ? repo.odb.read(oid).data : prettyObject(repo, oid, type, null), { mode: 0o666 });
    try {
      await runEditor(repo, repo.shownGitPath("REPLACE_EDITOBJ"));
    } catch (e) {
      if (!(e instanceof EditorError)) throw e;
      ctx.error(e.message);
      throw refusal("editing object file failed");
    }
    const to = await this.readBack(file, type, raw);
    if (to === oid) throw refusal(`new object is the same as the old one: '${oid}'`);
    this.put(oid, to);
  }

  /** Make an object of what the user left in the file. */
  private async readBack(file: BStr, type: ObjectType, raw: boolean): Promise<Oid> {
    const { repo } = this;
    let data: Uint8Array;
    try {
      data = repo.ctx.fs.readFile(file);
    } catch (e) {
      throw refusal(`unable to open ${repo.shownGitPath("REPLACE_EDITOBJ")} for reading: ${strerror(e)}`);
    }
    if (raw || type !== "tree") {
      refuseMalformed(repo.ctx, repo.algo, type, data);
      return repo.odb.write(type, data);
    }
    const r = await runGit(repo.ctx, ["mktree"], { stdin: data });
    if (r.status !== 0) throw refusal("mktree reported failure");
    return r.stdout.trim();
  }

  /** False when the commit has these parents already and `lax` is set. */
  graft(args: readonly BStr[], lax = false): void {
    const { repo } = this;
    const [name, ...others] = args as [BStr, ...BStr[]];
    const oid = this.commit(name, "");
    const parents = others.map((n) => this.commit(n, " as a commit"));
    const to = graftCommit(repo, oid, name, parents);
    if (to !== oid) return this.put(oid, to);
    if (!lax) throw refusal(`new commit is the same as the old one: '${oid}'`);
    repo.ctx.warning(`graft for '${oid}' unnecessary`);
  }

  private commit(name: BStr, as: string): Oid {
    const { repo } = this;
    const oid = this.find(name);
    if (oid === null) throw refusal(`not a valid object name: '${name}'`);
    const at = repo.peelTo(oid, "commit");
    if (at !== null) {
      // Reading a commit is what brings up problems in the graft file.
      void repo.grafts;
      return at;
    }
    const last = repo.peelTag(oid) ?? oid;
    const type = repo.odb.typeOf(last);
    if (type !== null) repo.ctx.error(`object ${last} is a ${type}, not a commit`);
    throw refusal(`could not parse ${name}${as}`);
  }

  convertGrafts(): number {
    const { repo } = this;
    const { fs } = repo.ctx;
    const file = repo.graftFile;
    const text = readText(fs, file);
    if (text === null) return 1;
    repo.graftAdvice = false;
    const failed: BStr[] = [];
    for (const line of text.replace(/\n$/, "").split("\n")) {
      if (line === "" || line.startsWith("#")) continue;
      try {
        this.graft(line.split(/[ \t]+/).filter((w) => w !== ""), true);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        repo.ctx.error(e.message);
        failed.push(line);
      }
    }
    if (failed.length) {
      repo.ctx.warning(`could not convert the following graft(s):\n${failed.map((l) => `\n\t${l}`).join("")}`);
      return 1;
    }
    removeFile(fs, file);
    return 0;
  }

  private find(name: BStr): Oid | null {
    return revisions(this.repo).find(name)?.oid ?? null;
  }
  private typeOf(oid: Oid): string {
    return this.repo.odb.typeOf(oid) ?? "(null)";
  }
}

const unresolved = (name: BStr): string => `failed to resolve '${name}' as a valid ref`;
