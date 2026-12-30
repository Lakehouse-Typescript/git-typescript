# Git TypeScript

Read Git history, compare changes and create commits from Node.js or the browser. The same typed API works with repositories on disk, in memory and in IndexedDB. A CLI and an HTTP server are included.

Node.js 22.15+ · [`git-typescript` on npm](https://www.npmjs.com/package/git-typescript) · [Quick start](#quick-start) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Quick start

```sh
npm install git-typescript
```

Save this as `hello.mjs` to commit `hello.txt` on `main` in a temporary repository. The script reads the file back from `HEAD`.

```js
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGit } from 'git-typescript';

const dir = await mkdtemp(join(tmpdir(), 'hello-git-'));
try {
  const git = createGit({ author: { name: 'Ada', email: 'ada@example.org' } });
  const repo = await git.init(dir, { initialBranch: 'main' });
  await writeFile(join(dir, 'hello.txt'), 'Hello!\n');
  await repo.add('hello.txt');
  await repo.commit('Say hello');
  const [last] = await repo.log({ maxCount: 1 });
  console.log(last.subject);
  console.log((await repo.readTextFile('HEAD', 'hello.txt')).trim());
} finally {
  await rm(dir, { recursive: true, force: true });
}
```

Run `node hello.mjs`. You’ll see the commit subject (`Say hello`), then the contents of the committed file (`Hello!`). The script removes the temporary repository on exit.

## Command line

Use `npx git-ts --help` for options and `npx git-ts --version` to check the installed version.

In a Git repository with `git-typescript` installed, run `npx git-ts log -1 --oneline` to read the latest commit. The `git-ts` alias lets you select this implementation alongside a system Git installation.

## Guides

[Clone a repository](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#clone-a-remote-repository) · [Library API](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#library) · [Browser storage](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#browser) · [HTTP server](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#server) · [Contributing](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/CONTRIBUTING.md)
