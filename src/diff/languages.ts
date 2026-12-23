import type { FuncMatcher } from "./driver.js";

/** What the built-in diff drivers know about languages: where functions start, and what a word is. */

interface Language {
  func?: FuncMatcher;
  words?: RegExp;
}

export const LANGUAGES: Record<string, Language> = Object.create(null) as Record<string, Language>;
