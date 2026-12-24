# Changelog

## 0.1.0

First release.

- `git-ts`, a command line that follows git 2.98.
- A typed library: `open`, `init`, `clone` and a `Repo` class with status, history, diffs, merges, remotes and objects.
- Failures with a stable `code`, such as `NOTHING_TO_COMMIT`, `WOULD_OVERWRITE` or `HOOK_REJECTED`.
- Calls that can be made side by side, histories and output as streams, and paths that stand for themselves.
- `threads` runs git's work in worker threads, and `signal` calls off whatever waits for a network or a program.
- A browser entry with files in memory, IndexedDB storage and HTTP through `fetch`.
- A server for fetch and push over HTTP that takes and returns web standard requests and responses, with access per repository and a notice of every push.
- SHA-1 and SHA-256 repositories, `files` and `reftable` refs, protocol versions 0, 1 and 2.
- Guides for the library, the browser and the server.
