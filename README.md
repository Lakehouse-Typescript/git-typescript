# Git TypeScript — Git library for Node.js and browsers

Create commits, inspect diffs and read repository history through a typed Git API. Store repositories on disk, in memory or in IndexedDB. The package also includes a CLI and an HTTP server.

Node.js 22.15+ · [`git-typescript` on npm](https://www.npmjs.com/package/git-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Quick start

```sh
npm install git-typescript
```

Save this as `hello.mjs`. It creates a temporary repository, commits a file on `main` and reads it back from `HEAD`.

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

Run `node hello.mjs`. You’ll see `Say hello` followed by `Hello!`. The example removes the temporary repository on exit.

## Guides

[Clone a repository](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#clone-a-remote-repository) · [Library API](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#library) · [Browser storage](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#browser) · [HTTP server](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/docs/recipes.md#server) · [Contributing](https://github.com/Lakehouse-Typescript/git-typescript/blob/main/CONTRIBUTING.md)
