import { spawnSync } from "node:child_process";

/**
 * A small shell for transcripts. It knows quotes, variables, $(...), pipes, redirections, here-documents and a few
 * programs, and works on any file system, so that the same transcript runs on a disk and in memory.
 */
const text = (b) => Buffer.from(b).toString("latin1");
const bytes = (s) => new Uint8Array(Buffer.from(s, "latin1"));
const utf8 = (s) => Buffer.from(s, "utf8").toString("latin1");
const escapes = (s) => s.replace(/\\(0?[0-7]{1,3}|.)/g, (_, c) => (/^[0-7]/.test(c) ? String.fromCharCode(parseInt(c, 8)) : ({ n: "\n", t: "\t", r: "\r" }[c] ?? c)));

/** The commands of a line, each with whether the line goes on when it fails: "; " and " && " outside of quotes and $(...). */
export function parts(line) {
  const list = [];
  let from = 0;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) quote = c === quote ? "" : quote;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (!depth && (line.startsWith("; ", i) || line.startsWith(" && ", i))) {
      list.push([line.slice(from, i), c === ";"]);
      from = i += c === ";" ? 2 : 4;
      i--;
    }
  }
  return [...list, [line.slice(from), true]];
}

export class Shell {
  vars = {};
  /** `git(args, { cwd, stdin, env })` returns { status, out, err }. */
  constructor(fs, dir, git, env = {}) {
    Object.assign(this, { fs, dir, git, env, home: dir });
  }
  path(p) {
    const parts = [];
    for (const x of (p.startsWith("/") ? p : `${this.dir}/${p}`).split("/")) x === ".." ? parts.pop() : x === "." || x === "" ? 0 : parts.push(x);
    return `/${parts.join("/")}`;
  }

