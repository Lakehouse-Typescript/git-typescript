import fs from "node:fs";
import path from "node:path";
import { gitIn, tempDir, writeFile } from "./helpers.mjs";

/**
 * The programs in the documentation. A block of TypeScript that imports something begins one, and those after it
 * continue it. A value in a comment behind an expression is what comes out: `status.clean; // true`.
 */
const top = path.join(import.meta.dirname, "..");
export const files = () => ["README.md", "CONTRIBUTING.md", ...fs.readdirSync(path.join(top, "docs")).map((f) => `docs/${f}`)].filter((f) => f.endsWith(".md"));

/** The value of a comment, when it is one and not prose. */
function value(comment) {
  if (/\.\.\./.test(comment)) return null;
  try {
    new Function(`return (${comment});`)();
    return comment;
  } catch {
    return null;
  }
}

function check(line) {
  const m = /^( *)(?:(const) (\w+) = )?(.+?); +\/\/ (.+)$/.exec(line);
  const want = m && value(m[5]);
  if (!want) return line;
  const [, indent, , name, expression] = m;
  return `${indent}${name ? `const ${name} = ${expression}; ` : ""}__same(${name ?? expression}, ${want}, ${JSON.stringify(line.trim())});`;
}

export function programs() {
  const out = [];
  for (const file of files()) {
    let mine = [];
    const text = fs.readFileSync(path.join(top, file), "utf8");
    for (const m of text.matchAll(/^```ts\n(.*?)^```$/gms)) {
      const line = text.slice(0, m.index).split("\n").length + 1;
      if (/^import /m.test(m[1]) || !mine.length) mine.push({ where: `${file}:${line}`, blocks: [] });
      mine.at(-1).blocks.push(m[1]);
    }
    mine = mine.map(({ where, blocks }, i) => {
      const source = `${blocks.join("\n")}\nexport {};\n`;
      return {
        name: `${path.basename(file, ".md").toLowerCase()}-${i + 1}`,
        where,
        browser: /git-typescript\/browser/.test(source),
        source,
        checked: `import { __same } from "../../test/programs/docs-setup.mjs";\n${source.split("\n").map(check).join("\n")}`,
      };
    });
    out.push(...mine);
  }
  return out;
}

/** What the examples expect to find in the world. */
export async function world() {
  const dir = tempDir();
  const git = gitIn(dir, { author: { name: "Ada", email: "ada@example.com" } });
  const make = async (name, initialBranch, message, files) => {
    const repo = await git.init(name, { initialBranch });
    for (const [file, text] of Object.entries(files)) writeFile(repo.workTree, file, text);
    await repo.add();
    await repo.commit(message);
    return repo;
  };
  await make("octocat/Hello-World", "master", "first commit", { README: "Hello World!\n" });
  const app = await make("team/app", "main", "Initial commit", { README: "Hello World!\n", "src/index.ts": 'console.log("hello");\n' });
  await app.createTag("v1.0", { message: "First release" });
  for (const name of ["octocat/Hello-World", "team/app"]) await git.clone(name, `${name}.git`, { bare: true });
  return dir;
}
