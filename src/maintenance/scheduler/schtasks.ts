import type { BStr } from "../../util/bytes.js";
import { TempFile } from "../../util/tempfile.js";
import type { Frequency } from "../strategy.js";
import { SCHEDULES, xmlText, type Machine, type Scheduler } from "./machine.js";

const byWeek = (days: readonly string[]): BStr => `<ScheduleByWeek>
<DaysOfWeek>
${days.map((d) => `<${d} />\n`).join("")}</DaysOfWeek>
<WeeksInterval>1</WeeksInterval>
</ScheduleByWeek>
`;

const TRIGGERS: Record<Frequency, { hour: string; rule: BStr }> = {
  hourly: {
    hour: "01",
    rule: `<ScheduleByDay>
<DaysInterval>1</DaysInterval>
</ScheduleByDay>
<Repetition>
<Interval>PT1H</Interval>
<Duration>PT23H</Duration>
<StopAtDurationEnd>false</StopAtDurationEnd>
</Repetition>
`,
  },
  daily: { hour: "00", rule: byWeek(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]) },
  weekly: { hour: "00", rule: byWeek(["Sunday"]) },
};

function task(m: Machine, s: Frequency): BStr {
  const { hour, rule } = TRIGGERS[s];
  return `<?xml version="1.0" ?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers>
<CalendarTrigger>
<StartBoundary>2020-01-01T${hour}:${String(m.minute).padStart(2, "0")}:00</StartBoundary>
<Enabled>true</Enabled>
${rule}</CalendarTrigger>
</Triggers>
<Principals>
<Principal id="Author">
<LogonType>InteractiveToken</LogonType>
<RunLevel>LeastPrivilege</RunLevel>
</Principal>
</Principals>
<Settings>
<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
<Enabled>true</Enabled>
<Hidden>true</Hidden>
<UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
<WakeToRun>false</WakeToRun>
<ExecutionTimeLimit>PT72H</ExecutionTimeLimit>
<Priority>7</Priority>
</Settings>
<Actions Context="Author">
<Exec>
<Command>"${xmlText(m.execPath)}\\headless-git.exe"</Command>
<Arguments>${xmlText(m.argumentText(s))}</Arguments>
</Exec>
</Actions>
</Task>
`;
}

const nameOf = (s: Frequency): BStr => `Git Maintenance (${s})`;

/** Tasks of Windows. */
export class WindowsTasks implements Scheduler {
  readonly program = "schtasks";
  constructor(private readonly m: Machine) {}

  available(): boolean {
    return this.m.has("schtasks", () => this.m.isSystem("Windows_NT"));
  }
  enable(): boolean {
    return SCHEDULES.every((s) => {
      using file = TempFile.create(this.m.ctx, `schedule_${s}_`, task(this.m, s), this.m.gitDir);
      return this.m.succeeds("schtasks", ["/create", "/tn", nameOf(s), "/f", "/xml", file.path]);
    });
  }
  disable(): boolean {
    return SCHEDULES.every((s) => this.m.succeeds("schtasks", ["/delete", "/tn", nameOf(s), "/f"]));
  }
}
