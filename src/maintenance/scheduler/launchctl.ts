import type { BStr } from "../../util/bytes.js";
import { fatal } from "../../util/errors.js";
import { mkdirs, readText, removeFile, writeText } from "../../util/fsutil.js";
import { dirname } from "../../util/paths.js";
import type { Frequency } from "../strategy.js";
import { SCHEDULES, xmlText, type Machine, type Scheduler } from "./machine.js";

const label = (s: Frequency): BStr => `org.git-scm.git.${s}`;
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Agents of macOS. */
export class LaunchAgents implements Scheduler {
  readonly program = "launchctl";
  constructor(private readonly m: Machine) {}

  available(): boolean {
    return this.m.has("launchctl", () => this.m.isSystem("Darwin"));
  }

  private file(s: Frequency): BStr {
    return `${this.m.ctx.home() ?? ""}/Library/LaunchAgents/${label(s)}.plist`;
  }
  private get domain(): BStr {
    return `gui/${this.m.ctx.platform.uid()}`;
  }

  private agent(s: Frequency): BStr {
    const { m } = this;
    const at = (time: [string, number][]): BStr => `<dict>\n${[...time, ["Minute", m.minute] as const].map(([k, v]) => `<key>${k}</key><integer>${v}</integer>\n`).join("")}</dict>\n`;
    const times: Record<Frequency, [string, number][][]> = {
      hourly: range(1, 23).map((h) => [["Hour", h]]),
      daily: range(1, 6).map((d) => [["Weekday", d], ["Hour", 0]]),
      weekly: [[["Weekday", 0], ["Hour", 0]]],
    };
    return `<?xml version="1.0"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label(s)}</string>
<key>ProgramArguments</key>
<array>
${[m.git, ...m.arguments(s)].map((a) => `<string>${xmlText(a)}</string>\n`).join("")}</array>
<key>StartCalendarInterval</key>
<array>
${times[s].map(at).join("")}</array>
</dict>
</plist>
`;
  }

  private unload(s: Frequency): boolean {
    return this.m.succeeds("launchctl", ["bootout", this.domain, this.file(s)], true);
  }

  enable(): boolean {
    const { fs } = this.m.ctx;
    for (const s of SCHEDULES) {
      const file = this.file(s);
      const text = this.agent(s);
      // An agent that is in place already can stay, or the system tells the user about it once more.
      if (readText(fs, file) === text && this.m.succeeds("launchctl", ["list", label(s)], true)) continue;
      mkdirs(fs, dirname(file));
      writeText(fs, file, text);
      this.unload(s);
      if (!this.m.succeeds("launchctl", ["bootstrap", this.domain, file])) throw fatal(`failed to bootstrap service ${file}`);
    }
    return true;
  }

  disable(): boolean {
    const { fs } = this.m.ctx;
    for (const s of SCHEDULES) {
      const gone = this.unload(s);
      removeFile(fs, this.file(s));
      if (!gone) return false;
    }
    return true;
  }
}
