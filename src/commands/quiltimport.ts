import type { Invocation } from "../cli/command.js";
import { runGit } from "../cli/nested.js";
import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import { isReg } from "../platform/types.js";
import { mailInfoText, readMail } from "../mail/mailinfo.js";
import { mailSettings } from "../mail/settings.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import { exists, isDirectory, mkdirs, readText, removeTree, writeText } from "../util/fsutil.js";

interface Author {
  name: BStr;
  email: BStr;
}

/** Exit status when a patch does not fit or cannot be committed. */
const STOPPED = 4;

const parseAuthor = (text: BStr): Author | null => {
  const [, name = "", email = ""] = /^([^<]*)<([^>]*)>/.exec(text) ?? [];
  return name && email ? { name, email } : null;
};

/** The first two words and the rest of each complete line, read like a shell does: a backslash keeps the next character. */
function* seriesLines(text: BStr): Generator<[name: BStr, level: BStr, rest: BStr]> {
  const words: BStr[] = [""];
  const next = (): void => {
    if (words.length < 3 && words.at(-1) !== "") words.push("");
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (text[++i] !== "\n") words[words.length - 1] += text[i] ?? "";
    } else if (ch === "\n") {
      yield [words[0]!, words[1] ?? "", (words[2] ?? "").replace(/[ \t]+$/, "")];
      words.splice(0, words.length, "");
    } else if (ch !== " " && ch !== "\t") words[words.length - 1] += ch;
    else if (words.length === 3 && words[2] !== "") words[2] += ch;
    else next();
  }
}

async function applyAndCommit(ctx: Context, patch: readonly BStr[], message: BStr, author: Author & { date: BStr }, name: BStr): Promise<boolean> {
  const git = async (args: readonly BStr[], stdin: BStr = "", env = {}): Promise<BStr | null> => {
    const { status, stdout } = await runGit(ctx, args, { stdin, env });
    return status === 0 ? stdout.trimEnd() : null;
  };
  if ((await git(["apply", "--index", "-C1", ...patch])) === null) return false;
  const tree = await git(["write-tree"]);
  if (tree === null) return false;
  const who = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: author.date };
  const commit = await git(["commit-tree", tree, "-p", "HEAD"], message, who);
  return commit !== null && (await git(["update-ref", "-m", `quiltimport: ${name}`, "HEAD", commit])) !== null;
}

export async function quiltimport(c: Invocation): Promise<number> {
  const { ctx } = c;
  const o = { dry: false, keep: false, author: "", patches: "", series: "" };
  const p = new Options(ctx, ["git quiltimport [options]"]);
  // The negative forms are listed, but not offered.
  const on = <T extends BStr | boolean>(set: (v: T) => void) => (v: T | null): void => {
    if (v === null || v === false) {
      ctx.out(p.usage());
      throw new ExitError(1);
    }
    set(v);
  };
  p.bool("n,dry-run", "dry run", on((v: boolean) => (o.dry = v)));
  p.str("author", "...", "author name and email address for patches without any", on((v: BStr) => (o.author = v)));
  p.str("patches", "...", "path to the quilt patches", on((v: BStr) => (o.patches = v)));
  p.str("series", "...", "path to the quilt series file", on((v: BStr) => (o.series = v)));
  p.bool("keep-non-patch", "Pass -b to git mailinfo", on((v: boolean) => (o.keep = v)));
  p.parse(c.args);

  const { repo } = c;
  const refuse = (why: BStr): number => {
    ctx.err(`${why}\n`);
    return 1;
  };
  if (repo.prefix !== "") return refuse("You need to run this command from the toplevel of the working tree.");
  const fallback = o.author === "" ? null : parseAuthor(o.author);
  if (o.author !== "" && !fallback) return refuse("malformed --author parameter");
  const patches = o.patches || ctx.env["QUILT_PATCHES"] || "patches";
  if (!isDirectory(ctx.fs, ctx.abs(patches))) return refuse(`The "${patches}" directory does not exist.`);
  const series = o.series || ctx.env["QUILT_SERIES"] || `${patches}/series`;
  if (!exists(ctx.fs, ctx.abs(series))) return refuse(`The "${series}" file does not exist.`);

  const dir = repo.gitPath("rebase-apply");
  if (ctx.fs.lstat(dir)) {
    ctx.err(`mkdir: cannot create directory '${dir}': File exists\n`);
    return 2;
  }
  mkdirs(ctx.fs, dir);
  const rules = { ...mailSettings(ctx, repo.config), keepBrackets: o.keep };

  for (const [name, level, rest] of seriesLines(readText(ctx.fs, ctx.abs(series)) ?? "")) {
    if (name.startsWith("#") || name === "") continue;
    let strip = "";
    if (level.startsWith("-p")) strip = level;
    else if (level !== "" && !level.startsWith("#")) ctx.out("unable to parse patch level, ignoring it.\n");
    if (rest !== "" && !rest.startsWith("#") && !level.startsWith("#")) {
      ctx.out(`trailing garbage found in series file: ${rest}\n`);
      return 1;
    }
    const file = ctx.abs(`${patches}/${name}`);
    const text = isReg(ctx.fs.stat(file)?.mode ?? 0) ? readText(ctx.fs, file) : null;
    if (text === null) {
      ctx.out(`${name} doesn't exist. Skipping.\n`);
      continue;
    }
    ctx.out(`${name}\n`);
    const mail = readMail(ctx, text, rules, `${dir}/patch`);
    writeText(ctx.fs, `${dir}/msg`, mail.message);
    writeText(ctx.fs, `${dir}/patch`, mail.patch);
    writeText(ctx.fs, `${dir}/info`, mail.empty ? "" : mailInfoText(mail));
    if (mail.failed) return 3;
    if (mail.patch === "") {
      ctx.out("Patch is empty.  Was it split wrong?\n");
      return 1;
    }

    let author: Author | null = mail.author?.name && mail.author.email ? mail.author : fallback;
    while (!author) {
      ctx.err(`No author found in ${name}\n`);
      if (o.dry) break;
      ctx.out(`---\n${mail.message}Author: `);
      ctx.stdout.flush();
      const line = ctx.stdin.readLine();
      if (line === null) {
        ctx.err("\n");
        return 1;
      }
      ctx.out(`${line}\n`);
      author = parseAuthor(line);
    }
    if (o.dry) continue;
    const message = `${mail.subject || name.replace(/\.patch$/, "")}\n\n${mail.message}`;
    if (!(await applyAndCommit(ctx, [...(strip ? [strip] : []), `${dir}/patch`], message, { ...author!, date: mail.date ?? "" }, name))) return STOPPED;
  }
  removeTree(ctx.fs, dir);
  return 0;
}
