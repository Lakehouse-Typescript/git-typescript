import type { Context } from "../context.js";
import { unbin, type BStr } from "./bytes.js";
import { shQuotePretty } from "./quote.js";
import { wildmatch } from "./wildmatch.js";

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
type Sink = (line: BStr) => void;

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

interface Setting {
  key: BStr;
  value: BStr | null;
  scope: string;
}

export interface ChildTrace {
  /** Report the end of the child. */
  exit(pid: number, code: number): void;
}

const NO_CHILD: ChildTrace = { exit() {} };

/**
 * Diagnostics switched on by GIT_TRACE and GIT_TRACE2 variables. Costs one
 * property read when they are off.
 */
export class Trace {
  private readonly keys = new Map<string, Sink | null>();
  private event: Sink | null = null;
  private perf: Sink | null = null;
  private normal: Sink | null = null;
  /** Some GIT_TRACE2 target is active. */
  on = false;
  private readonly start: number;
  private sid = "";
  private names: string[] = [];
  private children = 0;
  private nesting = 0;
  private readonly stack: number[] = [];
  private maxNesting = 2;
  private brief = { event: false, perf: false, normal: false };
  private depth = 0;

  constructor(private readonly ctx: Context) {
    this.start = ctx.platform.now() / 1000;
  }

  private sink(v: BStr | undefined, name: string, sidFile = false): Sink | null {
    if (v === undefined) return null;
    const l = v.toLowerCase();
    if (v === "" || v === "0" || l === "false") return null;
    const { fs } = this.ctx;
    const toFd = (fd: number): Sink => (line) => {
      try {
        if (fd === 2) this.ctx.stderr.flush();
        if (fd === this.ctx.stderr.fd || (fd === 2 && this.ctx.stderr.fd === null)) this.ctx.stderr.write(line);
        else if (fd === 1) this.ctx.stdout.write(line);
        else fs.write(fd, unbin(line));
      } catch {
        // tracing never breaks the command
      }
    };
    if (v === "1" || l === "true") return toFd(2);
    if (/^[2-9]$/.test(v)) return toFd(Number(v));
    if (v[0] === "/") {
      let path = v;
      if (sidFile && fs.stat(v)) {
        if ((fs.stat(v)!.mode & 0o170000) === 0o040000) path = `${v}/${this.sid.split("/").pop()}`;
      }
      return (line) => {
        try {
          fs.writeFile(path, unbin(line), { flag: "a" });
        } catch {
          // same here
        }
      };
    }
    if (l.startsWith("af_unix:")) return null;
    this.ctx.warning(`unknown trace value for '${name}': ${v}\n         If you want to trace into a file, then please set ${name}\n         to an absolute pathname (starting with /)`);
    return null;
  }

  // ---- GIT_TRACE and friends

  /** Whether GIT_TRACE_<key> is on; "" is GIT_TRACE itself. */
  enabled(key: string): boolean {
    return this.keyed(key) !== null;
  }
  private keyed(key: string): Sink | null {
    let s = this.keys.get(key);
    if (s === undefined) {
      const name = key === "" ? "GIT_TRACE" : `GIT_TRACE_${key}`;
      // The older variable of this name always writes to standard error.
      s = this.sink(key === "CURL" && this.ctx.env["GIT_CURL_VERBOSE"] !== undefined ? "1" : this.ctx.env[name], name);
      this.keys.set(key, s);
    }
    return s;
  }
  /** One line in the classic format. */
  log(key: string, msg: BStr, where = "git.ts:1"): void {
    const s = this.keyed(key);
    if (!s) return;
    const bare = /^(1|true|yes|on)$/i.test(this.ctx.env["GIT_TRACE_BARE"] ?? "");
    s((bare ? "" : `${this.clock()} ${where.padEnd(23)} `) + msg + (msg.endsWith("\n") ? "" : "\n"));
  }
  /** Bytes as they are, for traces that copy data. */
  raw(key: string, data: BStr): void {
    this.keyed(key)?.(data);
  }
  argv(key: string, lead: BStr, argv: readonly BStr[], change: BStr = ""): void {
    if (this.enabled(key)) this.log(key, `trace: ${lead}:${change} ${argv.map(shQuotePretty).join(" ")}`);
  }

