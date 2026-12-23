#!/usr/bin/env node
"use strict";
require("node:module").enableCompileCache?.();
const path = require("node:path");
require("../dist/cli.cjs")
  .run({ argv: ["git-ts", ...process.argv.slice(2)], execPath: path.join(__dirname, "..", "libexec") })
  .then((status) => process.exit(status));
