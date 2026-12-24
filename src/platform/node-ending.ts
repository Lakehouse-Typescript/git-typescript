import { vm } from "./builtins.js";

/** What a command line leaves behind in good order when a signal ends it. */
export interface Tidy {
  cleanUp(): void;
  /** Settles when a pager that still shows our output is gone; null without one. */
  lastPage(): Promise<void> | null;
}

/** The one command line that this process is there for. In a program that merely uses us there is none. */
let tidy: Tidy | null = null;
/** How many programs that take the keys which stop a program we are waiting for. */
let inFront = 0;
/** Terminal settings and the like to put back. */
const undos: (() => void)[] = [];

const KEYS = ["SIGINT", "SIGQUIT"];
const SIGNALS = [...KEYS, "SIGTERM", "SIGHUP"];
const TASK = Symbol.for("git-typescript.task");
let runTask: { runInThisContext(o: { breakOnSigint: boolean }): void } | null = null;

const heard = Object.fromEntries(SIGNALS.map((s) => [s, () => void (inFront > 0 && KEYS.includes(s) ? 0 : end(s))]));
const listening = new Set<string>();
/** Listen to exactly these signals. */
function listen(signals: readonly string[]): void {
  for (const s of SIGNALS) {
    const on = signals.includes(s);
    if (on === listening.has(s)) continue;
    if (on) {
      listening.add(s);
      process.on(s, heard[s]!);
    } else {
      listening.delete(s);
      process.off(s, heard[s]!);
    }
  }
}

/**
 * A program that we are going to wait for is about to start, and may send a signal before we get to wait.
 * Ctrl-C stops synchronous work anyway, and a listener added here would not outlast that.
 */
export function expectSignals(): void {
  if (tidy && listening.size === 0) listen(SIGNALS.filter((s) => s !== "SIGINT"));
}

/** Go on in a turn in which every signal is heard, even while we work. */
export async function openEars(): Promise<void> {
  if (tidy) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** End the way a signal ends a program that does not care for it. */
export function die(signal: string): void {
  const t = tidy;
  tidy = null;
  t?.cleanUp();
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  pause(1000);
}

export function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function end(signal: string): Promise<void> {
  const t = tidy;
  tidy = null;
  listen([]);
  for (const f of undos.splice(0).reverse()) f();
  t?.cleanUp();
  const page = signal === "SIGINT" ? t?.lastPage() : null;
  if (page) {
    process.on("SIGINT", () => {});
    await page;
  }
  die(signal);
}

/**
 * Run `f` and what follows from it until there is something to wait for. Signals are only heard while Node.js
 * waits, but the engine itself can stop synchronous work at Ctrl-C, wherever it is.
 */
function step(f: () => void): void {
  listen([]);
  const global = globalThis as unknown as Record<symbol, unknown>;
  global[TASK] = () => {
    f();
    (process as unknown as { _tickCallback?(): void })._tickCallback?.();
  };
  runTask ??= new (vm().Script)(`globalThis[Symbol.for(${JSON.stringify(TASK.description)})]()`);
  try {
    runTask.runInThisContext({ breakOnSigint: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ERR_SCRIPT_EXECUTION_INTERRUPTED") throw e;
    void end("SIGINT");
    return;
  }
  if (tidy) listen(SIGNALS);
}

/** Run a command line, and tidy up when a signal ends it. */
export function supervise<T>(t: Tidy, start: () => Promise<T>): Promise<T> {
  tidy = t;
  return new Promise((resolve, reject) => {
    const settle = (f: () => void): void => {
      tidy = null;
      setImmediate(f);
    };
    step(() => void start().then((v) => settle(() => resolve(v)), (e) => settle(() => reject(e))));
  });
}

/**
 * After something was heard, go on once signals had their turn: when one ends a child and is meant for us, too,
 * the closed pipe can be heard first, and the signal only when Node.js looks again.
 */
const later = (f: () => void): void => void setImmediate(() => setImmediate(f));

/** Go on after waiting. */
export function resume(f: () => void): void {
  if (tidy) later(() => (tidy ? step(f) : f()));
  else f();
}

/** After a program that Ctrl-C ended: it was meant for us, too, and is about to arrive. */
export function heed(): void {
  if (tidy) pause(20);
}

/** Have something put back when a signal ends us; returns how to do it now. */
export function undoLater(f: () => void): () => void {
  undos.push(f);
  return () => {
    const i = undos.indexOf(f);
    if (i >= 0) undos.splice(i, 1);
    f();
  };
}

/** Leave the keys that stop a program to the one we wait for. `cleanUp` runs when another signal ends us. */
export function standBack(cleanUp: () => void): () => Promise<void> {
  const turn = (): Promise<void> => new Promise((resolve) => later(resolve));
  if (tidy) {
    inFront++;
    return async () => {
      await turn();
      inFront--;
    };
  }
  const all = SIGNALS.map((s) => {
    const f = KEYS.includes(s)
      ? () => {}
      : () => {
          cleanUp();
          die(s);
        };
    return [s, f] as const;
  });
  for (const [s, f] of all) process.on(s, f);
  return async () => {
    await turn();
    for (const [s, f] of all) process.off(s, f);
  };
}
