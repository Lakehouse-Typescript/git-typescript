import type { Repository } from "../repository.js";
import { fatal } from "../util/errors.js";
import type { RefBackend } from "./backend.js";
import type { FilesBackendOptions } from "./files.js";

export function openReftable(_o: FilesBackendOptions, _repo: Repository): RefBackend {
  throw fatal("reftable storage is not wired up yet", "UNSUPPORTED");
}
