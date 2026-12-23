import type { HashAlgo, Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";

/** Numbered replacements; the same original always gets the same one. */
class Aliases {
  private readonly made = new Map<BStr, BStr>();
  private count = 0;

  constructor(private readonly make: (n: number) => BStr) {}

  of(original: BStr): BStr {
    let alias = this.made.get(original);
    if (alias === undefined) this.made.set(original, (alias = this.make(this.count++)));
    return alias;
  }
}

const REF_PLACES = ["refs/heads/", "refs/tags/", "refs/remotes/", "refs/"];

/** Stand-ins for everything in a stream that could tell what a repository is about. */
export class Anonymizer {
  private readonly paths = new Aliases((n) => `path${n}`);
  private readonly refs = new Aliases((n) => `ref${n}`);
  private readonly people = new Aliases((n) => `User ${n} <user${n}@example.com>`);
  private readonly tags = new Aliases((n) => `tag message ${n}`);
  private readonly oids: Aliases;
  private blobs = 0;
  private subjects = 0;

  /** `kept` tells what certain parts of names turn into. */
  constructor(
    algo: HashAlgo,
    private readonly kept: ReadonlyMap<BStr, BStr>,
  ) {
    this.oids = new Aliases((n) => (n + 1).toString(16).padStart(algo.hexsz, "0"));
  }

  private name(text: BStr, aliases: Aliases): BStr {
    return text.split("/").map((part) => this.kept.get(part) ?? (part === "" ? "" : aliases.of(part))).join("/");
  }
  path(path: BStr): BStr {
    return this.name(path, this.paths);
  }
  ref(ref: BStr): BStr {
    const place = REF_PLACES.find((p) => ref.startsWith(p)) ?? "";
    return place + this.name(ref.slice(place.length), this.refs);
  }
  oid(oid: Oid): Oid {
    return this.oids.of(oid);
  }
  /** "Name <address> time zone" with another person. */
  identity(line: BStr): BStr {
    const at = line.lastIndexOf(">");
    return this.people.of(line.slice(0, at + 1)) + line.slice(at + 1);
  }
  blob(): BStr {
    return `anonymous blob ${this.blobs++}`;
  }
  commitMessage(): BStr {
    return `subject ${this.subjects++}\n\nbody\n`;
  }
  tagMessage(message: BStr): BStr {
    return this.tags.of(message);
  }
}
