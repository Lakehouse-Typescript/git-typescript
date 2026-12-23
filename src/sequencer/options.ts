import { badLine, entryInt, parseBool, parseConfig, type ConfigEntry } from "../config/config.js";
import { quoteValue } from "../config/edit.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { GitError } from "../util/errors.js";
import { exists, readText, writeText } from "../util/fsutil.js";

/** How commits are applied, for cherry-pick, revert and rebase. */
export class PickOptions {
  noCommit = false;
  /** null: nobody said, so whoever sits at a terminal may edit the message of a revert. */
  edit: boolean | null = null;
  allowEmpty = false;
  allowEmptyMessage = false;
  dropRedundant = false;
  keepRedundant = false;
  signOff = false;
  recordOrigin = false;
  fastForward = false;
  /** Parent of a merge that counts as its base; 0 refuses merges. */
  mainline = 0;
  strategy: BStr | null = null;
  strategyOptions: BStr[] = [];
  /** Key to sign with, "" for the default one, false for none, null to follow commit.gpgSign. */
  sign: BStr | false | null = null;
  rerereAutoupdate: boolean | null = null;
  /** Value of --cleanup or commit.cleanup. */
  cleanup: BStr | null = null;
  /** Whether `cleanup` was asked for, so that it counts for the whole sequence. */
  explicitCleanup = false;
  /** Reverts name commits in the reference format. */
  reference = false;
}

const FLAGS: readonly (readonly [string, "noCommit" | "allowEmpty" | "allowEmptyMessage" | "dropRedundant" | "keepRedundant" | "signOff" | "recordOrigin" | "fastForward"])[] = [
  ["allow-empty", "allowEmpty"],
  ["allow-empty-message", "allowEmptyMessage"],
  ["drop-redundant-commits", "dropRedundant"],
  ["keep-redundant-commits", "keepRedundant"],
  ["signoff", "signOff"],
  ["record-origin", "recordOrigin"],
  ["allow-ff", "fastForward"],
];

const file = (repo: Repository): BStr => repo.gitPath("sequencer/opts");

/** Remember options for --continue. Nothing is written when all have their usual value. */
export function saveOptions(repo: Repository, o: PickOptions): void {
  const lines: [string, BStr][] = [];
  if (o.noCommit) lines.push(["no-commit", "true"]);
  if (o.edit !== null) lines.push(["edit", String(o.edit)]);
  for (const [name, key] of FLAGS) if (o[key]) lines.push([name, "true"]);
  if (o.mainline) lines.push(["mainline", String(o.mainline)]);
  if (o.strategy !== null) lines.push(["strategy", o.strategy]);
  if (o.sign !== null && o.sign !== false) lines.push(["gpg-sign", o.sign]);
  for (const x of o.strategyOptions) lines.push(["strategy-option", x]);
  if (o.rerereAutoupdate !== null) lines.push(["allow-rerere-auto", String(o.rerereAutoupdate)]);
  if (o.explicitCleanup) lines.push(["default-msg-cleanup", o.cleanup === "default" ? "strip" : o.cleanup!]);
  if (lines.length) writeText(repo.ctx.fs, file(repo), `[options]\n${lines.map(([k, v]) => `\t${k} = ${quoteValue(v)}\n`).join("")}`);
}

export function loadOptions(repo: Repository, o: PickOptions): void {
  const { fs } = repo.ctx;
  if (!exists(fs, file(repo))) return;
  for (const raw of parseConfig(readText(fs, file(repo)) ?? "")) {
    const e: ConfigEntry = { ...raw, scope: "local", origin: "file", file: repo.shownGitPath("sequencer/opts") };
    const { key, value } = e;
    const invalid = (): GitError => badLine(e, `invalid value for '${key}': '${value ?? "(null)"}'`);
    if (value === null) throw invalid();
    const name = key.replace(/^options\./, "");
    const bool = (): boolean => {
      const b = parseBool(value);
      if (b === null || /^[-+0-9]/.test(value)) {
        entryInt(e);
        throw invalid();
      }
      return b;
    };
    const flag = FLAGS.find(([n]) => n === name);
    if (flag) o[flag[1]] = bool();
    else if (name === "no-commit") o.noCommit = bool();
    else if (name === "edit") o.edit = bool();
    else if (name === "mainline") o.mainline = entryInt(e);
    else if (name === "strategy") o.strategy = value;
    else if (name === "gpg-sign") o.sign = value;
    else if (name === "strategy-option") o.strategyOptions.push(value);
    else if (name === "allow-rerere-auto") o.rerereAutoupdate = bool();
    else if (name === "default-msg-cleanup") [o.cleanup, o.explicitCleanup] = [value, true];
    else throw badLine(e, `invalid key: ${key}`);
  }
}
