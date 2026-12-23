import { bySyntax, type Splitter } from "./tokens.js";

/** What the built-in diff drivers know about languages: which lines name a section, and what a word is. */

export interface Language {
  /** Lines worth showing after "@@". The first group, or else the whole match, is shown. */
  heads: readonly RegExp[];
  /** Exceptions, looked at first. */
  not?: readonly RegExp[];
  /** Words are what lies between blanks when missing. */
  words?: Splitter;
}

/** Names in most languages. */
const NAME = /[A-Za-z_]\w*/y;
/** Hexadecimal, binary and octal numbers, with or without the letter that tells which. */
const RADIX = /0[xXbB]?[\da-fA-F]+/y;
const RADIX_L = /0[xXbB]?[\da-fA-F]+[lL]?/y;
/** Numbers, loosely: signs, digits and points in any order. */
const NUMBER = /[-+.\de]+/y;
const NUMBER_FL = /[-+.\de]+[fFlL]?/y;

/** A type or member of C#, perhaps generic. */
const SHARP = "[\\w.@[\\]]+(?:<[\\w@[\\]<>, \\t]+>[\\w.@[\\]]*)?";

const C_LIKE = "!= %= && &= *= += -= -> /= :: << <<= <= == >= >> >>= ^= |= ||";

export const LANGUAGES: Readonly<Record<string, Language>> = {
  ada: {
    not: [/[ \t]is[ \t]+(new|separate)([ \t]|$)|[ \t]renames([ \t]|$)/i],
    heads: [/^[ \t]*((procedure|function|package|protected|task)[ \t].*)$/i],
    words: bySyntax([/[A-Za-z]\w*/y, /[-+]?\d[\d#_.a-fA-F]*/y, /[-+]?\d[\d#_.a-fA-F]*[eE][-+]?[\d_]+/y], "** .. /= := << <= <> => >= >>"),
  },
  bash: {
    heads: [/^[ \t]*((function[ \t]+[A-Za-z_]\w*([ \t]*\([ \t]*\)|[ \t])|[A-Za-z_]\w*[ \t]*\([ \t]*\)).*)$/],
    words: bySyntax([/[-\w]+/y, /\$\w+/y], "!= ## ${ %% %= && &= *= += ,, -= /= :+ :- := :? << <= == >= >> ^= ^^ |= ||"),
  },
  bibtex: {
    heads: [/@[A-Za-z]+[ \t]*\{?[ \t]*[^ \t"#%',@\\{}~]*/],
    words: bySyntax([/[^={}" \t\n]+/y]),
  },
  cpp: {
    not: [/^[ \t]*[A-Za-z_]\w*:[ \t\r\v\f]*($|\/[/*])/],
    heads: [/^(?:::[ \t]*)?[A-Za-z_].*$/],
    words: bySyntax(
      [NAME, /0[xXbB][\da-fA-F]+[lLuU]*/y, /(\d[\d.]*|\.\d[\d.]*)([eE][-+]?\d+)?[fFlLuU]*/y],
      `${C_LIKE} ++ -- .* ->* <=>`,
    ),
  },
  csharp: {
    not: [/(^|[ \t])(case|catch|default|do|else|fixed|for|foreach|if|lock|new|return|switch|throw|using|while)([ \t(]|$)/],
    heads: [
      new RegExp(`^[ \\t]*((${SHARP}[ \\t]+)+${SHARP}[ \\t]*\\([^;]*)$`),
      new RegExp(`^[ \\t]*((${SHARP}[ \\t]+)+${SHARP}[^;=:,()]*)$`),
      /^[ \t]*(((abstract|internal|partial|private|protected|public|sealed|static|unsafe)[ \t]+)*(class|enum|interface|record|struct)[ \t].*)$/,
      /^[ \t]*(namespace[ \t].*)$/,
    ],
    words: bySyntax([NAME, NUMBER_FL, RADIX_L], C_LIKE),
  },
  css: {
    not: [/[;:][ \t]*$/],
    heads: [/^[.#@:[]?\w.*$/],
    words: bySyntax([/-?[A-Za-z_][-\w]*/y, /-?\d+/y, /#[\da-fA-F]+/y]),
  },
  dts: {
    not: [/[;=]/],
    heads: [/^[ \t]*((\/[ \t]*\{|&?[A-Za-z_]).*)/],
    words: bySyntax([/[\w#+,.?-]+/y], "&& << >> ||"),
  },
  elixir: {
    heads: [/^[ \t]*((def(macro|module|impl|protocol|p)?|test)[ \t].*)$/],
    words: bySyntax(
      [/:?[\w@?!]+/y, /%\w\{/y, /[-+]?\d[\d_.]*([eE][-+]?[\d_]+)?/y],
      "!= !== && &&& ++ -- -> .. <- << <<< <<~ <= <> <|> <~ <~> == === => =~ >= >> >>> \\\\ |> || ||| ~> ~>>",
    ),
  },
  fortran: {
    not: [/^([Cc*]|[ \t]*!)/, /^[ \t]*module[ \t]+procedure[ \t]/i],
    heads: [/^[ \t]*((end[ \t]+)?(program|module|block[ \t]+data|([^!'" \t]+[ \t]+)*(subroutine|function))[ \t]+[a-z].*)$/i],
    words: bySyntax([/[A-Za-z]\w*/y, /[-+]?[\d.]+([aAdDeEfFiIlLtTxX][sS]?[-+]?[\d.]*)?(_[A-Za-z0-9]+)?/y], "** // /= :: <= == >="),
  },
  fountain: {
    heads: [/^((\.[^.]|(int|ext|est|int\.?\/ext|i\/e)[. ]).*)$/i],
    words: bySyntax([/[^- \t\n]+/y]),
  },
  golang: {
    heads: [/^[ \t]*(func.*)$/, /^[ \t]*(type[ \t].*(struct|interface)[ \t]*(\{[ \t]*)?)/],
    words: bySyntax([NAME, /[-+.\deE]+i?/y, /0[xXbB]?[\da-fA-F]+i?/y], "!= %= && &= &^ &^= *= += -= /= := <- << <<= <= == >= >> >>= ^= |= ||"),
  },
  html: {
    heads: [/^[ \t]*(<h[1-6]([ \t].*)?>.*)$/i],
    words: bySyntax([/[^<>= \t\n]+/y]),
  },
  ini: { heads: [/^[ \t]*\[[^\]]+\]/], words: bySyntax([/[^ \t\n]+/y]) },
  java: {
    not: [/^[ \t]*(catch|do|for|if|instanceof|new|return|switch|throw|while)/],
    heads: [
      /^[ \t]*(([a-z-]+[ \t]+)*(class|enum|interface|record)[ \t]+.*)$/,
      /^[ \t]*(([A-Za-z_<>&][\w<>[\]?&.,]*[ \t]+)+[A-Za-z_]\w*[ \t]*\([^;]*)$/,
    ],
    words: bySyntax([NAME, NUMBER_FL, RADIX_L], "!= %= && &= *= += -= /= << <<= <= == >= >> >>= >>> >>>= ^= |= ||"),
  },
  kotlin: {
    heads: [/^[ \t]*(([a-z]+[ \t]+)*(class|fun|interface)[ \t]+.*)$/],
    words: bySyntax(
      [NAME, /0[xXbB][\da-fA-F_]+[lLuU]*/y, /(\d[\d_]*(\.[\d_]*)?|\.\d[\d_]*)([eE][-+]?\d+)?[fFlLuU]*/y, /[!%&*+\/<=>^|-]==?/y, /[.:][.:]/y],
      "!! && ++ -- -> .* <<= >>= ?. ?: ||",
    ),
  },
  markdown: {
    heads: [/^ {0,3}#{1,6}[ \t].*/],
    words: bySyntax([/[^<>= \t\n]+/y]),
  },
  matlab: {
    heads: [/^[ \t\r\v\f]*((classdef|function)[ \t\r\v\f].*)$/, /^((%%%?|##)[ \t\r\v\f].*)$/],
    words: bySyntax([NAME, NUMBER], "&& .' .* ./ .\\ .^ <= == >= || ~="),
  },
  objc: {
    not: [/^[ \t]*(do|for|if|else|return|switch|while)/],
    heads: [
      /^[ \t]*([-+][ \t]*\([ \t]*[A-Za-z_][\w* \t]*\)[ \t]*[A-Za-z_].*)$/,
      /^[ \t]*(([A-Za-z_]\w*[ \t]+)+[A-Za-z_]\w*[ \t]*\([^;]*)$/,
      /^(@(implementation|interface|protocol)[ \t].*)$/,
    ],
    words: bySyntax([NAME, NUMBER_FL, RADIX_L], C_LIKE),
  },
  pascal: {
    heads: [
      /^(((class[ \t]+)?(procedure|function)|constructor|destructor|interface|implementation|initialization|finalization).*)$/,
      /^(.*=[ \t]*(class|record).*)$/,
    ],
    words: bySyntax([NAME, NUMBER, RADIX], ":= <= <> >="),
  },
  perl: {
    heads: [
      /^package .*/,
      /^sub [\w':]+[ \t]*(\([^)]*\)[ \t]*)?(:[^;#]*)?(\{[ \t]*)?(#.*)?$/,
      /^(AUTOLOAD|BEGIN|CHECK|DESTROY|END|INIT|UNITCHECK)[ \t]*(\{[ \t]*)?(#.*)?$/,
      /^=head\d .*/,
    ],
    words: bySyntax(
      [/[A-Za-z_'][\w']*/y, /0[xb]?[\da-fA-F_]*/y, /[\da-fA-F_]+(\.[\da-fA-F_]+)?([eE][-+]?[\d_]+)?/y, /-[A-CMORSTWXbcdefgklopr-xz]/y],
      "!= !~ %= && &&= &= ** **= *= ++ += -- -= -> .. ... .= // //= /= :: << <= <=> <> == => =~ >= >> ^= |= || ||= ~~",
    ),
  },
  php: {
    heads: [
      /^[ \t]*(((public|protected|private|static|abstract|final)[ \t]+)*function.*)$/,
      /^[ \t]*(((final|abstract)[ \t]+)?class.*)$/,
      /^[ \t]*((interface|trait|enum).*)$/,
    ],
    words: bySyntax([NAME, NUMBER, RADIX], `${C_LIKE} .= ===`),
  },
  python: {
    heads: [/^[ \t]*((class|(async[ \t]+)?def)[ \t].*)$/],
    words: bySyntax([NAME, /[-+.\de]+[jJlL]?/y, RADIX_L], "!= %= &= ** **= *= += -= // //= /= << <<= <= == >= >> >>= ^= |="),
  },
  r: { heads: [/^[ \t]*([A-Z[\]\\^_`a-z][\w.]*[ \t]*(<-|=)[ \t]*function.*)$/], words: bySyntax([/[^ \t\n]+/y]) },
  ruby: {
    heads: [/^[ \t]*((class|module|def)[ \t].*)$/],
    words: bySyntax(
      [/(\$|@@?)?[A-Za-z_]\w*/y, NUMBER, RADIX, /\?(\\C-)?(\\M-)?[^]/y],
      "!= !~ %= &= *= += -= // //= /= :: << <<= <= == === =~ >= >> >>= ^= |=",
    ),
  },
  rust: {
    heads: [/^[ \t]*((pub(\([^)]+\))?[ \t]+)?((async|const|unsafe|extern[ \t]+"[^"]+")[ \t]+)?(struct|enum|union|mod|trait|fn|impl|macro_rules!)[< \t]+[^;]*)$/],
    words: bySyntax([NAME, /\d[\da-fA-F_iosuxz]*(\.([\d_]*[eE][-+]?)?[\d_fF]*)?/y], `${C_LIKE} ... := => \\=`),
  },
  scheme: {
    heads: [
      /^\(.*$/,
      /^ {0,2}(\(def.*)$/i,
      /^[ \t]*(\(((define|def(alias|class|method|proto|record|rules|struct|syntax)?)[-*/ \t]|(class|library|module|struct)[*+ \t]).*)$/,
    ],
    words: bySyntax([/[^()[\]{} \t\n]+/y, /\|(?:[^|\\\n]|\\[^\n])*\|/y]),
  },
  swift: {
    heads: [
      /^[ \t]*((@\w+(\([^()]*\))?[ \t]+)*([a-z]+[ \t]+)*(actor|class|deinit|enum|extension|func|init|protocol|struct|subscript)[!(<? \t].*)$/,
    ],
    words: bySyntax(
      [NAME, /0[xX][\da-fA-F_]+/y, /0[oO][0-7_]+/y, /0[bB][01_]+/y, /\d[\d_]*(\.\d[\d_]*)?([eE][-+]?\d[\d_]*)?/y],
      "!= %= && &= *= += -= -> ... /= << <<= <= == >= >> >>= ?= ?? ^= |= || ~=",
    ),
  },
  tex: {
    heads: [/^(\\((sub)*section|chapter|part)\*?\{.*)$/],
    words: bySyntax([/\\([A-Za-z@]+|[^])/y, /[A-Za-z0-9\x80-\xff]+/y]),
  },
};
