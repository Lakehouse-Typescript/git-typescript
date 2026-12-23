import type { BStr } from "../../util/bytes.js";
import { TempFile } from "../../util/tempfile.js";
import type { Machine, Scheduler } from "./machine.js";

const BEGIN = "# BEGIN GIT MAINTENANCE SCHEDULE";
const END = "# END GIT MAINTENANCE SCHEDULE";

/** Lines in the table that cron keeps for the user. */
export class Crontab implements Scheduler {
  readonly program = "crontab";
  constructor(private readonly m: Machine) {}

  available(): boolean {
    return this.m.has("crontab", () => this.m.run("crontab", ["-l"], true) !== null);
  }
  enable(): boolean {
    const { m } = this;
    const line = (when: BStr, schedule: BStr): BStr => `${m.minute} ${when} "${m.git}" ${m.argumentText(schedule)}\n`;
    return this.change(
      `${BEGIN}\n# The following schedule was created by Git\n# Any edits made in this region might be\n# replaced in the future by a Git command.\n\n` +
        line("1-23 * * *", "hourly") + line("0 * * 1-6", "daily") + line("0 * * 0", "weekly") + `\n${END}\n`,
    );
  }
  disable(): boolean {
    return this.change("");
  }

  /** Put `region` in place of what we wrote before. */
  private change(region: BStr): boolean {
    const { ctx } = this.m;
    // Without a table the program fails, which is fine.
    const old = this.m.run("crontab", ["-l"]);
    if (!old) {
      ctx.error("failed to run 'crontab -l'; your system might not support 'cron'");
      return false;
    }
    let ours = false;
    let text = "";
    for (const line of old.stdout.split("\n").slice(0, old.stdout.endsWith("\n") ? -1 : undefined)) {
      if (line === BEGIN) ours = true;
      else if (line === END) ours = false;
      else if (!ours && old.stdout) text += line + "\n";
    }
    using file = TempFile.create(ctx, ".git_cron_edit_tmp", text + region);
    if (this.m.succeeds("crontab", [file.path])) return true;
    ctx.error("'crontab' died");
    return false;
  }
}
