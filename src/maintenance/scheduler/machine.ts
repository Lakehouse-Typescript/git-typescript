import { execPath } from "../../cli/install.js";
import type { Context } from "../../context.js";
import { bin, type BStr } from "../../util/bytes.js";
import type { Frequency } from "../strategy.js";

/** Something on this machine that starts programs at given times. */
export interface Scheduler {
  /** The program that controls it. */
  readonly program: string;
  available(): boolean;
  /** False when that failed, after saying why. */
  enable(): boolean;
  disable(): boolean;
}

export const SCHEDULES: readonly Frequency[] = ["hourly", "daily", "weekly"];

/** What schedulers need to know about their surroundings. */
export class Machine {
  /** Tests name programs that stand in for the real ones, as in "crontab:./fake,systemctl:./other". */
  private readonly standIns: Map<string, BStr[]> | null;
  /** When in the hour to start: not the same for everyone, for the sake of the servers. */
  readonly minute: number;
  readonly execPath: BStr;
  readonly git: BStr;

  constructor(
    readonly ctx: Context,
    readonly gitDir: BStr,
  ) {
    const given = ctx.env["GIT_TEST_MAINT_SCHEDULER"];
    this.standIns = given === undefined ? null : new Map(given.split(",").map((s) => {
      const at = s.indexOf(":");
      return [s.slice(0, at), s.slice(at + 1).split(" ").filter((w) => w !== "")];
    }));
    this.minute = this.standIns ? 13 : ctx.platform.randomBytes(1)[0]! % 60;
    this.execPath = execPath(ctx);
    this.git = `${this.execPath}/git`;
  }

  /** Whether a program may be used; `otherwise` finds out when nothing is standing in. */
  has(program: string, otherwise: () => boolean): boolean {
    return this.standIns ? this.standIns.has(program) : otherwise();
  }
  isSystem(name: string): boolean {
    return this.ctx.platform.facts().system === name;
  }

  /** Runs one of the programs. Null when it could not be started. */
  run(program: string, args: readonly BStr[], silent = false): { status: number; stdout: BStr } | null {
    const { ctx } = this;
    if (!ctx.canSpawn) return null;
    const argv = [...(this.standIns?.get(program) ?? [program]), ...args];
    const r = ctx.run(argv, { stdout: "pipe", stderr: silent ? "ignore" : "inherit" });
    if (r.error) {
      if (!silent) ctx.cannotRun(argv[0]!, r.error);
      return null;
    }
    return { status: r.status, stdout: bin(r.stdout) };
  }
  succeeds(program: string, args: readonly BStr[], silent = false): boolean {
    return this.run(program, args, silent)?.status === 0;
  }

  /** What to start, as a list for programs that take one. */
  arguments(schedule: BStr): BStr[] {
    return [`--exec-path=${this.execPath}`, "-c", "credential.interactive=false", "-c", "core.askPass=true", ...WORK, `--schedule=${schedule}`];
  }
  /** The same as text, quoted where it can hold spaces. */
  argumentText(schedule: BStr): BStr {
    return `--exec-path="${this.execPath}" -c credential.interactive=false -c core.askPass=true  ${WORK.join(" ")} --schedule=${schedule}`;
  }
}
const WORK = ["for-each-repo", "--keep-going", "--config=maintenance.repo", "maintenance", "run"];

export const xmlText = (s: BStr): BStr => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