  private clock(): string {
    const ms = this.ctx.platform.now();
    const d = new Date(ms + this.ctx.clock.offset(Math.floor(ms / 1000)) * 60000);
    return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}000`;
  }

  // ---- GIT_TRACE2

  /** Name of this run in traces and, when configured, on the wire. */
  sessionId(): string {
    if (this.sid === "") this.nameSession();
    return this.sid;
  }
  private nameSession(): void {
    const now = new Date(this.ctx.platform.now());
    const own = `${now.toISOString().replace(/[-:]/g, "").replace(/\.(\d+)Z$/, ".$1000Z")}-${this.hostTag()}-P${pad(this.ctx.platform.pid(), 1).padStart(0)}${Number(this.ctx.platform.pid()).toString(16).padStart(8, "0")}`.replace(/-P\d+([0-9a-f]{8})$/, "-P$1");
    const parent = this.ctx.env["GIT_TRACE2_PARENT_SID"];
    this.sid = parent ? `${parent}/${own}` : own;
    this.depth = parent ? parent.split("/").length : 0;
  }

  /** Begin tracing a command. `config` supplies trace2.* settings from the system and global files. */
  begin(argv: readonly BStr[], version: string, config: (key: string) => BStr | null): void {
    const { env } = this.ctx;
    if (!("GIT_TRACE2" in env || "GIT_TRACE2_EVENT" in env || "GIT_TRACE2_PERF" in env) && env["GIT_TRACE2_PARENT_SID"] === undefined && !this.configured(config)) return;
    this.nameSession();
    const pick = (name: string, key: string): BStr | undefined => env[name] ?? config(key) ?? undefined;
    this.event = this.sink(pick("GIT_TRACE2_EVENT", "trace2.eventtarget"), "GIT_TRACE2_EVENT", true);
    this.perf = this.sink(pick("GIT_TRACE2_PERF", "trace2.perftarget"), "GIT_TRACE2_PERF", true);
    this.normal = this.sink(pick("GIT_TRACE2", "trace2.normaltarget"), "GIT_TRACE2", true);
    const yes = (v: BStr | undefined): boolean => v !== undefined && /^(true|yes|on|[1-9]\d*)$/i.test(v);
    this.brief = {
      event: yes(pick("GIT_TRACE2_EVENT_BRIEF", "trace2.eventbrief")),
      perf: yes(pick("GIT_TRACE2_PERF_BRIEF", "trace2.perfbrief")),
      normal: yes(pick("GIT_TRACE2_BRIEF", "trace2.normalbrief")),
    };
    const n = Number(pick("GIT_TRACE2_EVENT_NESTING", "trace2.eventnesting") ?? NaN);
    if (n > 0) this.maxNesting = n;
    this.on = this.event !== null || this.perf !== null || this.normal !== null;
    env["GIT_TRACE2_PARENT_SID"] = this.sid;
    if (!this.on) return;
    this.emit("version", { evt: "4", exe: version }, version, `version ${version}`);
    this.keepPasswords = env["GIT_TRACE2_REDACT"] !== undefined && !yes(env["GIT_TRACE2_REDACT"]);
    argv = this.redacted(argv);
    this.emit("start", { t_abs: this.elapsed(), argv: [...argv] }, this.quote(argv), `start ${this.quote(argv)}`, { abs: true });
    const above = this.ancestry();
    if (above.length) this.emit("cmd_ancestry", { ancestry: above }, `ancestry:[${above.join(" ")}]`, `cmd_ancestry ${above.join(" <- ")}`);
    const parentName = env["GIT_TRACE2_PARENT_NAME"];
    if (parentName) this.names = [parentName];
    const words = (list: BStr | undefined): BStr[] => (list ?? "").split(/[ ,]+/).filter((w) => w !== "");
    this.variables = words(pick("GIT_TRACE2_ENV_VARS", "trace2.envvars"));
    this.patterns = words(pick("GIT_TRACE2_CONFIG_PARAMS", "trace2.configparams"));
  }
  /** Names of the programs that led to this one, the nearest first. */
  ancestry: () => BStr[] = () => this.ctx.platform.ancestry?.() ?? [];
  /** All settings, for the ones that trace2.configParams names. */
  settings: () => readonly Setting[] = () => [];
  private patterns: BStr[] = [];
  private variables: BStr[] = [];
  private told = false;

  /** Leave passwords in URLs out of the traces. */
  private redacted(argv: readonly BStr[]): BStr[] {
    return argv.map((a) => (this.keepPasswords ? a : a.replace(/((?:^|=)[a-z][a-z0-9+.-]*:\/\/[^/@:]*:)[^@/]+(?=@)/gi, "$1<REDACTED>")));
  }
  private keepPasswords = false;

  private configured(config: (key: string) => BStr | null): boolean {
    return config("trace2.eventtarget") !== null || config("trace2.perftarget") !== null || config("trace2.normaltarget") !== null;
  }
  private hostTag(): string {
    return "H" + this.ctx.platform.hash("sha1", unbin(this.ctx.platform.hostname())).slice(0, 8);
  }
  private quote(argv: readonly BStr[]): BStr {
    return argv.map(shQuotePretty).join(" ");
  }
  private elapsed(): number {
    return Number((this.ctx.platform.now() / 1000 - this.start).toFixed(6));
  }

  private emit(event: string, fields: { [k: string]: Json }, perf: BStr | null, normal: BStr | null, o: { abs?: boolean; rel?: number; cat?: string; repo?: boolean; indent?: number } = {}): void {
    if (this.event) {
      const head: { [k: string]: Json } = { event, sid: this.sid, thread: "main" };
      if (!this.brief.event || event === "version" || event === "atexit") head["time"] = new Date(this.ctx.platform.now()).toISOString().replace(/Z$/, "000Z");
      if (!this.brief.event) Object.assign(head, { file: "git.ts", line: 1 });
      this.event(jsonBytes({ ...head, ...fields }) + "\n");
    }
    if (this.perf && perf !== null) {
      const lead = this.brief.perf ? "" : `${this.clock()} ${"git.ts:1".padEnd(28)} | `;
      const num = (v: number | undefined): string => (v === undefined ? "         " : v.toFixed(6).padStart(9));
      const dots = "..".repeat(o.indent ?? this.stack.length);
      this.perf(`${lead}d${this.depth} | ${"main".padEnd(24)} | ${event.padEnd(12)} | ${(o.repo ? "r1" : "").padEnd(3)} | ${num(o.abs ? this.elapsed() : undefined)} | ${num(o.rel)} | ${(o.cat ?? "").slice(0, 12).padEnd(12)} | ${dots}${perf}\n`);
    }
    if (this.normal && normal !== null) this.normal((this.brief.normal ? "" : `${this.clock()} ${"git.ts:1".padEnd(32)} `) + normal + "\n");
  }

  private param(name: string, value: BStr, scope: string): void {
    [value] = this.redacted([value]) as [BStr];
    this.emit("def_param", { scope, param: name, value }, `${name}:${value}`, `def_param scope:${scope} ${name}=${value}`, { cat: `scope:${scope}` });
  }
  /** A setting that is known or was written now, when the user wants to see it. */
  setting(key: string, value: BStr, scope = "unknown"): void {
    if (this.patterns.some((p) => wildmatch(p, key, { ignoreCase: true }))) this.param(key, value, scope);
  }
  /** The settings and variables the user wants to see. */
  private params(): void {
    if (this.told) return;
    this.told = true;
    if (this.patterns.length) for (const e of this.settings()) this.setting(e.key, e.value ?? "", e.scope);
    for (const v of this.variables) if (this.ctx.env[v] !== undefined) this.param(v, this.ctx.env[v]!, "command");
  }
  command(name: string): void {
    if (!this.on) return;
    const h = [...this.names, name].join("/");
    this.names = [h];
    this.ctx.env["GIT_TRACE2_PARENT_NAME"] = h;
    this.emit("cmd_name", { name, hierarchy: h }, `${name} (${h})`, `cmd_name ${name} (${h})`);
    this.params();
  }
  mode(name: string): void {
    if (this.on) this.emit("cmd_mode", { name }, name, `cmd_mode ${name}`);
  }
  alias(name: BStr, argv: readonly BStr[]): void {
    if (this.on) this.emit("alias", { alias: name, argv: [...argv] }, `alias:${name} argv:[${this.quote(argv)}]`, `alias ${name} -> ${this.quote(argv)}`);
  }
  repo(worktree: BStr): void {
    if (this.on) this.emit("def_repo", { repo: 1, worktree }, `worktree:${worktree}`, `worktree ${worktree}`, { repo: true });
  }
  error(msg: BStr): void {
    if (this.on) this.emit("error", { msg, fmt: msg }, msg, `error ${msg}`);
  }

  child(argv: readonly BStr[], o: { cls?: string; shell?: boolean; hook?: string; git?: boolean; cd?: BStr } = {}): ChildTrace {
    if (!this.on) return NO_CHILD;
    const id = this.children++;
    const t0 = this.elapsed();
    const cls = o.hook ? "hook" : (o.cls ?? "?");
    const f: { [k: string]: Json } = { child_id: id, child_class: cls };
    if (o.hook) f["hook_name"] = o.hook;
    if (o.cd !== undefined) f["cd"] = o.cd;
    f["use_shell"] = o.shell ?? false;
    const shown = this.redacted(o.git ? ["git", ...argv] : argv);
    f["argv"] = shown;
    this.emit("child_start", f, `[ch${id}] class:${o.hook ? `hook hook:${o.hook}` : cls}${o.cd !== undefined ? ` cd:${o.cd}` : ""} argv:[${this.quote(shown)}]`, `child_start[${id}] ${this.quote(shown)}`, { abs: true });
    return {
      exit: (pid, code) => {
        const rel = Number((this.elapsed() - t0).toFixed(6));
        this.emit("child_exit", { child_id: id, pid, code, t_rel: rel }, `[ch${id}] pid:${pid} code:${code}`, `child_exit[${id}] pid:${pid} code:${code} elapsed:${rel.toFixed(6)}`, { abs: true, rel });
      },
    };
  }

  enter(cat: string, label: string, msg?: string): void {
    if (!this.on) return;
    const text = msg ? ` ${msg}` : "";
    if (this.nesting < this.maxNesting || !this.event) {
      this.emit("region_enter", { repo: 1, nesting: this.nesting + 1, category: cat, label, ...(msg ? { msg } : {}) }, `label:${label}${text}`, null, { abs: true, cat, repo: true });
    } else this.skipEvent("region_enter", `label:${label}${text}`, { abs: true, cat, repo: true });
    this.nesting++;
    this.stack.push(this.elapsed());
  }
  leave(cat: string, label: string, msg?: string): void {
    if (!this.on) return;
    const t = this.stack.pop() ?? this.elapsed();
    this.nesting = Math.max(0, this.nesting - 1);
    const rel = Number((this.elapsed() - t).toFixed(6));
    const text = msg ? ` ${msg}` : "";
    if (this.nesting < this.maxNesting || !this.event) {
      this.emit("region_leave", { repo: 1, t_rel: rel, nesting: this.nesting + 1, category: cat, label, ...(msg ? { msg } : {}) }, `label:${label}${text}`, null, { abs: true, rel, cat, repo: true });
    } else this.skipEvent("region_leave", `label:${label}${text}`, { abs: true, rel, cat, repo: true });
  }
  region<T>(cat: string, label: string, f: () => T): T {
    if (!this.on) return f();
    this.enter(cat, label);
    try {
      return f();
    } finally {
      this.leave(cat, label);
    }
  }
  async regionAsync<T>(cat: string, label: string, f: () => Promise<T>): Promise<T> {
    if (!this.on) return f();
    this.enter(cat, label);
    try {
      return await f();
    } finally {
      this.leave(cat, label);
    }
  }
  /** One fact; `repo` is false for those found before there is a repository. */
  data(cat: string, key: string, value: string | number, repo = true): void {
    if (!this.on) return;
    const o = { abs: true, rel: Number((this.elapsed() - (this.stack[this.stack.length - 1] ?? 0)).toFixed(6)), cat, repo };
    if (this.nesting <= this.maxNesting || !this.event) {
      this.emit("data", { ...(repo ? { repo: 1 } : {}), t_abs: this.elapsed(), t_rel: o.rel, nesting: this.nesting + 1, category: cat, key, value: String(value) }, `${key}:${value}`, null, o);
    } else this.skipEvent("data", `${key}:${value}`, o);
  }
  dataJson(cat: string, key: string, value: Json): void {
    if (this.on) this.emit("data_json", { repo: 1, t_abs: this.elapsed(), t_rel: 0, nesting: this.nesting + 1, category: cat, key, value }, `${key}:${JSON.stringify(value)}`, null, { abs: true, cat, repo: true });
  }
  /** Too deep for the event stream, still shown in the perf one. */
  private skipEvent(event: string, perf: string, o: Parameters<Trace["emit"]>[4]): void {
    const e = this.event;
    this.event = null;
    this.emit(event, {}, perf, null, o);
    this.event = e;
  }

  private readonly counters = new Map<string, number>();
  /** Counters are reported at the end. */
  count(cat: string, name: string): void {
    if (!this.on) return;
    const key = `${cat}/${name}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
  }

  private ended = false;
  end(code: number): void {
    if (!this.on || this.ended) return;
    this.ended = true;
    this.stack.length = 0;
    this.nesting = 0;
    const t = this.elapsed();
    this.emit("exit", { t_abs: t, code }, `code:${code}`, `exit elapsed:${t.toFixed(6)} code:${code}`, { abs: true });
    for (const [key, count] of this.counters) {
      const [category, name] = key.split("/") as [string, string];
      this.emit("counter", { category, name, count }, `name:${name} value:${count}`, `counter ${key} value:${count}`, { cat: category });
    }
    this.emit("atexit", { t_abs: t, code }, `code:${code}`, `atexit elapsed:${t.toFixed(6)} code:${code}`, { abs: true });
  }
}

/** JSON whose strings are byte strings holding UTF-8, written out as those bytes. */
function jsonBytes(v: Json): BStr {
  // JSON.stringify leaves chars above 0x7f alone, which is exactly what is wanted here.
  return JSON.stringify(v);
}
