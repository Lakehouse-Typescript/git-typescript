import type { MessagePort, Worker } from "node:worker_threads";
import type { Listeners, Outcome, Task, Threads } from "../api/task.js";
import type { Login, LoginRequest, Progress } from "../api/callbacks.js";
import type { HttpCall, HttpReply } from "../server/http-handler.js";
import { workerThreads } from "./builtins.js";

/** What goes to a thread, and what comes back. Everything about one piece of work carries its number. */
export type ToThread =
  | { id: number; do: "run"; task: Task; credential: boolean; progress: boolean }
  | { id: number; do: "serve"; call: HttpCall }
  | { id: number; do: "stop" }
  | { id: number; do: "credential"; question: number; answer: Login | null; error?: unknown };
export type FromThread =
  | { id: number; is: "outcome"; outcome: Outcome }
  | { id: number; is: "reply"; reply: HttpReply }
  | { id: number; is: "log"; text: string }
  | { id: number; is: "progress"; report: Progress }
  | { id: number; is: "question"; question: number; about: LoginRequest }
  /** Nothing more comes. With an error the work was not done. */
  | { id: number; is: "over"; error?: unknown };

interface Work {
  hear(m: FromThread): void;
  fail(e: unknown): void;
  over?(): void;
}
interface Thread {
  worker: Worker;
  work: Map<number, Work>;
}

export class NodeThreads implements Threads {
  private readonly all: Thread[] = [];
  private last = 0;

  constructor(private readonly count: number) {
    if (!Number.isInteger(count) || count < 1) throw new RangeError(`threads must be a positive whole number, not ${count}`);
  }

  /** The thread with the least to do; a new one while there may be more and all are busy. */
  private pick(): Thread {
    const idle = this.all.reduce<Thread | null>((a, b) => (a === null || b.work.size < a.work.size ? b : a), null);
    if (idle !== null && (idle.work.size === 0 || this.all.length >= this.count)) return idle;
    const worker = new (workerThreads().Worker)(new URL("./node-thread.js", import.meta.url), { execArgv: [] });
    const t: Thread = { worker, work: new Map() };
    this.all.push(t);
    const gone = (e: unknown): void => {
      const i = this.all.indexOf(t);
      if (i >= 0) this.all.splice(i, 1);
      for (const w of t.work.values()) w.fail(e);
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
      t.work.delete(id);
      if (t.work.size === 0) t.worker.unref();
      throw e;
    }
  }

  run(task: Task, on: Listeners): Promise<Outcome> {
    return new Promise((resolve, reject) => {
      const work = ({ worker }: Thread, id: number): Work => {
        const stop = (): void => worker.postMessage({ id, do: "stop" } satisfies ToThread);
        on.signal?.addEventListener("abort", stop, { once: true });
        const answer = (question: number, about: LoginRequest): void => {
          const tell = (login: Login | null, error?: unknown): void => worker.postMessage({ id, do: "credential", question, answer: login, error } satisfies ToThread);
          Promise.resolve(about).then(on.onCredential).then((l) => tell(l ?? null), (e: unknown) => tell(null, e));
        };
        return {
          over: () => on.signal?.removeEventListener("abort", stop),
          fail: reject,
          hear(m) {
            if (m.is === "outcome") resolve(m.outcome);
            else if (m.is === "progress") on.onProgress?.(m.report);
            else if (m.is === "question") answer(m.question, m.about);
          },
        };
      };
      this.start((id) => ({ id, do: "run", task, credential: on.onCredential !== undefined, progress: on.onProgress !== undefined }), [], work);
    });
  }

  serve(call: HttpCall, log: (text: string) => void): Promise<HttpReply> {
    return new Promise((resolve, reject) => {
      this.start(
        (id) => ({ id, do: "serve", call }),
        call.body ? [call.body] : [],
        () => ({
          fail: reject,
          hear(m) {
            if (m.is === "reply") resolve(m.reply);
            else if (m.is === "log") log(m.text);
          },
        }),
      );
    });
  }

  async close(): Promise<void> {
    await Promise.all(this.all.splice(0).map(({ worker }) => worker.terminate()));
  }
}

export type Port = Pick<MessagePort, "on" | "postMessage">;
