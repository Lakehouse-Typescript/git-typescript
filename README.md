# git-typescript

Git in TypeScript: a typed library, a `git-ts` command line and a server. It runs in Node.js and in the browser, reads and
writes ordinary git repositories, and has no runtime dependencies.

```sh
npm install git-typescript
```

## Library

```ts
import { clone, open } from "git-typescript";

const repo = await clone("https://github.com/octocat/Hello-World.git", "hello");

await repo.switch("greeting", { create: true });
// ...edit some files...
await repo.add();
const commit = await repo.commit("Say hello");
await repo.push({ remote: "origin", refspecs: ["greeting"], setUpstream: true });

const status = await repo.status(); // { branch: "greeting", ahead: 0, entries: [], ... }
for (const c of await repo.log({ maxCount: 10, paths: ["README"] })) {
  console.log(c.oid.slice(0, 7), c.author.name, c.subject);
}
```

Results are plain typed objects:

```ts
const [file] = await repo.diff({ from: "main", to: "greeting" });
file.kind;             // "modified"
file.hunks[0].lines;   // [{ kind: "added", text: "...", newLine: 3, oldLine: null }, ...]

const outcome = await repo.merge("feature");
if (outcome.status === "conflicts") console.log(outcome.conflicts);
```

| Area | Methods |
| --- | --- |
| Files | `status` `add` `remove` `move` `restore` `reset` `clean` `listFiles` |
| History | `commit` `log` `walk` `show` `diff` `patch` `apply` `blame` `grep` `describe` `mergeBase` `isAncestor` `reflog` |
| Branches, tags, refs | `switch` `branches` `createBranch` `deleteBranch` `renameBranch` `setUpstream` `tags` `createTag` `refs` `updateRef` `resolve` |
| Combining work | `merge` `rebase` `cherryPick` `revert` `resume` `stash` `stashes` `stashApply` |
| Remotes | `clone` `fetch` `pull` `push` `remotes` `addRemote` `lsRemote` |
| Objects | `readObject` `readFile` `listTree` `writeBlob` `writeTree` |
| The rest | `worktrees` `submodules` `archive` `gc` `fsck` `getConfig` `setConfig` |

Every git command is available through `run`, in the same process:

```ts
const { stdout } = await repo.run(["shortlog", "-sn", "HEAD"]);
```

A failed call rejects with a `GitCommandError` that carries `exitCode`, `code` and what the command printed.

### Settings

```ts
import { createGit } from "git-typescript";

const git = createGit({
  cwd: "/srv/checkouts",
  author: { name: "Release Bot", email: "bot@example.com" },
  config: { "core.autocrlf": false },
  onCredential: ({ url }) => ({ username: "bot", password: process.env.TOKEN! }),
  onProgress: ({ title, done, total }) => console.log(title, done, total),
});
const repo = await git.open("project");
```

Each `Git` keeps its own settings, so one process can work for many users side by side.

## Browser

```ts
import { createGit } from "git-typescript/browser";

const git = await createGit({
  store: "my-app",                                  // keep files in IndexedDB
  network: { corsProxy: "https://cors.example.com" },
});
const repo = await git.clone("https://github.com/octocat/Hello-World.git", "/hello", { depth: 1 });
new TextDecoder().decode(git.files.readFile("/hello/README"));
```

The same `Repo` class works on an in-memory POSIX file system. It suits workers and edge runtimes too: the entry uses only
web standard APIs.

## Command line

```sh
npx git-ts clone https://github.com/octocat/Hello-World.git
npx git-ts log --oneline --graph
```

`git-ts` takes the same commands, options and configuration as git 2.98 and shares repositories with it, so you can switch
between the two at any time.

## Server

`httpHandler` serves repositories to any git client. It takes and returns web standard requests and responses:

```ts
import { createServer } from "node:http";
import { createGit, nodeListener } from "git-typescript";

const handler = createGit().httpHandler({
  root: "/srv/git",
  exportAll: true,
  user: (request) => whoIs(request.headers.get("authorization")), // null for guests, who may only fetch
});
createServer(nodeListener(handler)).listen(8080);
```

`git-ts daemon` serves the `git://` protocol, and `git-ts http-backend` runs behind web servers that speak CGI.

## Development

```sh
npm install
npm test
```

`npm test` builds the package and runs the tests in `test/`. Set `GIT_BINARY=/usr/bin/git` to have an installed git answer
the same tests. `node test/browser.mjs` runs the browser entry in Chromium.

## License

Apache-2.0
