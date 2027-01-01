# Git library, CLI and server examples

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

- [Clone a remote repository](#clone-a-remote-repository)
- [Library](#library)
- [Browser](#browser)
- [Command line](#command-line)
- [Server](#server)
- [Page first-parent history](#page-first-parent-history)
- [Handle errors](#handle-errors)
- [Development](#development)

## Clone a remote repository

This example uses GitHub and creates a local `hello` folder. Run it from
a directory where that name is available, with a Git author configured.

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

## Library

| Area | Methods of `Repo` |
| --- | --- |
| Files | `status` `add` `remove` `move` `restore` `reset` `clean` `listFiles` |
| History | `commit` `log` `walk` `show` `diff` `patch` `patchBytes` `apply` `blame` `grep` `describe` `mergeBase` `isAncestor` `reflog` |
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

await using git = createGit({
  author: { name: "Release Bot", email: "bot@example.com" },
  config: { "core.autocrlf": false },
  onCredential: ({ url }) => ({ username: "bot", password: process.env.TOKEN! }),
  onProgress: ({ title, done, total }) => console.log(title, done, total),
  threads: 2,
});
const app = await git.clone("https://example.com/team/app.git", "app", { signal: AbortSignal.timeout(60_000) });
```

The owner of `createGit({ threads: 2 })` manages its worker pool. Scoped
`await using` closes it when the block ends, including a failed clone. In
JavaScript, call `await git.close()` in `finally`. Derived clients share the
pool, so finish their operations before closing the owner.

The [library guide](library.md) has more.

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
[browser guide](browser.md).

## Command line

The package installs `git`, `git-ts` and `git-typescript`. In npm scripts, the local
`git` command takes precedence over the system installation.

Install the CLI, then inspect the working tree and most recent commit in an existing repository.

```sh
npm install --global git-typescript
git status --short
git log -1 --oneline
```

When several Git installations share your PATH, use `git-ts status` or
`git-typescript status` to select this implementation explicitly.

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

`git daemon` serves the `git://` protocol, and `git http-backend` runs behind web servers that speak CGI. See the
[server guide](server.md).

## Page first-parent history

```js
async function* history(repo, revision = "HEAD") {
  while (revision) {
    const page = await repo.log({ revisions: revision, firstParent: true, maxCount: 50 });
    yield* page;
    revision = page.at(-1)?.parents[0];
  }
}
```

The first parent of the last commit is the next inclusive cursor. It pins
the remaining walk even if the branch advances. `maxCount: 0` returns an
empty list. For a full merge graph, pin the starting commit and page with
`skip` and `maxCount` so both sides of a merge remain in the walk.

## Handle errors

Import `GitError` and `isGitError` from `git-typescript` or
`git-typescript/errors`. Use `isGitError(error, 'REF_NOT_FOUND')` to narrow a
caught value and its `code` in TypeScript. The guard checks the error class
and the exact code.

## Development

[CONTRIBUTING.md](../CONTRIBUTING.md) tells how to build and test, and [docs/architecture.md](architecture.md) how the
code is laid out. Tested on Linux with Node.js 22, 24 and 26, and in Chromium.

### Replay Git commands in memory

The in-memory suite runs the command transcripts against a fresh virtual
filesystem. Use it to compare output, exit status and repository state for
operations such as stash and worktree changes.

```sh
npm run build
node --test test/memory.test.mjs
```
