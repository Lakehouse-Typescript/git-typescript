import type { Repository } from "../../repository.js";
import { fatal, GitError, isErrno, strerror } from "../../util/errors.js";
import { LockFile } from "../../util/lock.js";
import { Crontab } from "./crontab.js";
import { LaunchAgents } from "./launchctl.js";
import { Machine, type Scheduler } from "./machine.js";
import { WindowsTasks } from "./schtasks.js";
import { SystemdTimers } from "./systemd.js";

/** Values of `git maintenance start --scheduler`. */
export const SCHEDULERS: Readonly<Record<string, string>> = {
  auto: "auto", crontab: "crontab", launchctl: "launchctl", schtasks: "schtasks", systemd: "systemctl", "systemd-timer": "systemctl",
};

const allSchedulers = (m: Machine): Scheduler[] => [new Crontab(m), new SystemdTimers(m), new LaunchAgents(m), new WindowsTasks(m)];

/** The one that suits this machine best. */
function choose(m: Machine, all: readonly Scheduler[]): Scheduler {
  const by = (program: string): Scheduler => all.find((s) => s.program === program)!;
  if (m.isSystem("Darwin")) return by("launchctl");
  if (m.isSystem("Windows_NT")) return by("schtasks");
  const found = [by("systemctl"), by("crontab")].find((s) => s.available());
  if (!found) throw fatal("neither systemd timers nor crontab are available", "UNSUPPORTED");
  return found;
}

/** Have maintenance run regularly by `program`, and by nothing else any more. */
export function startSchedule(repo: Repository, program: string): boolean {
  const m = new Machine(repo.ctx, repo.gitDir);
  const all = allSchedulers(m);
  const chosen = program === "auto" ? choose(m, all) : all.find((s) => s.program === program)!;
  if (!chosen.available()) throw fatal(`${chosen.program} scheduler is not available`, "UNSUPPORTED");
  return locked(repo, () => {
    for (const s of all) if (s !== chosen && s.available()) s.disable();
    return chosen.enable();
  });
}

export function stopSchedule(repo: Repository): boolean {
  const all = allSchedulers(new Machine(repo.ctx, repo.gitDir));
  return locked(repo, () => {
    for (const s of all) if (s.available()) s.disable();
    return true;
  });
}

function locked(repo: Repository, change: () => boolean): boolean {
  const { ctx } = repo;
  const path = `${repo.objectDir}/schedule`;
  let lock: LockFile;
  try {
    lock = LockFile.take(ctx, path);
  } catch (e) {
    if (!(e instanceof GitError && e.code === "LOCKED")) throw e;
    ctx.error(isErrno(e.cause, "EEXIST")
      ? `unable to create '${path}.lock': ${strerror(e.cause)}.

Another scheduled git-maintenance(1) process seems to be running in this
repository. Please make sure no other maintenance processes are running and
then try again. If it still fails, a git-maintenance(1) process may have
crashed in this repository earlier: remove the file manually to continue.`
      : "cannot acquire lock for scheduled background maintenance");
    return false;
  }
  try {
    return change();
  } finally {
    lock.rollback();
  }
}
