import { fstatSync } from "node:fs";

function late<T>(load: () => T): () => T {
  let m: T | undefined;
  return () => (m ??= load());
}

// Modules of Node.js, loaded when they are first used: together they take longer than most small commands.
export const childProcess = late(() => process.getBuiltinModule("node:child_process"));
export const crypto = late(() => process.getBuiltinModule("node:crypto"));
export const dns = late(() => process.getBuiltinModule("node:dns/promises"));
export const net = late(() => process.getBuiltinModule("node:net"));
export const os = late(() => process.getBuiltinModule("node:os"));
export const tty = late(() => process.getBuiltinModule("node:tty"));
export const vm = late(() => process.getBuiltinModule("node:vm"));
export const workerThreads = late(() => process.getBuiltinModule("node:worker_threads"));
export const zlib = late(() => process.getBuiltinModule("node:zlib"));

export function isatty(fd: number): boolean {
  try {
    return fstatSync(fd).isCharacterDevice() && tty().isatty(fd);
  } catch {
    return false;
  }
}
