import type { BStr } from "./bytes.js";
import { pending } from "./pending.js";
import type { Repository } from "../repository.js";

export interface ColumnLayout {
  enabled: boolean;
  mode: "column" | "row" | "plain";
  dense: boolean;
}
/** From column.ui, column.<command> and --column=<style>. */
export function columnLayout(_repo: Repository | null, _command: string, _arg: BStr | null | undefined, _isTTY: boolean): ColumnLayout {
  return pending("columns");
}
export function formatColumns(_items: readonly BStr[], _layout: ColumnLayout, _o: { width?: number; indent?: BStr; padding?: number; nl?: BStr } = {}): BStr {
  return pending("columns");
}
