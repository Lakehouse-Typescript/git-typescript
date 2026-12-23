import { parseBool } from "../config/config.js";
import type { BStr } from "../util/bytes.js";
import { ExitError } from "../util/errors.js";
import type { BuiltinTool, Launch, ToolFiles } from "./tool.js";
import { diffWithVim, mergeWithVim } from "./vim.js";

/** The tools for merging and comparing that are known by name, and how to call them. */

const base = (f: ToolFiles, ...args: BStr[]): BStr[] => (f.hasBase ? args : []);
const two = (f: ToolFiles): BStr[] => [f.local, f.remote];

function vim(tool: string, program: BStr, about: string, terminal: boolean): Record<string, BuiltinTool> {
  const make = (name: string, aboutMerge: string, compares: boolean): BuiltinTool => ({
    programs: [program], about, aboutMerge, terminal, trusted: true,
    ...(compares ? { diff: diffWithVim } : {}),
    merge: (f, launch) => mergeWithVim(name, f, launch),
  });
  return {
    [tool]: make(tool, "with a custom layout (see `git help mergetool`'s `BACKEND SPECIFIC HINTS` section)", true),
    [`${tool}1`]: make(`${tool}1`, "with a 2 panes layout (LOCAL and REMOTE)", false),
    [`${tool}2`]: make(`${tool}2`, "with a 3 panes layout (LOCAL, MERGED and REMOTE)", false),
    [`${tool}3`]: make(`${tool}3`, "where only the MERGED file is shown", false),
  };
}

const beyondCompare: BuiltinTool = {
  programs: ["bcomp", "bcompare"], about: "Beyond Compare", diff: two,
  merge: (f) => [...two(f), ...base(f, f.base), `-mergeoutput=${f.merged}`],
};

function mergeWithMeld(f: ToolFiles, { output, setting, flag, complain }: Launch): BStr[] {
  let help: BStr | null = null;
  const helps = (word: string): boolean => (help ??= output(["--help"])).includes(word);
  const writes = flag("mergetool.meld.hasoutput") ?? helps("--output=");
  const auto = setting("mergetool.meld.useautomerge");
  let merges = false;
  if (auto === "auto") merges = helps("--auto-merge");
  else if (auto !== null) {
    const on = parseBool(auto);
    if (on === null) {
      complain(`unknown mergetool.meld.useAutoMerge: ${auto}`);
      throw new ExitError(1);
    }
    merges = on;
  }
  return [...(merges ? ["--auto-merge"] : []), ...(writes ? [`--output=${f.merged}`, f.local, f.base, f.remote] : [f.local, f.merged, f.remote])];
}

function mergeWithTortoise(f: ToolFiles, { program, complain }: Launch): BStr[] | number {
  if (!f.hasBase) {
    complain(`${program} cannot be used without a base`);
    return 1;
  }
  const args: [BStr, BStr][] = [["-base", f.base], ["-mine", f.local], ["-theirs", f.remote], ["-merged", f.merged]];
  return program.slice(program.lastIndexOf("/") + 1) === "tortoisegitmerge" ? args.flat() : args.map(([k, v]) => `${k}:${v}`);
}

const SEARCH_KEYS = ["-R", 'Accel.Search: "Ctrl+F"', "-R", 'Accel.SearchForward: "Ctrl+G"'];

