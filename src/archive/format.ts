import type { Config } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";

/** Content of a file: at hand, or produced piece by piece because it is big. */
export type Body = Uint8Array | { size: number; pour(emit: (data: Uint8Array) => void): void };

export interface ArchiveEntry {
  /** Path in the archive; directories end with a slash. */
  path: BStr;
  /** Path in the tree, for attributes; null for other files. */
  source: BStr | null;
  /** Mode as in a tree. Submodules are directories. */
  mode: number;
  oid: Oid;
  body: Body;
}

export interface ArchiveWriter {
  begin(): void;
  entry(e: ArchiveEntry): void;
  end(): void;
}

export interface ArchiveFormat {
  name: BStr;
  /** Offered to clients of other repositories. */
  remote: boolean;
  /** Highest compression level; null when it takes none. */
  levels: number | null;
  /** Shell command that packs a tar archive; "zip" and "tar" need none. */
  filter: BStr | null;
}

/** Name of our own gzip in place of a command. */
export const OWN_GZIP = "git archive gzip";

/** All formats, in the order in which they are listed. */
export function archiveFormats(config: Config): ArchiveFormat[] {
  const filters = new Map<BStr, ArchiveFormat>();
  const filter = (name: BStr): ArchiveFormat => {
    let f = filters.get(name);
    if (!f) filters.set(name, (f = { name, remote: false, levels: Infinity, filter: null }));
    return f;
  };
  for (const name of ["tgz", "tar.gz"]) Object.assign(filter(name), { filter: OWN_GZIP, remote: true });
  for (const { key, value } of config.entries) {
    const m = /^tar\.(.+)\.(command|remote)$/s.exec(key);
    if (!m) continue;
    const f = filter(m[1]!);
    if (m[2] === "command") f.filter = config.get(key) ?? value;
    else f.remote = config.bool(key, false);
  }
  return [
    { name: "tar", remote: true, levels: null, filter: null },
    ...[...filters.values()].filter((f) => f.filter !== null),
    { name: "zip", remote: true, levels: 9, filter: null },
  ];
}

/** The format that the name of an output file stands for. */
export function formatOfFile(formats: readonly ArchiveFormat[], file: BStr): ArchiveFormat | null {
  return formats.find((f) => file.length > f.name.length + 1 && file.endsWith(`.${f.name}`)) ?? null;
}
