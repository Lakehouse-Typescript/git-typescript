import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { diffLines } from "../diff/xdiff.js";
import { bin, splitLines, type BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import { exists, writeText } from "../util/fsutil.js";
import { TempFile } from "../util/tempfile.js";
import { BUILTIN } from "./builtin.js";
import type { BuiltinTool, ToolFiles, ToolMode } from "./tool.js";

/** Programs of the user for merging and comparing: which one to take, and running it. */

const GRAPHICAL = ["opendiff", "kdiff3", "tkdiff", "xxdiff", "meld"];
const MORE_GRAPHICAL = ["gvimdiff", "diffuse", "diffmerge", "ecmerge", "p4merge", "araxis", "bc", "codecompare", "smerge"];

export interface ChosenTool {
  name: BStr;
  /** Nobody asked for this one, so the user has to agree first. */
  guessed: boolean;
}

export class Toolbox {
  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    readonly mode: ToolMode,
    /** The top of the work tree, where tools run. */
    private readonly top: BStr,
  ) {}

  /** A setting of a tool. Those for merging also count when comparing. */
  private setting(tool: BStr, name: string): BStr | null {
    const own = this.mode === "diff" ? this.config.get(`difftool.${tool}.${name}`) : null;
    return own || this.config.get(`mergetool.${tool}.${name}`) || null;
  }
  private builtin(tool: BStr): BuiltinTool | null {
    const t = BUILTIN.get(tool);
    return t?.[this.mode] ? t : null;
  }
  private programs(t: BuiltinTool): readonly BStr[] {
    return (this.mode === "diff" ? t.diffPrograms : undefined) ?? t.programs;
  }
  private installed(t: BuiltinTool): BStr | null {
    return this.programs(t).find((p) => this.ctx.programPath(p) !== null) ?? null;
  }

  /** A message among the output of tools and questions, in the right order. */
  complain(text: BStr): void {
    this.ctx.stdout.flush();
    this.ctx.err(text);
  }
  /** A setting for details: a value that makes no sense is reported and otherwise ignored. */
  flag(key: string): boolean | null {
    try {
      return this.config.bool(key);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      this.complain(`fatal: ${e.message}\n`);
      return null;
    }
  }

  // ---- choosing

  /** The tool to use when none is named on the command line; without a name when none is there. */
  choose(gui: boolean | null = null): ChosenTool {
    const { ctx, mode } = this;
    const wanted = this.configured(gui ?? this.prefersGui());
    if (wanted !== null) {
      if (this.builtin(wanted) || this.setting(wanted, "cmd") !== null) return { name: wanted, guessed: false };
      ctx.err(`git config option ${mode}.tool set to unknown tool: ${wanted}\nResetting to default...\n`);
    }
    return { name: this.guess(), guessed: true };
  }

  private prefersGui(): boolean {
    const key = `${this.mode}tool.guidefault`;
    if (/^auto$/i.test(this.config.entry(key)?.value ?? "")) return !!this.ctx.env["DISPLAY"];
    return this.config.bool(key, false);
  }
  private configured(gui: boolean): BStr | null {
    const sections = this.mode === "diff" ? ["diff", "merge"] : ["merge"];
    const keys = [...(gui ? sections.map((s) => `${s}.guitool`) : []), ...sections.map((s) => `${s}.tool`)];
    for (const k of keys) {
      const v = this.config.get(k);
      if (v) return v;
    }
    return null;
  }

  private guess(): BStr {
    const { ctx, mode } = this;
    const list = this.candidates();
    ctx.err(`
This message is displayed because '${mode}.tool' is not configured.
See 'git ${mode}tool --tool-help' or 'git help config' for more details.
'git ${mode}tool' will now attempt to use one of the following tools:
${list.join(" ")}
`);
    // It is the name of the tool that has to be there, whatever its program is called.
    const found = list.find((t) => ctx.programPath(t) !== null);
    if (found === undefined) ctx.err(`No known ${mode} tool is available.\n`);
    return found ?? "";
  }
  private candidates(): BStr[] {
    const { env } = this.ctx;
    const plain = this.mode === "merge" ? "tortoisemerge" : "kompare";
    let list = [plain];
    if (env["DISPLAY"]) {
      const first = env["GNOME_DESKTOP_SESSION_ID"] ? ["meld", ...GRAPHICAL.slice(0, -1)] : GRAPHICAL;
      list = [...first, plain, ...MORE_GRAPHICAL];
    }
    const editor = env["VISUAL"] || env["EDITOR"] || "";
    if (editor.includes("nvim")) return [...list, "nvimdiff", "vimdiff", "emerge"];
    return editor.includes("vim") ? [...list, "vimdiff", "nvimdiff", "emerge"] : [...list, "emerge", "vimdiff", "nvimdiff"];
  }

  // ---- running

  /** Whether there is a tool of this name; complains otherwise. */
  check(tool: BStr): boolean {
    const known = BUILTIN.has(tool);
    if (known ? this.builtin(tool) !== null : this.setting(tool, "cmd") !== null) return true;
    let problem = `${this.mode}tool.${tool}.cmd not set for tool '${tool}'`;
    if (/^[gn]?vimdiff[1-9]$/.test(tool)) problem = `unknown tool variant '${tool}'`;
    else if (known) problem = this.mode === "merge" ? `'${tool}' can not be used to resolve merges` : `'${tool}' can only be used to resolve merges`;
    this.complain(`error: ${problem}\n`);
    return false;
  }

  /** Whether the exit status of the tool tells if the merge is done. */
  trusted(tool: BStr): boolean {
    return this.flag(`mergetool.${tool}.trustexitcode`) ?? !!BUILTIN.get(tool)?.trusted;
  }

  /** The command the user has set for a tool. */
  command(tool: BStr): BStr | null {
    return this.setting(tool, "cmd");
  }
  /** The program of a tool. Ends the command when it is missing. */
  program(tool: BStr): BStr {
    const t = this.builtin(tool);
    const path = this.setting(tool, "path") ?? (t && (this.installed(t) ?? this.programs(t).at(-1))) ?? tool;
    if (this.command(tool) !== null || (t && this.runs(path))) return path;
    this.complain(t ? `The ${this.mode} tool ${tool} is not available as '${path}'\n` : `Unknown ${this.mode} tool ${tool}\n`);
    throw new ExitError(1);
  }

  /** Run the tool and give its exit status. */
  async run(tool: BStr, files: ToolFiles): Promise<number> {
    const { ctx, config, top } = this;
    const cmd = this.command(tool);
    // An editor can go where the user is with "cd $GIT_PREFIX".
    const env = { ...ctx.env, GIT_PREFIX: ctx.env["GIT_PREFIX"] || "." };
    if (cmd !== null) {
      const { base, local, remote, merged, backup = "" } = files;
      return (await ctx.runForUser(["/bin/sh", "-c", cmd, `git-${this.mode}tool`, tool], { cwd: top, env: { ...env, BASE: base, LOCAL: local, REMOTE: remote, MERGED: merged, BACKUP: backup } })).status;
    }
    const program = this.program(tool);
    const t = this.builtin(tool)!;
    const quiet = t.silent === true || t.silent === this.mode ? { stdout: "ignore", stderr: "ignore" } as const : {};
    const exec = async (args: readonly BStr[]): Promise<number> => (await ctx.runForUser([program, ...args], { cwd: top, env, ...quiet })).status;
    if (this.mode === "diff") {
      if (!t.needsFiles) return exec(t.diff!(files));
      using empty = TempFile.create(ctx, "git-difftool-empty-", "");
      const real = (f: BStr): BStr => (f === "/dev/null" ? empty.path : f);
      return await exec(t.diff!({ ...files, local: real(files.local), remote: real(files.remote) }));
    }
    const how = t.merge!(files, {
      program, exec, top,
      output: (args) => bin(ctx.run([program, ...args], { cwd: top, stdout: "pipe", stderr: "ignore" }).stdout),
      setting: (key) => config.get(key),
      flag: (key) => this.flag(key),
      complain: (message) => this.complain(`${message}\n`),
      copy: (from, to) => ctx.fs.writeFile(this.abs(to), ctx.fs.readFile(this.abs(from))),
      shareBase: () => {
        const [a, b] = [files.local, files.remote].map((f) => splitLines(bin(ctx.fs.readFile(this.abs(f))))) as [BStr[], BStr[]];
        const own = new Set(diffLines(a, b).flatMap((c) => Array.from({ length: c.aLen }, (_, i) => c.a + i)));
        writeText(ctx.fs, this.abs(files.base), a.filter((_, i) => !own.has(i)).join(""));
      },
    });
    return typeof how === "number" || how instanceof Promise ? how : exec(how);
  }
  private abs(path: BStr): BStr {
    return path.startsWith("/") ? path : `${this.top}/${path}`;
  }
  private runs(program: BStr): boolean {
    return program.includes("/") ? exists(this.ctx.fs, this.abs(program)) : this.ctx.programPath(program) !== null;
  }

  // ---- telling

  help(): BStr {
    const { mode } = this;
    const lists: { here: string[]; missing: string[] } = { here: [], missing: [] };
    let graphical = false;
    for (const [name, t] of BUILTIN) {
      if (!t[mode]) continue;
      const about = [`Use ${t.about}`, ...(t.terminal ? [] : ["(requires a graphical session)"]), ...(mode === "merge" && t.aboutMerge ? [t.aboutMerge] : [])].join(" ");
      if (!t.terminal) graphical = true;
      lists[this.installed(t) === null ? "missing" : "here"].push(`\t\t${name.padEnd(15)}  ${about}\n`);
    }
    const own = this.ownCommands();
    const choices = `'git ${mode}tool --tool=<tool>'`;
    let out = lists.here.length || own.length ? `${choices} may be set to one of the following:\n${lists.here.join("")}` : `No suitable tool for ${choices} found.\n`;
    if (own.length) out += `${lists.here.length ? "\n" : ""}\tuser-defined:\n${own.map((l) => `\t\t${l}\n`).join("")}`;
    if (lists.missing.length) out += `\nThe following tools are valid, but not currently available:\n${lists.missing.join("")}`;
    if (graphical) out += "\nSome of the tools listed above only work in a windowed\nenvironment. If run in a terminal-only session, they will fail.\n";
    return out;
  }
  private ownCommands(): BStr[] {
    const from = this.mode === "diff" ? /^(?:diff|merge)tool\.(.*\.cmd)$/s : /^mergetool\.(.*\.cmd)$/s;
    return this.config.entries.flatMap((e) => {
      const m = from.exec(e.key);
      return m ? `${m[1]!} ${e.value ?? ""}`.split("\n") : [];
    }).sort();
  }
}
