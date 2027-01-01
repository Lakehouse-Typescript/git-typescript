# Browser

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

`git-typescript/browser` runs on web standard APIs alone: in pages, workers and edge runtimes. Repositories live in a
file system in memory, which can be kept in IndexedDB.

```ts
import { createGit } from "git-typescript/browser";

const git = await createGit({
  store: "my-app",                                      // the IndexedDB database to keep files in
  network: { corsProxy: "https://cors.example.com" },
  author: { name: "Ada", email: "ada@example.com" },
});

const repo = await git.clone("https://github.com/octocat/Hello-World.git", "/hello", { depth: 1 });
git.files.readTextFile("/hello/README"); // "Hello World!\n"

git.files.writeFile("/hello/notes/today.md", "Learned git.\n");
await repo.add();
await repo.commit("Take notes");
(await repo.status()).ahead; // 1
await git.flush();
```

`Repo` is the class that the [library guide](library.md) describes. The methods that start programs, such as hooks and
`ssh`, belong to Node.js.

Commands are loaded when they are first used. With a bundler that splits code, a page starts with about 660 KB of
minified script, 250 KB compressed. In one piece it is 2.6 MB, 930 KB compressed.

## Files

`git.files` reads and writes the files:

| Method | |
| --- | --- |
| `readFile(path)`, `readTextFile(path)` | A whole file, as bytes or as text. |
| `writeFile(path, data, { executable })` | Creates the directories it needs. |
| `list(path)` | Names and kinds in a directory. |
| `info(path)` | Kind, size and time, or `null` when nothing is there. |
| `rename(from, to)`, `remove(path)`, `makeDirectory(path)` | `remove` takes whole directories. |

Relative paths start from the `cwd` of `createGit`, which is `/` by default.

## Storage

With `store`, files are loaded from IndexedDB at the start and changes are saved shortly after they happen, each time in
one transaction. `await git.flush()` resolves once everything written so far is stored. Call it before you tell somebody
that their work is safe.

## Network

Requests go through `fetch`. Servers decide which pages may read their answers, so for most hosts a small proxy that adds
CORS headers sits in between. `corsProxy` is either a prefix, which gives
`https://cors.example.com/github.com/octocat/Hello-World.git/...`, or a function from one URL to another. Your own server
can allow its pages directly by adding the headers to what [`httpHandler`](server.md) returns.

`network` also takes a `fetch` of your own and `credentials: "include"` to send cookies along. `onCredential` works as in
Node.js.

## Workers

Git's work with files happens in one go. In a worker it leaves the page free to draw:

```ts
import { createGit } from "git-typescript/browser";

const ready = createGit({ store: "my-app" });

addEventListener("message", async (event: MessageEvent<{ url: string; path: string }>) => {
  const git = await ready;
  const repo = await git.clone(event.data.url, event.data.path, { depth: 1 });
  postMessage(await repo.listFiles());
});
```

Pages that share a `store` each load a copy of their own, so let one worker own the store and have pages talk to it.
