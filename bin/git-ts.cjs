#!/usr/bin/env node
"use strict";
require("node:module").enableCompileCache?.();
const path = require("node:path");
// Under a name like "git-upload-pack" it is that command.
const name = path.basename(process.argv[1] ?? "git").replace(/^git-ts\.cjs$/, "git");
require("../dist/cli.cjs")
  .run({ argv: [name, ...process.argv.slice(2)], execPath: path.join(__dirname, "..", "libexec") })
  .then((status) => process.exit(status));
