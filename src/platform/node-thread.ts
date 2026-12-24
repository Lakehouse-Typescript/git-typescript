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

/** Do what is asked for, and return the last thing to tell about it. */
async function work(m: ToThread & { do: "run" | "serve" }, signal: AbortSignal): Promise<FromThread> {
  const { id } = m;
  if (m.do === "run") {
    const { wants } = m;
    const outcome = await runTask(nodePlatform, m.task, {
      signal,
      onCredential: wants.credential ? (about) => ask(id, about) : undefined,
      onProgress: wants.progress ? (report) => tell({ id, is: "progress", report }) : undefined,
      onRemoteMessage: wants.message ? (line) => tell({ id, is: "message", line }) : undefined,
      onOutput: wants.output ? (body) => tell({ id, is: "output", body }, [body]) : undefined,
    });
    return { id, is: "outcome", outcome };
  }
  const { answerCall } = await import("../server/http-handler.js");
  await new Promise<void>((over, fail) => {
    answerCall(nodePlatform, m.call, { signal, log: (text) => tell({ id, is: "log", text }), received: (updates) => tell({ id, is: "received", updates }), over }).then((reply) => tell({ id, is: "reply", reply }, reply.body ? [reply.body] : []), fail);
  });
  return { id, is: "over" };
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
    const end = (last: FromThread): void => {
      running.delete(id);
      tell(last);
    };
    const done = work(m, stop.signal).then(end, (e: unknown) => end({ id, is: "over", error: portable(e) }));
    running.set(id, { stop, done });
  }
});
