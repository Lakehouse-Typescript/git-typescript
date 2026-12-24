import type { MessagePort, Worker } from "node:worker_threads";
import type { Listeners, Outcome, Task, Threads } from "../api/task.js";
import type { Login, LoginRequest, Progress } from "../api/callbacks.js";
import type { ReceivedUpdate } from "../api/http.js";
import type { HttpCall, HttpReply, Listening } from "../server/http-handler.js";
import { GitError } from "../util/errors.js";
import { workerThreads } from "./builtins.js";

/** What the caller listens to. */
export type Wants = { credential: boolean; progress: boolean; message: boolean; output: boolean };

/** What goes to a thread, and what comes back. Everything about one piece of work carries its number. */
export type ToThread =
  | { id: number; do: "run"; task: Task; wants: Wants }
  | { id: number; do: "serve"; call: HttpCall }
  | { id: number; do: "stop" }
  | { id: number; do: "credential"; question: number; answer: Login | null; error?: string }
  /** Call everything off, tidy up and end. */
  | { do: "close" };
export type FromThread =
  | { id: number; is: "outcome"; outcome: Outcome }
  | { id: number; is: "reply"; reply: HttpReply }
  | { id: number; is: "log"; text: string }
  | { id: number; is: "received"; updates: ReceivedUpdate[] }
  | { id: number; is: "output"; body: ReadableStream<Uint8Array> }
  | { id: number; is: "message"; line: string }
  | { id: number; is: "progress"; report: Progress }
  | { id: number; is: "question"; question: number; about: LoginRequest }
  /** Nothing more comes. With an error the work was not done. */
  | { id: number; is: "over"; error?: unknown };

const calledOff = (): GitError => new GitError("ABORTED", "the work was called off, because its thread was closed");

interface Work {
  hear(m: FromThread): void;
  fail(e: unknown): void;
  over?(): void;
}
interface Thread {
  worker: Worker;
  closing: boolean;
  work: Map<number, Work>;
}

export class NodeThreads implements Threads {
  private readonly all: Thread[] = [];
  private last = 0;

  constructor(private readonly count: number) {}

  /** The thread with the least to do; a new one while there may be more and all are busy. */
  private pick(): Thread {
    const idle = this.all.reduce<Thread | null>((a, b) => (a === null || b.work.size < a.work.size ? b : a), null);
    if (idle !== null && (idle.work.size === 0 || this.all.length >= this.count)) return idle;
    const worker = new (workerThreads().Worker)(new URL("./node-thread.js", import.meta.url), { execArgv: [] });
    const t: Thread = { worker, closing: false, work: new Map() };
    this.all.push(t);
    const gone = (e: unknown): void => {
      const i = this.all.indexOf(t);
      if (i >= 0) this.all.splice(i, 1);
      for (const w of t.work.values()) {
        w.over?.();
        w.fail(t.closing ? calledOff() : e);
      }
      t.work.clear();
    };
    worker.on("message", (m: FromThread) => {
      const w = t.work.get(m.id);
      if (m.is === "over") {
        t.work.delete(m.id);
        w?.over?.();
        // One that is being closed has to stay until it is gone.
        if (t.work.size === 0 && this.all.includes(t)) worker.unref();
        if (m.error !== undefined) w?.fail(m.error);
      } else {
        try {
          w?.hear(m);
        } catch (e) {
          w?.fail(e);
        }
      }
    });
    worker.on("error", gone);
    worker.on("exit", (code) => gone(new Error(`a git thread ended with status ${code}`)));
    return t;
  }

  private start(message: (id: number) => ToThread, move: readonly object[], work: (thread: Thread, id: number) => Work): void {
    const t = this.pick();
    const id = ++this.last;
    t.work.set(id, work(t, id));
    t.worker.ref();
    try {
      t.worker.postMessage(message(id), move as []);
    } catch (e) {
      t.work.get(id)?.over?.();
      t.work.delete(id);
      if (t.work.size === 0) t.worker.unref();
      throw e;
    }
  }

  run(task: Task, on: Listeners): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      const work = (thread: Thread, id: number): Work => {
        const { worker } = thread;
        const answer = (question: number, about: LoginRequest): void => {
          const tell = (login: Login | null, error?: string): void => worker.postMessage({ id, do: "credential", question, answer: login, error } satisfies ToThread);
          Promise.resolve(about)
            .then(on.onCredential)
            .then((l) => tell(l ? { username: `${l.username}`, password: `${l.password}` } : null))
            .catch((e: unknown) => tell(null, e instanceof Error ? e.message : String(e)));
        };
        return {
          over: this.stopping(thread, id, on.signal),
          fail: reject,
          hear(m) {
            if (m.is === "outcome") {
              if (thread.closing && m.outcome.exitCode !== 0) reject(calledOff());
              else resolve(m.outcome);
            }
            else if (m.is === "progress") on.onProgress?.(m.report);
            else if (m.is === "message") on.onRemoteMessage?.(m.line);
            else if (m.is === "output") on.onOutput?.(m.body);
            else if (m.is === "question") answer(m.question, m.about);
          },
        };
      };
      const wants = { credential: !!on.onCredential, progress: !!on.onProgress, message: !!on.onRemoteMessage, output: !!on.onOutput };
      this.start((id) => ({ id, do: "run", task, wants }), [], work);
    });
  }

  /** Tell the thread when the signal fires. Returns how to stop listening. */
  private stopping({ worker }: Thread, id: number, signal: AbortSignal): () => void {
    const stop = (): void => worker.postMessage({ id, do: "stop" } satisfies ToThread);
    signal.addEventListener("abort", stop, { once: true });
    return () => signal.removeEventListener("abort", stop);
  }

  serve(call: HttpCall, on: Listening): Promise<HttpReply> {
    if (on.signal.aborted) return Promise.reject(on.signal.reason as Error);
    return new Promise((resolve, reject) => {
      this.start(
        (id) => ({ id, do: "serve", call }),
        call.body ? [call.body] : [],
        (thread, id) => ({
          over: this.stopping(thread, id, on.signal),
          fail: reject,
          hear(m) {
            if (m.is === "reply") resolve(m.reply);
            else if (m.is === "log") on.log(m.text);
            else if (m.is === "received") on.received?.(m.updates);
          },
        }),
      );
    });
  }

  async close(): Promise<void> {
    const end = (t: Thread): Promise<void> =>
      new Promise((resolve) => {
        t.closing = true;
        t.worker.once("exit", () => resolve());
        t.worker.ref();
        t.worker.postMessage({ do: "close" } satisfies ToThread);
      });
    await Promise.all(this.all.splice(0).map(end));
  }
}

export type Port = Pick<MessagePort, "on" | "postMessage">;
