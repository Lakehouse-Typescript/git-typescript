import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { columnLayout, formatColumns, terminalColumns, type ColumnLayout } from "../util/column.js";
import { byPrefix, applyChoice } from "./choose.js";
import { patterns, type Cleaner } from "./clean.js";
import { Ignore } from "./ignore.js";
import { ask, promptColors, type PromptColors } from "./prompt.js";

const COMMANDS = ["clean", "filter by pattern", "select by numbers", "ask each", "quit", "help"];

const HELP = `clean               - start cleaning
filter by pattern   - exclude items from deletion
select by numbers   - select items to be deleted by numbers
ask each            - confirm each deletion (like "rm -i")
quit                - stop cleaning
help                - this screen
?                   - help for prompt selection
`;
const PROMPT_HELP_ONE = `Prompt help:
1          - select a numbered item
foo        - select item based on unique prefix
           - (empty) select nothing
`;
const PROMPT_HELP_MANY = `Prompt help:
1          - select a single item
3-5        - select a range of items
2-3,6-9    - select multiple ranges
foo        - select item based on unique prefix
-...       - unselect specified items
*          - choose all items
           - (empty) finish selecting
`;

const ROWS: ColumnLayout = { enabled: true, mode: "row", dense: false };

/** Lets the user decide what to delete. */
class CleanMenu {
  private readonly c: PromptColors;
  private readonly layout: ColumnLayout;

  constructor(
    private readonly repo: Repository,
    private readonly cleaner: Cleaner,
    private items: BStr[],
  ) {
    this.c = promptColors(repo);
    this.layout = { ...columnLayout(repo.ctx, repo, "clean", undefined), enabled: true };
  }

  private out(text: BStr): void {
    this.repo.ctx.out(text);
  }
  private in(color: keyof PromptColors, text: BStr): BStr {
    return this.c[color] + text + this.c.reset;
  }
  private ask(prompt: BStr): BStr | null {
    return ask(this.repo.ctx, this.in("prompt", prompt));
  }

  /** The items to delete; none when the user leaves. */
  run(): BStr[] {
    while (this.items.length) {
      this.out(this.in("header", `Would remove the following ${this.items.length === 1 ? "item" : "items"}:\n`));
      this.showItems();
      switch (this.command()) {
        case "clean":
          return this.items;
        case "filter by pattern":
          this.filter();
          break;
        case "select by numbers":
          this.select();
          break;
        case "ask each":
          return this.askEach();
        case "help":
          this.out(this.in("help", HELP));
          break;
        default:
          this.out("Bye.\n");
          return [];
      }
    }
    this.out(this.in("error", "No more files to clean, exiting.\n"));
    return [];
  }

  private showItems(): void {
    this.out(formatColumns(this.repo.ctx, this.items.map((i) => this.cleaner.shown(i)), this.layout, { indent: "  ", padding: 2 }));
  }

  private showMenu(names: readonly BStr[], chosen: readonly boolean[], hotkeys: boolean): void {
    const cells = names.map((n, i) => {
      const text = hotkeys ? this.in("prompt", n[0]!) + n.slice(1) : n;
      return `${chosen[i] ? "*" : " "}${String(i + 1).padStart(2)}: ${text}`;
    });
    this.out(formatColumns(this.repo.ctx, cells, ROWS, { indent: "  ", padding: 2, width: terminalColumns(this.repo.ctx) - 1 }));
  }

  private command(): BStr | null {
    for (;;) {
      this.out(this.in("header", "*** Commands ***") + "\n");
      this.showMenu(COMMANDS, [], true);
      const line = this.ask("What now> ");
      if (line === null) return null;
      const word = line.replace(/^[ \t\r]+|[ \t\r]+$/g, "");
      if (word === "") continue;
      if (word === "?") {
        this.out(this.in("help", PROMPT_HELP_ONE));
        continue;
      }
      const text = word.replace(/^-/, "");
      const at = /^\d+$/.test(text) ? Number(text) - 1 : text === "" ? -1 : byPrefix(COMMANDS, text);
      if (COMMANDS[at] === undefined) this.out(this.in("error", `Huh (${text})?\n`));
      else if (text === word) return COMMANDS[at]!;
    }
  }

  private filter(): void {
    let show = true;
    while (this.items.length) {
      if (show) this.showItems();
      const line = this.ask("Input ignore patterns>> ");
      if (line === null) this.out("\n");
      if (!line) return;
      const words = line.split(/[ \t]+/).filter((w) => w !== "");
      show = false;
      const before = this.items.length;
      const ignore = new Ignore(this.repo, { extra: patterns(words) });
      this.items = this.items.filter((i) => !ignore.ignored(i.replace(/\/$/, ""), i.endsWith("/")));
      if (this.items.length < before) show = true;
      else this.out(this.in("error", `WARNING: Cannot find items matched by: ${/^[ \t]*[^ \t]*/.exec(line)![0]}`) + "\n");
    }
  }

  private select(): void {
    const names = this.items.map((i) => this.repo.relPath(i));
    const chosen = names.map(() => false);
    for (;;) {
      this.showMenu(names, chosen, false);
      const line = this.ask("Select items to delete>> ");
      // The end of the input is no agreement.
      if (line === null) chosen.fill(false);
      if (!line) break;
      if (line === "?") this.out(this.in("help", PROMPT_HELP_MANY));
      else for (const bad of applyChoice(line, names, chosen)) this.out(this.in("error", `Huh (${bad})?\n`));
    }
    this.items = this.items.filter((_, i) => chosen[i]);
  }

  private askEach(): BStr[] {
    const out: BStr[] = [];
    for (const i of this.items) {
      const line = ask(this.repo.ctx, `Remove ${this.cleaner.shown(i)} [y/N]? `);
      if (line === null) {
        this.out("\n");
        break;
      }
      if (/^y(e(s)?)?$/i.test(line)) out.push(i);
    }
    return out;
  }
}

export function chooseCleanable(repo: Repository, cleaner: Cleaner, items: BStr[]): BStr[] {
  return items.length ? new CleanMenu(repo, cleaner, items).run() : [];
}
