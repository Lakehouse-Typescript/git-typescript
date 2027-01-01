# Server

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Over HTTP](#over-http) · [Users](#users) · [Access](#access) · [Pushes](#pushes) · [In other runtimes and frameworks](#in-other-runtimes-and-frameworks) · [On the command line](#on-the-command-line)

A server for `git clone`, `git fetch` and `git push`, in three forms: a handler for web requests, a daemon for the
`git://` protocol, and a CGI program.

## Over HTTP

`httpHandler` makes a function from a web standard `Request` to a `Response`:

```ts
import { createServer } from "node:http";
import { createGit, nodeListener } from "git-typescript";

const git = createGit({ threads: 4 });
await git.init("repositories/app.git", { bare: true });

const handler = git.httpHandler({ root: "repositories", prefix: "/git", exportAll: true });
createServer(nodeListener(handler)).listen(8080);
```

```sh
git clone http://localhost:8080/git/app.git
```

| Option | Meaning |
| --- | --- |
| `root` | The directory with the repositories. |
| `prefix` | The part of the URL before the path of a repository, such as `/git`. |
| `exportAll` | Serve every repository below `root`. By default a repository is served once it has a file `git-daemon-export-ok`. |
| `user` | Says who sends a request; see [Users](#users). |
| `authorize` | Decides who may fetch and push where; see [Access](#access). |
| `onPush` | Is told about every push; see [Pushes](#pushes). |
| `log` | Gets what a server writes to its log. |

Clients speak protocol version 0, 1 or 2. Shallow and partial clones, `git archive --remote` and the settings below
`uploadpack.*`, `receive.*` and `http.*` work as they do in git.

With `threads`, requests are answered in worker threads, and the server stays responsive while a large clone is packed.

## Users

`user` gets each request and returns a name, or `null` for a guest. Guests may fetch, and those with a name may push. A
guest who pushes is asked for a login, so `git push` prompts for one or uses a credential helper.

```ts
import { createGit } from "git-typescript";

const passwords = new Map([["ada", "enchantress"]]);

const handler = createGit().httpHandler({
  root: "repositories",
  exportAll: true,
  user(request) {
    const [name = "", password] = atob(request.headers.get("authorization")?.replace(/^Basic /, "") ?? "").split(":");
    return password !== undefined && passwords.get(name) === password ? name : null;
  },
});
```

`user` can also return a `Response`, which is sent instead. That way a server can ask everybody for a login:

```ts
import { createGit } from "git-typescript";

const git = createGit();
await git.init("repositories/app.git", { bare: true });
const handler = git.httpHandler({
  root: "repositories",
  exportAll: true,
  user: (request) =>
    request.headers.get("authorization") === `Basic ${btoa("ada:enchantress")}`
      ? "ada"
      : new Response("Who are you?", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="git"' } }),
});

const refs = "http://localhost/app.git/info/refs?service=git-upload-pack";
(await handler(new Request(refs))).status; // 401
(await handler(new Request(refs, { headers: { authorization: `Basic ${btoa("ada:enchantress")}` } }))).status; // 200
```

## Access

`authorize` decides for each repository and is asked for every request. `repository` is the path below `root`:

```ts
import { createGit } from "git-typescript";

const teams = new Map([["team/app.git", ["ada", "grace"]]]);

const handler = createGit().httpHandler({
  root: "repositories",
  user: (request) => (request.headers.get("authorization") === `Basic ${btoa("ada:enchantress")}` ? "ada" : null),
  authorize: ({ user, repository, action }) => action === "fetch" || (user !== null && !!teams.get(repository)?.includes(user)),
});
```

`false` asks a guest for a login and answers a user with status 403. A `Response` is sent as it is. With `authorize`,
every repository below `root` can be asked for.

## Pushes

`onPush` runs after a push has changed something, so you can trigger builds and notices directly.

```ts
import { createGit } from "git-typescript";

const handler = createGit().httpHandler({
  root: "repositories",
  exportAll: true,
  user: () => "ada",
  onPush({ user, repository, updates }) {
    for (const { ref, oldOid, newOid } of updates) console.log(`${user}: ${repository} ${ref} ${oldOid} -> ${newOid}`);
  },
});
```

`receive.denyNonFastForwards`, `receive.denyDeletes` and the hooks `pre-receive`, `update` and `post-receive` decide
what may be pushed. Hooks find the name of the user in `REMOTE_USER`.

## In other runtimes and frameworks

Anything that takes a fetch handler can serve repositories, for example `Bun.serve({ fetch: handler })`,
`Deno.serve(handler)` or `app.all("/git/*", (c) => handler(c.req.raw))` in Hono. The handler of
[`git-typescript/browser`](browser.md) runs on web APIs alone, with the repositories in memory:

```ts
import { createGit } from "git-typescript/browser";

const git = await createGit({ author: { name: "Ada", email: "ada@example.com" } });
const repo = await git.init("/srv/notes", { initialBranch: "main" });
git.files.writeFile("/srv/notes/hello.md", "# Hello\n");
await repo.add();
await repo.commit("Hello");

export default { fetch: git.httpHandler({ root: "/srv", exportAll: true }) };
```

## On the command line

```sh
git daemon --base-path=/srv/git --export-all          # git://
git http-backend                                      # behind a web server that speaks CGI
```

Both take the options of git's own commands of that name.
