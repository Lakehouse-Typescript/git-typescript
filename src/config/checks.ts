import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { badVariable, type ConfigEntry, entryColor, entryInt, entrySize, missingValue, parseBool } from "./config.js";

/** Ways to find out that a setting has an impossible value. */
export type Check = (e: ConfigEntry, ctx: Context) => void;

export const value = (e: ConfigEntry): BStr => {
  if (e.value === null) throw missingValue(e);
  return e.value;
};
/** A yes or no, or one of some words. */
export const flag = (...words: BStr[]): Check => (e) => {
  if (parseBool(e.value) === null && !words.includes(e.value!.toLowerCase())) throw fatal(`bad boolean config value '${e.value}' for '${e.key}'`, "CONFIG_INVALID");
};
/** Whether to use colours. */
export const when = flag("always", "never", "auto");
export const oneOf = (complaint: (e: ConfigEntry) => string, ...words: BStr[]): Check => (e) => {
  if (!words.includes(value(e))) throw badVariable(e, complaint(e));
};
export const text: Check = (e) => void value(e);
export const number: Check = (e) => void entryInt(e, (n) => Math.abs(n) < 2 ** 31);
export const size: Check = (e) => void entrySize(e);
export const color: Check = (e) => void entryColor(e);
