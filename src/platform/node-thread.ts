import { parentPort } from "node:worker_threads";
import { runTask } from "../api/runner.js";
import type { Login, LoginRequest } from "../api/callbacks.js";
import { nodePlatform } from "../index.js";
import type { FromThread, Port, ToThread } from "./node-threads.js";

/** One of the threads that `createGit({ threads })` works with. */

const port = parentPort as Port;
const tell = (m: FromThread, move: readonly object[] = []): void => port.postMessage(m, move as []);
const questions = new Map<number, (m: ToThread & { do: "credential" }) => void>();
let asked = 0;
const stops = new Map<number, AbortController>();

function ask(id: number, about: LoginRequest): Promise<Login | null> {
  const question = ++asked;
  return new Promise((resolve, reject) => {
    questions.set(question, (m) => (m.error === undefined ? resolve(m.answer) : reject(m.error as Error)));
    tell({ id, is: "question", question, about });
  });
}

async function work(m: ToThread & { do: "run" | "serve" }): Promise<void> {
  const { id } = m;
  if (m.do === "run") {
    const stop = new AbortController();
    stops.set(id, stop);
    const outcome = await runTask(nodePlatform, m.task, {
      signal: stop.signal,
      ...(m.credential ? { onCredential: (about) => ask(id, about) } : {}),
      ...(m.progress ? { onProgress: (report) => tell({ id, is: "progress", report }) } : {}),
    });
    stops.delete(id);
    return tell({ id, is: "outcome", outcome });
  }
  const { answerCall } = await import("../server/http-handler.js");
  await new Promise<void>((over, fail) => {
    answerCall(nodePlatform, m.call, { log: (text) => tell({ id, is: "log", text }), over }).then((reply) => tell({ id, is: "reply", reply }, reply.body ? [reply.body] : []), fail);
  });
}

port.on("message", (m: ToThread) => {
  if (m.do === "stop") return stops.get(m.id)?.abort();
  if (m.do === "credential") {
    questions.get(m.question)?.(m);
    questions.delete(m.question);
  } else
    work(m).then(
      () => tell({ id: m.id, is: "over" }),
      (error: unknown) => tell({ id: m.id, is: "over", error }),
    );
});