  /** Splits a line into commands and pipes; a word is a function that yields its value. */
  async words(line, heredoc) {
    const list = [[]];
    let i = 0;
    let word = null;
    let quoted = false;
    const add = (s) => (word = (word ?? "") + s);
    const dollar = async () => {
      if (line[i] === "(") {
        let depth = 1;
        const from = ++i;
        for (; depth; i++) depth += line[i] === "(" ? 1 : line[i] === ")" ? -1 : 0;
        return (await this.line(line.slice(from, i - 1))).out.replace(/\n+$/, "");
      }
      const name = /^\w+/.exec(line.slice(i))[0];
      i += name.length;
      return name === "PWD" ? this.dir : this.vars[name] ?? this.env[name] ?? "";
    };
    const done = () => {
      if (word !== null) list.at(-1).push({ word, quoted });
      word = null;
      quoted = false;
    };
    while (i < line.length) {
      const c = line[i++];
      if (c === "'") {
        const end = line.indexOf("'", i);
        add(line.slice(i, end));
        quoted = true;
        i = end + 1;
      } else if (c === '"') {
        add("");
        quoted = true;
        for (; line[i] !== '"'; ) {
          const d = line[i++];
          if (d === "\\" && '"\\$'.includes(line[i])) add(line[i++]);
          else add(d === "$" && /[(\w]/.test(line[i]) ? await dollar() : d);
        }
        i++;
      } else if (c === "\\") add(line[i++]);
      else if (c === "$" && /[(\w]/.test(line[i] ?? "")) {
        const v = (await dollar()).split(/\s+/);
        v.forEach((w, n) => (n && done(), add(w)));
      } else if (c === " ") done();
      else if (c === "|") done(), list.push([]);
      else if (c === ">" || c === "<") {
        if (word === "2" && !quoted) word = null;
        else done(), quoted = false;
        let op = c;
        while (line[i] === c) op += line[i++];
        if (line[i] === "&") op += line.slice(i, (i += 2));
        list.at(-1).push({ op: line[i - op.length - 1] === "2" ? `2${op}` : op, heredoc });
      } else add(c);
    }
    done();
    return list;
  }

  /** Runs one line; `more` holds the lines of a here-document. */
  async line(line, more = []) {
    let last = { status: 0, out: "", err: "" };
    more = [...more];
    const skipped = [];
    let skip = false;
    let out = "";
    let err = "";
    for (const [command, anyway] of parts(line)) {
      if (skip) {
        skipped.push(command);
        skip = !anyway;
        continue;
      }
      let input = "";
      for (const parts of await this.words(command, more)) {
        last = await this.one(parts, input);
        err += last.err;
        input = last.out;
      }
      out += last.out;
      skip = last.status !== 0 && !anyway;
    }
    return { status: last.status, out, err, skipped };
  }

  async one(parts, stdin) {
    const env = {};
    const argv = [];
    let to = null;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.op) {
        const name = p.op === "<<" || p.op.includes("&") ? null : parts[++i].word;
        if (p.op === "<<") stdin = until(p.heredoc, parts[i + 1]?.word === undefined ? null : parts[++i].word);
        else if (p.op === "<") {
          if (name !== "/dev/null" && !this.fs.stat(this.path(name))) return { status: 1, out: "", err: `${name}: no such file\n` };
          stdin = name === "/dev/null" ? "" : text(this.fs.readFile(this.path(name)));
        }
        else to = { op: p.op, name };
      } else if (!argv.length && /^\w+=/.test(p.word)) env[p.word.slice(0, p.word.indexOf("="))] = p.word.slice(p.word.indexOf("=") + 1);
      else if (!p.quoted && p.word.includes("*")) argv.push(...this.glob(p.word));
      else argv.push(p.word);
    }
    if (!argv.length) {
      Object.assign(this.vars, env);
      return { status: 0, out: "", err: "" };
    }
    const r = await this.program(argv, stdin, { ...this.env, ...env });
    if (to) {
      const taken = to.op.startsWith("2") ? "err" : "out";
      if (to.name === "/dev/null") r[taken] = "";
      else if (to.name !== null) this.fs.writeFile(this.path(to.name), bytes(r[taken]), { flag: to.op.endsWith(">>") ? "a" : "w" });
      else r.out += r.err;
      r[to.name === null ? "err" : taken] = "";
    }
    return r;
  }
  glob(p) {
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".";
    const re = new RegExp(`^${p.slice(p.lastIndexOf("/") + 1).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    const found = this.fs.stat(this.path(dir)) ? this.names(dir).filter((n) => re.test(n) && (p.startsWith(".") || !n.startsWith("."))) : [];
    return found.length ? found.map((n) => (dir === "." ? n : `${dir}/${n}`)) : [p];
  }
  names(dir) {
    return this.fs.readdir(this.path(dir)).map((e) => e.name).sort();
  }
  remove(p) {
    const s = this.fs.lstat(p);
    if (!s || (s.mode & 0o170000) !== 0o040000) return s && this.fs.unlink(p);
    for (const e of this.fs.readdir(p)) this.remove(`${p}/${e.name}`);
    this.fs.rmdir(p);
  }

  async program([name, ...a], stdin, env) {
    const { fs } = this;
    const ok = (out = "") => ({ status: 0, out, err: "" });
    const files = a.filter((x) => !x.startsWith("-"));
    const read = () => (files.length ? files.map((f) => text(fs.readFile(this.path(f)))).join("") : stdin);
    const lines = (s) => s.replace(/\n$/, "").split("\n");
    try {
      switch (name) {
        case "git":
          return await this.git(a, { cwd: this.dir, stdin: bytes(stdin), env });
        case "cd":
          this.dir = this.path(a[0] ?? this.home);
          return ok();
        case "echo":
          return ok(`${a.join(" ")}\n`);
        case "printf":
          return ok(escapes(a[0]).replace(/%s/g, () => a[1]));
        case "seq":
          return ok(Array.from({ length: a.at(-1) - (a[1] ? a[0] : 1) + 1 }, (_, i) => `${i + Number(a[1] ? a[0] : 1)}\n`).join(""));
        case "cat":
          return ok(read());
        case "ls":
          return ok(this.names(a[0] ?? ".").map((n) => `${n}\n`).join(""));
        case "sed": {
          // The in-memory shell only needs literal line-prefix substitutions.
          const match = /^s\/\^([^/]*)\/([^/]*)\/$/.exec(a[0]);
          if (!match) throw new Error("Unsupported sed expression: " + a[0]);
          const [, prefix, replacement] = match;
          return ok(stdin.replace(/[^\n]+/g, (line) => line.startsWith(prefix) ? replacement + line.slice(prefix.length) : line));
        }
        case "sort":
          return ok(lines(read()).sort().join("\n") + "\n");
        case "grep":
          return ok(lines(stdin).filter((l) => l.includes(a.at(-1).replace("^", "")) !== (a[0] === "-v")).map((l) => `${l}\n`).join(""));
        case "wc":
          return ok(`${read().split("\n").length - 1}\n`);
        case "head":
          return ok(lines(stdin).slice(0, Number(a[0].slice(1))).join("\n") + "\n");
        case "nul":
          return ok(stdin.replace(/\0/g, "\n"));
        case "mkdir":
          for (const f of files) f.split("/").reduce((at, x) => (fs.stat(this.path(at + x)) || fs.mkdir(this.path(at + x)), `${at}${x}/`), "");
          return ok();
        case "rm":
          for (const f of files) this.remove(this.path(f));
          return ok();
        case "mv":
          fs.rename(this.path(a[0]), this.path(a[1]));
          return ok();
        case "cp":
          fs.writeFile(this.path(a[1]), fs.readFile(this.path(a[0])));
          return ok();
        case "ln":
          fs.symlink(files[0], this.path(files[1]));
          return ok();
        case "chmod":
          for (const f of a.slice(1)) fs.chmod(this.path(f), a[0] === "+x" ? 0o755 : 0o644);
          return ok();
        case "test":
          return { ...ok(), status: fs.stat(this.path(a[1])) ? 0 : 1 };
        default: {
          const r = spawnSync(name, a, { cwd: this.dir, env, input: bytes(stdin) });
          if (r.error) throw r.error;
          return { status: r.status, out: text(r.stdout), err: text(r.stderr) };
        }
      }
    } catch (e) {
      return { status: 1, out: "", err: `${name}: ${e.code ?? e.stack}\n` };
    }
  }
}
/** Takes the lines of a here-document: all of them, or those before the line `end`. */
function until(lines, end) {
  const at = end === null ? lines.length : lines.indexOf(end);
  return lines.splice(0, at + 1).slice(0, at).map((l) => `${l}\n`).join("");
}
export { bytes, text, utf8 };
