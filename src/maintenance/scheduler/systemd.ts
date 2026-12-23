import type { BStr } from "../../util/bytes.js";
import { mkdirs, removeFile, writeText } from "../../util/fsutil.js";
import { dirname } from "../../util/paths.js";
import type { Frequency } from "../strategy.js";
import { SCHEDULES, type Machine, type Scheduler } from "./machine.js";

const HEAD = `# This file was created and is maintained by Git.
# Any edits made in this file might be replaced in the future
# by a Git command.

[Unit]
Description=Optimize Git repositories data

`;

const service = (m: Machine): BStr => `${HEAD}[Service]
Type=oneshot
ExecStart="${m.git}" ${m.argumentText("%i")}
LockPersonality=yes
MemoryDenyWriteExecute=yes
NoNewPrivileges=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_VSOCK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
`;

const timer = (when: BStr): BStr => `${HEAD}[Timer]
OnCalendar=${when}
Persistent=true

[Install]
WantedBy=timers.target
`;

/** Timers of the user's own systemd. */
export class SystemdTimers implements Scheduler {
  readonly program = "systemctl";
  constructor(private readonly m: Machine) {}

  available(): boolean {
    return this.m.has("systemctl", () => this.m.succeeds("systemctl", ["--user", "list-timers"], true));
  }

  private unit(name: BStr): BStr {
    const { ctx } = this.m;
    return `${ctx.env["XDG_CONFIG_HOME"] || `${ctx.home() ?? ""}/.config`}/systemd/user/git-maintenance@${name}`;
  }

  private control(verb: "enable" | "disable", schedule: Frequency): boolean {
    if (this.m.succeeds("systemctl", ["--user", verb, "--now", `git-maintenance@${schedule}.timer`], verb === "disable")) return true;
    if (verb === "enable") this.m.ctx.error("failed to run systemctl");
    return false;
  }

  enable(): boolean {
    const { m } = this;
    const { fs } = m.ctx;
    const when: Record<Frequency, BStr> = {
      hourly: `*-*-* 1..23:${two(m.minute)}:00`,
      daily: `Tue..Sun *-*-* 0:${two(m.minute)}:00`,
      weekly: `Mon 0:${two(m.minute)}:00`,
    };
    mkdirs(fs, dirname(this.unit("")));
    writeText(fs, this.unit(".service"), service(m));
    for (const s of SCHEDULES) writeText(fs, this.unit(`${s}.timer`), timer(when[s]));
    if (SCHEDULES.every((s) => this.control("enable", s))) return true;
    this.disable();
    return false;
  }

  disable(): boolean {
    for (const s of SCHEDULES) this.control("disable", s);
    for (const name of [...SCHEDULES.map((s) => `${s}.timer`), ".service"]) removeFile(this.m.ctx.fs, this.unit(name));
    return true;
  }
}

const two = (n: number): string => String(n).padStart(2, "0");
