# Contributing

```sh
npm install
npm run typecheck
npm test
```

You need Node.js 22.15 or later. `npm test` builds `dist/` and runs `test/*.test.mjs` in about half a minute. To work on
one thing, build once with `npm run build` and run its file: `node --test test/http.test.mjs`.

[docs/architecture.md](docs/architecture.md) shows where things are.

## Transcripts

Most behavior is tested by transcripts: Markdown files in `test/transcripts/` whose indented lines are commands and what
they print. Everything in them was recorded from git itself.

```
    $ git switch -c topic
    Switched to a new branch 'topic'
    $ git switch nope
    fatal: invalid reference: nope
    [128]
```

First comes the output, then the messages, then the status in brackets unless it is 0. Each transcript is replayed three
times: on disk, on disk with a reftable, and in memory with nothing from Node.js.

To add a case, write the commands and let git fill in the rest:

```sh
GIT_BINARY=$(which git) node test/transcripts.mjs --record refs
TRANSCRIPT=refs node --test test/disk.test.mjs
```

Record with git 2.98, the version whose behavior this package follows. A small shell in `test/shell.mjs` runs the
commands, so a transcript is the same on every machine; it knows pipes, `&&`, redirections, here-documents and common
tools such as `echo`, `cat`, `sed` and `sort`.

## Other tests

Run `npm run test:parity` to compare `ls-files` with your installed Git on a shared index and worktree.
It checks output bytes and exit codes across flag and pathspec combinations. Set `GIT_BINARY` to choose a reference executable.
The comparison runs separately from the default suite.

- `test/random.test.mjs` makes up files, histories and packs, and checks what has to hold for all of them.
  `SEED=7 ROUNDS=200` looks at other ones, and a failure names its seed.
- `test/docs.test.mjs` type-checks and runs the examples in the README and in `docs/`. A value in a comment behind an
  expression, as in `status.clean; // true`, is compared with the result.
- `GIT_BINARY=/usr/bin/git npm test` lets an installed git answer, which checks the tests themselves.
- `THREADS=2 npm test` does the work in worker threads.
- `node test/browser.mjs` runs the browser entry in Chromium. It needs Playwright.

## Code

- `src/` is synchronous and platform-free, apart from the network. `node:` modules are imported in `src/platform/node*.ts`,
  `src/platform/builtins.ts`, `src/cli/node.ts` and `src/index.ts`.
- Paths, ref names and messages are [byte strings](docs/architecture.md#byte-strings) inside, and content is
  `Uint8Array`.
- Keep the package dependency-free at runtime. Development dependencies have lower bounds.
- Commits follow `feat:`, `fix:`, `perf:` and `chore:`, with a body that says why, what and how.
