import type { Context } from "../context.js";
import { unbin, type BStr } from "./bytes.js";
import { isErrno, strerror } from "./errors.js";
import { isDirectory } from "./fsutil.js";

export type Sink = (line: BStr) => void;

const DISCARD = "git-trace2-discard";

/** Write to a target until that fails for the first time. */
function untilFailure(write: Sink, failed: (e: unknown) => void): Sink {
  let off = false;
  return (line) => {
    if (off) return;
    try {
      write(line);
    } catch (e) {
      // Tracing never breaks the command.
      off = true;
      failed(e);
    }
  };
}

function descriptor(ctx: Context, fd: number): Sink {
  return (line) => {
    if (fd === 2) ctx.stderr.flush();
    if (fd === ctx.stderr.fd || (fd === 2 && ctx.stderr.fd === null)) ctx.stderr.write(line);
    else if (fd === 1) ctx.stdout.write(line);
    else ctx.platform.fs.write(fd, unbin(line));
  };
}

function append(ctx: Context, path: BStr): Sink {
  return (line) => ctx.fs.writeFile(path, unbin(line), { flag: "a" });
}

/** What the values of all trace variables have in common: nothing, a descriptor or a file. */
function common(ctx: Context, value: BStr | undefined): Sink | "path" | "unknown" | null {
  const v = (value ?? "").toLowerCase();
  if (v === "" || v === "0" || v === "false") return null;
  if (v === "1" || v === "true") return descriptor(ctx, 2);
  if (/^[2-9]$/.test(v)) return descriptor(ctx, Number(v));
  return v[0] === "/" ? "path" : "unknown";
}

const opened = (e: unknown): boolean => !isErrno(e, "EIO", "EBADF", "ENOSPC", "EPIPE", "EINVAL");

/** Where GIT_TRACE and the variables like it send their lines, or null when they are off. */
export function traceTarget(ctx: Context, value: BStr | undefined, name: string): Sink | null {
  const to = common(ctx, value);
  if (to === "unknown") {
    ctx.warning(`unknown trace value for '${name}': ${value}\n         If you want to trace into a file, then please set ${name}\n         to an absolute pathname (starting with /)`);
    return null;
  }
  return (
    to &&
    untilFailure(to === "path" ? append(ctx, value!) : to, (e) => {
      ctx.warning(to === "path" && opened(e) ? `could not open '${value}' for tracing: ${strerror(e)}` : `unable to write trace for ${name}: ${strerror(e)}`);
    })
  );
}

export interface Trace2Options {
  /** Name for the file in a directory. */
  file: BStr;
  /** Say why a target cannot be used. */
  debug: boolean;
  /** Entries a directory may have, 0 for any number. */
  maxFiles: number;
}

/** The same for GIT_TRACE2 and its relatives. `last`: the directory is full and this file says so to those that follow. */
export function trace2Target(ctx: Context, value: BStr | undefined, name: string, o: Trace2Options): { sink: Sink; last: boolean } | null {
  const complain = (text: string): null => {
    if (o.debug) ctx.warning(text);
    return null;
  };
  if (value?.startsWith("af_unix:")) return complain(`trace2: sockets are not supported for '${name}' tracing`);
  const to = common(ctx, value);
  if (to === null) return null;
  if (to === "unknown") {
    ctx.warning(`trace2: unknown value for '${name}': '${value}'`);
    return null;
  }
  const done = (sink: Sink, last = false): { sink: Sink; last: boolean } => ({ sink: untilFailure(sink, (e) => complain(`unable to write trace to '${name}': ${strerror(e)}`)), last });
  if (to !== "path") return done(to);
  let path = value!;
  try {
    if (!isDirectory(ctx.fs, path)) {
      ctx.fs.writeFile(path, new Uint8Array(0), { flag: "a" });
      return done(append(ctx, path));
    }
    const names = o.maxFiles > 0 ? ctx.fs.readdir(path).map((e) => e.name) : [];
    // The directory's own two entries count as well.
    const last = o.maxFiles > 0 && names.length + 2 >= o.maxFiles;
    if (names.includes(DISCARD)) return complain(`trace2: not opening ${name} trace file due to too many files in target directory ${path}`);
    path = freeName(ctx, `${path}/${last ? DISCARD : o.file}`, last);
    return done(append(ctx, path), last);
  } catch (e) {
    return complain(`trace2: could not open '${path}' for '${name}' tracing: ${strerror(e)}`);
  }
}

/** Make a file of this name, or with a number behind it when there is one already. */
function freeName(ctx: Context, path: BStr, only: boolean): BStr {
  for (let i = 0; ; i++) {
    const name = i === 0 ? path : `${path}.${i}`;
    try {
      ctx.fs.writeFile(name, new Uint8Array(0), { flag: "wx" });
      return name;
    } catch (e) {
      if (only || i === 9 || !isErrno(e, "EEXIST")) throw e;
    }
  }
}
