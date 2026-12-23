import type { Invocation } from "../cli/command.js";
import { stub } from "../cli/stub.js";
import { LogCommand } from "../revision/log-command.js";

export const formatPatch = stub("formatPatch");
export const whatchanged = stub("whatchanged");
export const show = stub("show");

export function log(c: Invocation): number {
  const l = new LogCommand(c, { merges: "off", always: true, follow: true });
  l.run();
  return l.status();
}
