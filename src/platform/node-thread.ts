import { parentPort } from "node:worker_threads";
import { atMost, PATIENCE, runTask } from "../api/runner.js";
import type { Login, LoginRequest } from "../api/callbacks.js";
import { nodePlatform } from "../index.js";
import type { FromThread, Port, ToThread } from "./node-threads.js";

/** One of the threads that `createGit({ threads })` works with. */

const port = parentPort as Port;
const tell = (m: FromThread, move: readonly object[] = []): void => port.postMessage(m, move as []);
const questions = new Map<number, (m: ToThread & { do: "credential" }) => void>();
let asked = 0;
/** What is being done, and how to call it off. */
const running = new Map<number, { stop: AbortController; done: Promise<unknown> }>();

function ask(id: number, about: LoginRequest): Promise<Login | null> {
  const question = ++asked;
  return new Promise((resolve, reject) => {
    questions.set(question, (m) => (m.error === undefined ? resolve(m.answer) : reject(new Error(m.error))));
    tell({ id, is: "question", question, about });
  });
}

async function work(m: ToThread & { do: "run" | "serve" }, signal: AbortSignal): Promise<void> {
  const { id } = m;
  if (m.do === "run") {
    const outcome = await runTask(nodePlatform, m.task, {
      signal,
      ...(m.credential ? { onCredential: (about) => ask(id, about) } : {}),
      ...(m.progress ? { onProgress: (report) => tell({ id, is: "progress", report }) } : {}),
    });
    return tell({ id, is: "outcome", outcome });
  }
  const { answerCall } = await import("../server/http-handler.js");
  await new Promise<void>((over, fail) => {
    answerCall(nodePlatform, m.call, { signal, log: (text) => tell({ id, is: "log", text }), over }).then((reply) => tell({ id, is: "reply", reply }, reply.body ? [reply.body] : []), fail);
  });
}

/** Errors in a form that can go to another thread. */
const portable = (e: unknown): Error => (e instanceof Error ? new Error(e.message) : new Error(String(e)));

port.on("message", (m: ToThread) => {
  if (m.do === "close") {
    for (const { stop } of running.values()) stop.abort();
    const all = [...running.values()].map((r) => r.done);
    void atMost(PATIENCE, Promise.all(all)).then(() => process.exit());
  } else if (m.do === "stop") running.get(m.id)?.stop.abort();
  else if (m.do === "credential") {
    questions.get(m.question)?.(m);
    questions.delete(m.question);
  } else {
    const { id } = m;
    const stop = new AbortController();
    const over = (error?: Error): void => {
      running.delete(id);
      tell({ id, is: "over", ...(error ? { error } : {}) });
    };
    const done = work(m, stop.signal).then(() => over(), (e: unknown) => over(portable(e)));
    running.set(id, { stop, done });
  }
});
