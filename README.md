# git-typescript

Git in TypeScript: a typed library, a `git-ts` command line and a server. It runs in Node.js and in the browser, reads and
writes ordinary git repositories, and has no runtime dependencies.

```sh
npm install git-typescript
```

```ts
import { writeFile } from "node:fs/promises";
import { clone } from "git-typescript";

const repo = await clone("https://github.com/octocat/Hello-World.git", "hello");

await repo.switch("greeting", { create: true });
await writeFile("hello/README", "Hello World!\nHow are you?\n");
await repo.add();
await repo.commit("Say hello");

const [file] = await repo.diff({ from: "master", to: "greeting" });
file?.kind; // "modified"
file?.hunks[0]?.lines.at(-1); // { kind: "added", text: "How are you?", oldLine: null, newLine: 2 }

const [last] = await repo.log({ maxCount: 1 });
last?.subject; // "Say hello"
```

- **The commands you know.** More than 150 commands follow git 2.98, from `clone` to `rebase --interactive`, with its
  options, output and configuration. They pass 99.9 % of the cases of git's own test suite that apply.
- **Typed.** Status, history, diffs, merges and remotes are plain objects, and every failure has a code.
- **In your process.** The library does the work itself, on machines with and without git, and can use worker threads.
- **Everywhere.** The same repositories on disk, in memory and in IndexedDB; SHA-1 and SHA-256; `files` and `reftable`.

## Library

| Area | Methods of `Repo` |
| --- | --- |
| Files | `status` `add` `remove` `move` `restore` `reset` `clean` `listFiles` |
| History | `commit` `log` `walk` `show` `diff` `patch` `apply` `blame` `grep` `describe` `mergeBase` `isAncestor` `reflog` |
| Branches, tags, refs | `switch` `currentBranch` `branches` `createBranch` `deleteBranch` `renameBranch` `setUpstream` `tags` `createTag` `deleteTag` `refs` `updateRef` `deleteRef` `resolve` |
| Combining work | `merge` `rebase` `cherryPick` `revert` `resume` `conflict` `stash` `stashes` `stashApply` `stashDrop` |
| Remotes | `fetch` `pull` `push` `remotes` `addRemote` `removeRemote` |
| Objects | `readObject` `readFile` `listTree` `writeBlob` `writeTree` |
| The rest | `worktrees` `addWorktree` `submodules` `updateSubmodules` `archive` `gc` `fsck` `getConfig` `setConfig` |

Every other git command is available through `run`, in the same process, and `stream` hands on output while it is written:

```ts
const { stdout } = await repo.run(["shortlog", "-sn", "HEAD"]);
stdout; // "     2\tAda\n"
```

`createGit` takes settings: an identity, a login, configuration, progress, threads.

```ts
import { createGit } from "git-typescript";

const git = createGit({
  author: { name: "Release Bot", email: "bot@example.com" },
  config: { "core.autocrlf": false },
  onCredential: ({ url }) => ({ username: "bot", password: process.env.TOKEN! }),
  onProgress: ({ title, done, total }) => console.log(title, done, total),
  threads: 2,
});
const app = await git.clone("https://example.com/team/app.git", "app", { signal: AbortSignal.timeout(60_000) });
```

The [library guide](docs/library.md) has more.

## Browser

```ts
import { createGit } from "git-typescript/browser";

const git = await createGit({
  store: "my-app", // keep files in IndexedDB
  network: { corsProxy: "https://cors.example.com" },
});
const repo = await git.clone("https://github.com/octocat/Hello-World.git", "/hello", { depth: 1 });
git.files.readTextFile("/hello/README"); // "Hello World!\n"
```

The entry uses web standard APIs only, so it suits workers and edge runtimes too. See the
[browser guide](docs/browser.md).

## Command line

```sh
npx -p git-typescript git-ts clone https://github.com/octocat/Hello-World.git
npm install --global git-typescript
git-ts log --oneline --graph
```

`git-ts` takes the same commands, options and configuration as git and shares repositories with it, so you can switch
between the two at any time.

## Server

`httpHandler` serves repositories to any git client. It takes and returns web standard requests and responses:

```ts
import { createServer } from "node:http";
import { createGit, nodeListener } from "git-typescript";

const users = new Map([[`Basic ${btoa("ada:enchantress")}`, "ada"]]);
const handler = createGit().httpHandler({
  root: "/srv/git",
  exportAll: true,
  user: (request) => users.get(request.headers.get("authorization") ?? "") ?? null,
  authorize: ({ user, action }) => action === "fetch" || user === "ada",
  onPush: ({ user, repository, updates }) => console.log(user, repository, updates.map((u) => u.ref)),
});
createServer(nodeListener(handler)).listen(8080);
```

`git-ts daemon` serves the `git://` protocol, and `git-ts http-backend` runs behind web servers that speak CGI. See the
[server guide](docs/server.md).

## Development

[CONTRIBUTING.md](CONTRIBUTING.md) tells how to build and test, and [docs/architecture.md](docs/architecture.md) how the
code is laid out. Tested on Linux with Node.js 22, 24 and 26, and in Chromium.

## License

Apache-2.0
