# Architecture

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

```
library (src/api)      command line (src/cli)      server (src/server)
            \                  |                  /
                   commands (src/commands)
                               |
   revisions, diffs, merges, transport, work tree, index, refs, objects
                               |
                   platform (src/platform)
```

The library and CLI share command implementations. For example, `repo.log()` runs `git log` with a
specific output format and parses the result. Low-level operations such as `readObject` and
`resolve` access objects and names directly.

## Where things are

| Folder | What it does |
| --- | --- |
| `src/api` | `Git`, `Repo`, the typed results, and running a command as a task, here or in a thread |
| `src/cli` | Parsing the command line, options, aliases, the pager, and the registry that loads commands when they are used |
| `src/commands` | One file per command: options in, calls to the folders below, text out |
| `src/objects`, `src/packs`, `src/bitmap`, `src/commit-graph` | The object database, packs and their indexes |
| `src/refs` | Branches, tags and reflogs, with the `files` and `reftable` backends |
| `src/index` | The index with all its extensions |
| `src/worktree` | Files on disk: status, ignore rules, attributes, filters, checkout, sparse checkout |
| `src/revision` | Names of commits, walking history, formats |
| `src/diff`, `src/merge`, `src/apply` | Comparing, merging and patching |
| `src/commit`, `src/sequencer`, `src/stash` | Making commits; rebase, cherry-pick and revert |
| `src/transport`, `src/http`, `src/remotes`, `src/server` | Talking to other repositories, from both sides |
| `src/platform` | Files, processes, network, compression and hashes for Node.js and for web runtimes |
| `src/util` | Bytes, dates, quoting, errors, messages |

## Ideas that run through the code

### Synchronous inside

Local git work is thousands of small file operations, and awaiting each one costs more than the work. So the core is
synchronous, and network code is asynchronous. The library returns promises everywhere, and `threads` moves the
synchronous part to worker threads.

### Byte strings

Git's paths, names and messages are bytes in any encoding. Inside, they are `BStr`: JavaScript strings in which each
character stands for one byte. They sort the way git sorts, survive every encoding, and are as fast as ordinary strings.
`fromText` and `toText` convert at the edges, and content is `Uint8Array`.

### Context and platform

A `Context` is one invocation: environment, directory, input, output, messages and what to tidy up at the end. A
`Platform` is what surrounds it: a file system, processes, a network, a clock. Everything gets there through the context,
which is why the same code runs on a disk, in memory, in a page and in a test.

A command can run another one with `runGit`, as a child process would, in the same process.

<a id="failures"></a>

### Report command errors

`fatal(message, code)` ends a command the way Git does, with `fatal: message` and status 128. For a custom message,
use `ctx.error(message, code)` or `ctx.because(code)`. The library exposes the supplied code as `GitCommandError.code`.

### Changing files safely

Files that others read are written under a temporary or lock name and moved into place. `ctx.onExit` registers what has
to be undone when a command fails, is called off or gets a signal. New objects of one command wait beside the database
until it succeeds, see `Repository.newObjects`.

## Building

`scripts/build.mjs` compiles `src/` to modules in `dist/`, for the library and the browser entry, with the type
declarations that these two lead to. Anything marked `@internal` stays out of them. The script also bundles the command line into pieces that load quickly: the common ones together, and one for each other command.
`libexec/` has the programs that hooks and other gits find when they look for git's own.

## Testing

[CONTRIBUTING.md](../CONTRIBUTING.md) describes the tests. Behavior comes from recordings of git, and what can be checked
for every input is checked on random ones.