export const BUILTIN: ReadonlyMap<string, BuiltinTool> = new Map(Object.entries<BuiltinTool>({
  araxis: {
    programs: ["compare"], silent: true, about: "Araxis Merge",
    diff: (f) => ["-wait", "-2", ...two(f)],
    merge: (f) => ["-wait", ...(f.hasBase ? ["-merge", "-3", "-a1", f.base] : ["-2"]), ...two(f), f.merged],
  },
  bc: beyondCompare,
  bc3: beyondCompare,
  bc4: beyondCompare,
  codecompare: {
    programs: ["CodeMerge"], diffPrograms: ["CodeCompare"], about: "Code Compare", diff: two,
    merge: (f) => [`-MF=${f.local}`, `-TF=${f.remote}`, ...base(f, `-BF=${f.base}`), `-RF=${f.merged}`],
  },
  deltawalker: {
    programs: ["DeltaWalker"], silent: true, about: "DeltaWalker", trusted: true, diff: two,
    merge: (f, { top }) => [...two(f), ...base(f, f.base), `-merged=${top}/${f.merged}`],
  },
  diffmerge: {
    programs: ["diffmerge"], silent: "diff", about: "DiffMerge", trusted: true, diff: two,
    merge: (f) => ["--merge", `--result=${f.merged}`, f.local, ...base(f, f.base), f.remote],
  },
  diffuse: {
    programs: ["diffuse"], about: "Diffuse", diff: two,
    merge: (f) => [f.local, f.merged, f.remote, ...base(f, f.base)],
  },
  ecmerge: {
    programs: ["ecmerge"], about: "ECMerge",
    diff: (f) => ["--default", "--mode=diff2", ...two(f)],
    merge: (f) => [...base(f, f.base), ...two(f), "--default", `--mode=merge${f.hasBase ? 3 : 2}`, `--to=${f.merged}`],
  },
  emerge: {
    programs: ["emacs"], about: "Emacs' Emerge", terminal: true, trusted: true,
    diff: (f) => ["-f", "emerge-files-command", ...two(f)],
    merge: (f) => ["-f", `emerge-files-${f.hasBase ? "with-ancestor-" : ""}command`, ...two(f), ...base(f, f.base), f.merged],
  },
  examdiff: {
    programs: ["ExamDiff.com"], about: "ExamDiff Pro",
    diff: (f) => [...two(f), "-nh"],
    merge: (f) => ["-merge", f.local, ...base(f, f.base), f.remote, `-o:${f.merged}`, "-nh"],
  },
  guiffy: {
    programs: ["guiffy"], about: "Guiffy's Diff Tool", trusted: true, diff: two,
    merge: (f) => [f.hasBase ? "-s" : "-m", ...two(f), ...base(f, f.base), f.merged],
  },
  ...vim("gvimdiff", "gvim", "gVim", false),
  kdiff3: {
    programs: ["kdiff3", "kdiff3.exe"], silent: true, about: "KDiff3", trusted: true,
    diff: (f) => ["--L1", `${f.merged} (A)`, "--L2", `${f.merged} (B)`, ...two(f)],
    merge: (f) => {
      const names = [...base(f, "Base"), "Local", "Remote"];
      return ["--auto", ...names.flatMap((n, i) => [`--L${i + 1}`, `${f.merged} (${n})`]), "-o", f.merged, ...base(f, f.base), ...two(f)];
    },
  },
  kompare: { programs: ["kompare"], about: "Kompare", diff: two },
  meld: {
    programs: ["meld"], about: "Meld", aboutMerge: "with optional `auto merge` (see `git help mergetool`'s `CONFIGURATION` section)", diff: two,
    merge: mergeWithMeld,
  },
  ...vim("nvimdiff", "nvim", "Neovim", true),
  opendiff: {
    programs: ["opendiff"], about: "FileMerge", diff: two,
    merge: (f) => [...two(f), ...base(f, "-ancestor", f.base), "-merge", f.merged],
  },
  p4merge: {
    programs: ["p4merge"], about: "HelixCore P4Merge", needsFiles: true, diff: two,
    merge: (f, { shareBase }) => {
      if (!f.hasBase) shareBase();
      return [f.base, f.remote, f.local, f.merged];
    },
  },
  smerge: {
    programs: ["smerge"], about: "Sublime Merge",
    diff: (f) => ["mergetool", ...two(f), "-o", f.merged],
    merge: (f) => ["mergetool", ...base(f, f.base), ...two(f), "-o", f.merged],
  },
  tkdiff: {
    programs: ["tkdiff"], about: "TkDiff", trusted: true, diff: two,
    merge: (f) => [...base(f, "-a", f.base), "-o", f.merged, ...two(f)],
  },
  tortoisemerge: { programs: ["tortoisegitmerge", "tortoisemerge"], about: "TortoiseMerge", merge: mergeWithTortoise },
  ...vim("vimdiff", "vim", "Vim", true),
  vscode: {
    programs: ["code"], about: "Visual Studio Code",
    diff: (f) => ["--wait", "--diff", ...two(f)],
    merge: (f) => ["--wait", "--merge", f.remote, f.local, f.base, f.merged],
  },
  winmerge: {
    programs: ["WinMergeU.exe"], about: "WinMerge",
    diff: (f) => ["-u", "-e", ...two(f)],
    merge: (f) => ["-u", "-e", "-dl", "Local", "-dr", "Remote", ...two(f), f.merged],
  },
  xxdiff: {
    programs: ["xxdiff"], about: "xxdiff",
    diff: (f) => [...SEARCH_KEYS, ...two(f)],
    merge: (f) => ["-X", ...base(f, "--show-merged-pane"), "-R", 'Accel.SaveAsMerged: "Ctrl+S"', ...SEARCH_KEYS, "--merged-file", f.merged, f.local, ...base(f, f.base), f.remote],
  },
}));
