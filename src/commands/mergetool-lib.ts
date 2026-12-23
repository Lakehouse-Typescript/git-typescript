import type { Invocation } from "../cli/command.js";
import { userConfig } from "../cli/run.js";
import { Toolbox } from "../tools/toolbox.js";
import { fatal } from "../util/errors.js";

/**
 * Answers for the shell functions in libexec/git-mergetool--lib:
 *
 *     git mergetool--lib <question> (merge|diff) [<tool>] [<whether there is a base>]
 */
export async function mergetoolLib(c: Invocation): Promise<number> {
  const { ctx } = c;
  const [question, mode, tool = "", hasBase] = c.args;
  const toolbox = new Toolbox(ctx, userConfig(ctx).config, mode === "merge" ? "merge" : "diff", ctx.cwd);
  switch (question) {
    case "choose": {
      const { name, guessed } = toolbox.choose(tool === "" ? null : tool === "true");
      if (name === "") return 2;
      ctx.out(`${name}\n`);
      return guessed ? 1 : 0;
    }
    case "check":
      return toolbox.check(tool) ? 0 : 1;
    case "trusted":
      return toolbox.trusted(tool) ? 0 : 1;
    case "command": {
      const cmd = toolbox.command(tool);
      if (cmd === null) return 1;
      ctx.out(`${cmd}\n`);
      return 0;
    }
    case "program":
      ctx.out(`${toolbox.program(tool)}\n`);
      return 0;
    case "run": {
      const { BASE: base = "", LOCAL: local = "", REMOTE: remote = "", MERGED: merged = "" } = ctx.env;
      return toolbox.run(tool, { base, local, remote, merged, hasBase: hasBase === "true" });
    }
    default:
      throw fatal(`mergetool--lib: unknown question '${question ?? ""}'`);
  }
}
