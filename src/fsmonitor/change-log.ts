import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";

/** With more changes than this, looking at everything is as good as being told. */
const MOST = 100_000;

/**
 * The paths that changed, and when. A token names the log and a moment in it:
 * `builtin:<log>:<number>`.
 */
export class ChangeLog {
  private name = "";
  private now = 0;
  /** Something was noted since the last answer. */
  private news = false;
  private readonly when = new Map<BStr, number>();
  private started = 0;

  constructor(private readonly ctx: Context) {
    this.restart();
  }

  /** Forget everything; older tokens become useless. */
  restart(): void {
    const { ctx } = this;
    const n = this.started++;
    if (ctx.envBool("GIT_TEST_FSMONITOR_TOKEN", false)) this.name = `test_${String(n + 1).padStart(8, "0")}`;
    else {
      const [day, time] = new Date(ctx.platform.now()).toISOString().replace(/[-:]/g, "").split("T") as [string, string];
      this.name = `${n}.${ctx.platform.pid()}.${day}T${time.slice(0, -1)}000Z`;
    }
    this.when.clear();
    this.now = 0;
    this.news = false;
  }

  note(path: BStr): void {
    this.ctx.trace.log("FSMONITOR", `event: ${path}`);
    // Set anew, so that the latest are last.
    this.when.delete(path);
    this.when.set(path, this.now);
    this.news = true;
    if (this.when.size > MOST) this.restart();
  }

  /** The token of this moment and the changes since another one, or "/" when they are not known. */
  since(token: BStr): BStr {
    if (this.news) this.now++;
    this.news = false;
    const lead = `builtin:${this.name}:`;
    const from = token.startsWith(lead) ? /^\d+$/.exec(token.slice(lead.length)) : null;
    let answer = `${lead}${this.now}\0`;
    if (!from) return `${answer}/\0`;
    const first = Number(from[0]);
    if (first < this.now) for (const [path, at] of this.when) if (at >= first) answer += path + "\0";
    return answer;
  }
}
