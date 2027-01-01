# Library

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

Follow the [quick start](../README.md#quick-start) to build the library and run your first commit.

The library has two classes. A `Git` holds settings, and opens, creates and clones repositories. A `Repo` is one
repository, with a method for each everyday task and `run` for every other command. Everything returns promises and plain
typed objects.

- [Open a repository](#open-a-repository)
- [Files and commits](#files-and-commits)
- [Paths](#paths)
- [History](#history)
- [Differences](#differences)
- [Branches and tags](#branches-and-tags)
- [Merging, rebasing and conflicts](#merging-rebasing-and-conflicts)
- [Remotes](#remotes)
- [Logins](#logins)
- [Progress, and calling work off](#progress-and-calling-work-off)
- [Calls side by side](#calls-side-by-side)
- [Threads](#threads)
- [Handle command errors](#handle-command-errors)
- [Objects and refs](#objects-and-refs)
- [Any git command](#any-git-command)

## Open a repository

`open`, `init` and `clone` work with the directory and environment of the process, and take settings along with their own
options:

```ts
import { clone, init, open } from "git-typescript";

const mine = await init("notes", { initialBranch: "main" });
const theirs = await clone("https://example.com/team/app.git", "app", { depth: 1 });
const again = await open("app/src"); // any directory in it will do

again.workTree === theirs.workTree; // true
mine.objectFormat; // "sha1"
```

`createGit` keeps the settings for several repositories in a `Git`:

```ts
import { createGit } from "git-typescript";

const git = createGit({
  cwd: "/tmp",                                                // where relative paths start
  author: { name: "Release Bot", email: "bot@example.com" },  // for new commits
  config: { "core.autocrlf": false },                         // like git -c
  env: { GIT_SSH_COMMAND: "ssh -i ~/.ssh/deploy" },           // on top of the environment of the process
});
const elsewhere = git.with({ cwd: "/srv" }); // the same with some of it changed

elsewhere.options.author?.name; // "Release Bot"
```

Each `Git` keeps its settings to itself, so one process can work for many users at the same time. `author` wins over
`user.name` and over `GIT_AUTHOR_NAME` in the environment of the process.

## Files and commits

```ts
import { writeFile } from "node:fs/promises";
import { init } from "git-typescript";

const repo = await init("project", { initialBranch: "main" });
await writeFile("project/a.txt", "one\n");
await writeFile("project/b.txt", "two\n");

let status = await repo.status();
status.untracked; // ["a.txt", "b.txt"]

await repo.add("a.txt"); // a path, several, or nothing for everything
status = await repo.status();
status.entries[0]?.staged; // "added"

const first = await repo.commit("Add a");
first.subject; // "Add a"

await repo.add();
await repo.commit({
  message: "Add b\n\nIt goes with a.",
  author: { name: "Grace", email: "grace@example.com", date: new Date("2024-05-01T12:00:00Z") },
  trailers: { "Reviewed-by": "Ada <ada@example.com>" },
});
```

`commit` takes the message, and `amend` keeps the last one unless there is another. Hooks run as they do in git.

A `status` entry has both sides of a file: `staged` is the change between `HEAD` and the index, and `unstaged` the one
between the index and the file.

```ts
await writeFile("project/a.txt", "one\nmore\n");
await repo.commit({ message: "More", all: true }); // stage what changed in tracked files first
await repo.commit({ message: "Even more", amend: true });

await repo.move("b.txt", "c.txt");
await repo.restore(".", { staged: true, workTree: true, source: "HEAD" });
await repo.reset("HEAD~1", "hard");
(await repo.listFiles()).join(" "); // "a.txt b.txt"
```

## Paths

Paths start from the directory that the repository was opened in, or are absolute. A path stands for the file or
directory of that name, whatever characters are in it. An object with `pathspec` is a pattern as on the command line:

```ts
import { mkdir, writeFile } from "node:fs/promises";
import { init } from "git-typescript";

const repo = await init("site", { initialBranch: "main" });
await mkdir("site/pages");
await writeFile("site/pages/[id].tsx", "");
await writeFile("site/pages/index.tsx", "");
await writeFile("site/notes.md", "");

await repo.add("pages/[id].tsx");
await repo.listFiles(); // ["pages/[id].tsx"]

await repo.add([{ pathspec: "*.tsx" }, { pathspec: ":(exclude)vendor" }]);
await repo.listFiles(); // ["pages/[id].tsx", "pages/index.tsx"]
```

Omit an optional path list to use the command's default scope. Supply one or more nonempty names or patterns
to select files. Empty lists, empty names and NUL bytes reject with `INVALID_ARGUMENT` before any files change.
Queued changes keep the paths you supplied, even if you reuse the array.

Typed methods choose matching rules per path, independently of the shell's `GIT_*_PATHSPECS` settings.
Use `{ pathspec: ":(icase)readme.md" }` for a case-insensitive match. `run` and `stream` honor the shell settings.

Names of branches, remotes and revisions may come from users: the typed methods take a value for nothing but a value, and
answer one that starts with a dash with `INVALID_ARGUMENT`.

An explicit empty revision list also rejects with `INVALID_ARGUMENT` in `log`, `walk`, `merge`, `cherryPick` and
`revert`. For example, `repo.merge([])` leaves the branch and files alone even when an upstream is configured.

## History

```ts
import { clone } from "git-typescript";

const repo = await clone("https://example.com/team/app.git", "app");

const commits = await repo.log({ maxCount: 20, paths: ["src"], since: "2 years ago" });
for (const c of commits) console.log(c.oid.slice(0, 7), c.author.date.toISOString(), c.subject);

const [release] = await repo.log({ revisions: "v1.0", maxCount: 1 });
release?.subject; // "Initial commit"
```

`log` and `walk` take `skip` and `maxCount` as whole numbers from 0 to 2,147,483,647. A page with
`maxCount: 0` is empty. Both methods return UTF-8 text and accept an abort signal.

Use `maxCountOldest` in place of pagination to select the oldest matching commits.
For example, `await repo.log({ paths: ["src"], maxCountOldest: 3, reverse: true })`
returns the first three changes to `src` in chronological order. The walk examines the
matching history and keeps a rolling window of the requested size.

`walk` captures your options when called and resolves revision names on the first read. Use a commit ID
to pin the starting point. Leaving the loop stops the walk.

```ts
for await (const c of repo.walk({ revisions: ["main", "^origin/main"], signal: AbortSignal.timeout(30_000) })) {
  if (c.parents.length > 1) break;
}

const lines = await repo.blame("README");
lines[0]?.summary; // "Initial commit"

const hits = await repo.grep("console", { paths: ["src"] });
hits.map((h) => `${h.path}:${h.line}`); // ["src/index.ts:1"]

await repo.describe(); // "v1.0"
await repo.describe("HEAD", { match: "v*", abbrev: 0 }); // "v1.0", or null without such a tag
await repo.mergeBase("HEAD", "origin/main"); // the id of a commit, or null
```

## Differences

`diff` returns structured changes. `patch` returns UTF-8 text and `patchBytes` returns the exact patch as a `Uint8Array`.
All three take the same options. Select paths from the directory you opened. Results and patches use
repository-relative names so you can reapply the patch with any `diff.relative` setting.

| Request | Compares |
| --- | --- |
| `{}` | the index with the files |
| `{ staged: true }` | `HEAD` with the index |
| `{ from: "HEAD" }` | a commit with the files |
| `{ from: "main", to: "topic" }` | two commits |

```ts
import { writeFile } from "node:fs/promises";
import { clone } from "git-typescript";

const repo = await clone("https://github.com/octocat/Hello-World.git", "hello");
await writeFile("hello/README", "Hello World!\nHow are you?\n");

const [file] = await repo.diff();
file?.kind; // "modified"
file?.added; // 1
file?.hunks[0]?.lines.at(-1); // { kind: "added", text: "How are you?", oldLine: null, newLine: 2 }

const patch = await repo.patchBytes();
await repo.restore("README");
await repo.apply(patch, { index: true });
(await repo.status()).entries[0]?.staged; // "modified"
```

Use `patchBytes()` to preserve the original encoding when saving or reapplying changes. Git text
hunks can include raw bytes such as Latin-1 é. The text form, `patch()`, requires UTF-8 and
raises `INVALID_ENCODING` for other byte sequences. `apply()` accepts either form and copies byte
inputs before queuing the change.

Modes are numbers as in the index, such as `0o100644` for a file and `0o100755` for a program.

## Branches and tags

```ts
import { clone } from "git-typescript";

const repo = await clone("https://example.com/team/app.git", "app");

await repo.switch("topic", { create: true });
await repo.commit({ message: "Try something", allowEmpty: true });
await repo.currentBranch(); // "topic"

const [main, topic] = await repo.branches();
main?.upstream; // "origin/main"
topic?.current; // true

await repo.createTag("v1.1", { message: "Second release" });
(await repo.tags()).map((t) => t.name); // ["v1.0", "v1.1"]

await repo.switch("main");
await repo.deleteBranch("topic", { force: true });
```

## Merging, rebasing and conflicts

`merge`, `rebase`, `cherryPick`, `revert`, `pull` and `stashApply` tell how they ended. Conflicts are one of the
answers. The files then have conflict markers, and `resume` goes on once they are resolved.

```ts
import { writeFile } from "node:fs/promises";
import { init } from "git-typescript";

const repo = await init("project", { initialBranch: "main" });
await writeFile("project/greeting", "Hello\n");
await repo.add();
await repo.commit("Start");
await repo.switch("french", { create: true });
await writeFile("project/greeting", "Bonjour\n");
await repo.commit({ message: "French", all: true });
await repo.switch("main");
await writeFile("project/greeting", "Hi\n");
await repo.commit({ message: "Short", all: true });

const merged = await repo.merge("french");
merged.status; // "conflicts"
merged.conflicts; // ["greeting"]

const sides = await repo.conflict("greeting"); // base, ours and theirs, each with its id, mode and bytes
new TextDecoder().decode(sides?.theirs?.data); // "Bonjour\n"

await writeFile("project/greeting", "Hi, bonjour\n");
await repo.add("greeting");
const done = await repo.resume("merge"); // or resume("merge", "abort") to go back
done.status; // "done"

(await repo.show()).parents.length; // 2
```

`rebase`, `cherryPick` and `revert` work the same way, and `resume` can also `"skip"` a commit:

```ts
const picked = await repo.cherryPick("french", { recordOrigin: true });
if (picked.status === "conflicts") await repo.resume("cherry-pick", "abort");

await writeFile("project/greeting", "Later\n");
const entry = await repo.stash({ message: "for later" }); // null when there is nothing to put aside
entry?.message; // "On main: for later"
await repo.stashApply(0, { drop: true });
```

One thing at a time: something new that starts while a merge or rebase waits for you rejects with `IN_PROGRESS`.

## Remotes

`fetch` and `push` return what happened to each ref:

```ts
import { clone } from "git-typescript";

const repo = await clone("https://example.com/team/app.git", "app");
await repo.commit({ message: "Work", allowEmpty: true });

const [sent] = await repo.push();
sent?.status; // "updated"
sent?.to; // "refs/heads/main"

for (const u of await repo.fetch({ prune: true })) console.log(u.from, "->", u.to, u.status);
await repo.pull({ rebase: true });
await repo.addRemote("fork", "https://github.com/octocat/Hello-World.git");
(await repo.remotes()).map((r) => r.name); // ["fork", "origin"]
```

Omit `refspecs` to use the configured defaults for `fetch` and `push`. An empty list, an empty refspec or an empty
remote name rejects with `INVALID_ARGUMENT` before contacting a remote. Use `fetch({ all: true })` on its own
or choose a remote and refspecs. A queued fetch uses the refspecs supplied at the time of the call.

When a ref is turned down, both reject with a `RefsRejectedError`. Its `updates` say what became of every ref, with a
`reason` for those that are `"rejected"`, and its message includes what the server had to say.

```ts
import { clone, RefsRejectedError } from "git-typescript";

const repo = await clone("https://example.com/team/app.git", "app");
await repo.commit({ message: "Start over", amend: true });
try {
  await repo.push();
} catch (e) {
  if (!(e instanceof RefsRejectedError)) throw e;
  e.updates[0]?.reason; // such as "fetch first"
}
```

URLs can be `https://`, `http://`, `ssh://`, `user@host:path`, `git://`, `file://` or a path. SSH uses the `ssh` program
and its configuration.

Partial and shallow clones save time on large repositories. Set `depth` to a positive whole number in
`clone` or `fetch` to limit history. A partial clone retrieves objects as you need them.

```ts
import { clone } from "git-typescript";

const repo = await clone("https://github.com/octocat/Hello-World.git", "hello", { filter: "blob:none", singleBranch: true });
await repo.readTextFile("HEAD", "README"); // "Hello World!\n"
```

## Logins

`onCredential` is asked when a server wants a login. Return `null` to go on to the credential helpers in the
configuration.

```ts
import { createGit } from "git-typescript";

const git = createGit({
  onCredential: ({ url, rejected }) => {
    if (rejected) return null; // the server turned down the last answer
    return new URL(url).host === "github.com" ? { username: "x-access-token", password: process.env.TOKEN! } : null;
  },
});
```

## Progress, and calling work off

```ts
import { createGit } from "git-typescript";

const git = createGit({
  onProgress: ({ title, done, total, remote }) => {
    console.log(`${remote ? "remote: " : ""}${title}: ${total ? `${done}/${total}` : done}`);
  },
  onRemoteMessage: (line) => console.log("remote:", line), // what the server and its hooks say
});
const repo = await git.clone("https://github.com/octocat/Hello-World.git", "hello", { signal: AbortSignal.timeout(60_000) });
```

Pass a `signal` to `clone`, `fetch`, `pull`, `push`, `commit`, `merge`, `rebase`, `cherryPick`, `revert`, `resume`,
`gc`, `log`, `walk`, `run` or `stream`. Aborting stops the work and cleans up temporary files. The promise or
next read rejects with the signal's reason, including when a walk has buffered more commits.

## Calls side by side

The methods of a `Repo` can be called at the same time. Those that change the repository follow each other in the order
of the calls, those that exchange something with a remote do so among themselves, and reading goes on all the while:

```ts
import { clone } from "git-typescript";

const repo = await clone("https://example.com/team/app.git", "app");
await Promise.all([
  repo.fetch(),
  repo.commit({ message: "One", allowEmpty: true }),
  repo.commit({ message: "Two", allowEmpty: true }),
  repo.status(),
]);
(await repo.log({ maxCount: 2 })).map((c) => c.subject); // ["Two", "One"]
```

Queued operations keep the message, merge options and abort signal supplied with each call. You can reuse the
options object. To cancel a pending call, abort its original signal.

`run` and `stream` start at once and keep the arguments and input bytes supplied at call time.
You can reuse the input buffer immediately. `run` also keeps its own copy of the accepted exit codes.

## Threads

Long work makes room for other work of your program every few milliseconds. With `threads` it happens in worker threads,
and uses the other processors too:

```ts
import { createGit } from "git-typescript";

const git = createGit({ threads: 2 });
const repo = await git.clone("https://github.com/octocat/Hello-World.git", "hello");
await Promise.all([repo.log(), repo.status(), repo.fsck()]);
await git.close();
```

Threads start when there is work and end after ten idle seconds. An idle one lets the program end, and `close` ends
them right away.

<a id="failures"></a>

## Handle command errors

Catch `GitError` to inspect a stable `code`, Git’s own `message` and the command’s `exitCode`.
For command errors, `GitCommandError` also provides `args` and a `result` containing the full output.

```ts
import { GitError, init } from "git-typescript";

const repo = await init("project");
try {
  await repo.commit("Nothing yet");
} catch (e) {
  if (!(e instanceof GitError) || e.code !== "NOTHING_TO_COMMIT") throw e;
}
```

| Code | Meaning and next step |
| --- | --- |
| `NOT_A_REPOSITORY` | Point the operation at a Git repository on disk or at a repository URL. |
| `UNSAFE_REPOSITORY` | Check ownership and review `safe.directory` for repositories you trust. |
| `NOT_FOUND` | Verify the file path, remote, work tree or hosted repository name. |
| `REVISION_NOT_FOUND`, `REVISION_AMBIGUOUS` | Use a revision that resolves to exactly one commit. |
| `REF_NOT_FOUND`, `REF_INVALID` | Check that the branch or tag exists and its name follows Git ref rules. |
| `REF_CONFLICT` | Read the current ref and compare it with the value you expected before retrying. |
| `ALREADY_EXISTS` | There is a branch, tag, remote or directory of that name. |
| `NOTHING_TO_COMMIT` | Everything is committed. |
| `IDENTITY_MISSING` | Supply a name and email through `author` or set `user.name` and `user.email`. |
| `PATH_IGNORED` | Review the ignore rule. Use `force` to add the file intentionally. |
| `WOULD_OVERWRITE` | Commit or stash local changes to preserve them before continuing. |
| `MERGE_CONFLICT` | Resolve the conflicting files and stage the results. |
| `MERGE_FAILED` | Choose a merge strategy that fits the histories. A fast-forward requires a direct descendant. |
| `IN_PROGRESS` | Complete or abort the active merge, rebase, cherry-pick or revert first. |
| `NOT_IN_PROGRESS` | Start the operation before requesting continuation or cancellation. |
| `PATCH_REJECTED` | Check the target files and context lines against the patch. |
| `INVALID_ENCODING` | Preserve the patch’s original bytes with `patchBytes()`. |
| `NOT_MERGED` | The branch contains unique commits. Merge or preserve them before deletion. |
| `IN_USE` | The branch is checked out in a work tree. |
| `HOOK_REJECTED` | Review the hook output and address the reported checks. |
| `LOCKED` | Another process is changing the same file. |
| `AUTH_REQUIRED` | Authenticate with the server or renew the current credentials. |
| `PUSH_REJECTED` | Review the server’s explanation for the rejected ref. |
| `NO_UPSTREAM`, `NO_REMOTE` | Configure the remote with `addRemote` and the tracking branch with `setUpstream`. |
| `REMOTE_ERROR`, `PROTOCOL_ERROR` | Check connectivity and confirm that the endpoint speaks the expected Git protocol. |
| `OBJECT_NOT_FOUND`, `OBJECT_CORRUPT`, `OBJECT_TYPE_MISMATCH` | Verify the object ID, integrity and expected type. |
| `INDEX_CORRUPT`, `INDEX_CONFLICT` | Check index integrity and resolve conflicting entries. |
| `CONFIG_INVALID`, `CONFIG_NOT_FOUND` | Verify the configuration path and setting values. |
| `USAGE`, `INVALID_ARGUMENT` | Check the command’s arguments and options against its usage text. |
| `ABORTED` | The operation stopped early. For a commit, check that the message contains text. |
| `UNSUPPORTED` | Choose a runtime with the required capability. For example, use Node.js to start programs. |
| `FATAL` | Read the message for details specific to the operation. |

## Objects and refs

```ts
import { clone } from "git-typescript";

const repo = await clone("https://example.com/team/app.git", "app");

const readme = await repo.readFile("HEAD", "README"); // bytes; readTextFile for text
const tree = await repo.listTree("HEAD", { recursive: true, sizes: true });
tree.map((e) => [e.path, e.size]); // [["README", 13], ["src/index.ts", 22]]

// A commit without touching a file.
const blob = await repo.writeBlob("Good morning\n");
const next = await repo.writeTree([{ path: "README", oid: blob }]);
const { stdout } = await repo.run(["commit-tree", next, "-p", "HEAD", "-m", "Morning"]);
const before = await repo.resolve("HEAD");
await repo.updateRef("refs/heads/morning", stdout.trim(), { message: "new branch" });

await repo.readTextFile("morning", "README"); // "Good morning\n"
```

`readFile`, `readTextFile` and the `path` option of `listTree` resolve names from the directory you opened.
By default, `listTree` lists the root of the revision. Use `readFile("", "2:notes")` for the staged
file named `2:notes` and `readObject(":2:notes")` for stage 2 of a conflict in `notes`.

Read a directory of regular files in one pass with
`await repo.readTreeFiles("HEAD", { path: "charts/sales", maxFiles: 500, maxBytes: 8_000_000 })`.
The map contains independent byte arrays keyed by names such as `Chart.yaml` and
`templates/service.yaml`. The call resolves the revision once and counts every file toward both
optional limits. Omit `path` for the root. Use `listTree` for symlink and submodule metadata.

Use `updateRef(name, oid, { expected: null })` to create a ref. For an existing ref, pass its current ID as
`expected` to update it only while it still points there. `deleteRef(name, expected)` checks the same condition
before deletion. Use a nonzero object ID or a revision for each value. An empty string or an all-zero ID
rejects with `INVALID_ARGUMENT`.

`submodules()` reports each path relative to the directory you opened. The `recorded` field holds the commit
from the superproject's index, even when the checkout points elsewhere. A conflicted entry has an all-zero
ID until you stage the resolution.

## Any git command

`run` takes the arguments of any git command and works in the same process:

```ts
import { init } from "git-typescript";

const repo = await init("project");
await repo.commit({ message: "Start", allowEmpty: true });

const { stdout } = await repo.run(["log", "-1", "--format=%s"]);
stdout; // "Start\n"

const check = await repo.run(["check-ignore", "a.log"], { accept: [0, 1] });
check.exitCode; // 1

const { stdoutBytes } = await repo.run(["hash-object", "-w", "--stdin"], { stdin: new Uint8Array([0, 1, 2]) });
stdoutBytes.length; // 41
```

`stream` hands on output while it is written, for archives, big files and long lists:

```ts
const archive = new Response(repo.stream(["archive", "--format=tar", "HEAD"])); // an answer of a web server
(await archive.arrayBuffer()).byteLength; // 10240
```

`accept` lists the statuses to treat as successful results, and `"any"` accepts all of them. A result has `code` as
well, the same as on errors.
