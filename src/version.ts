import type { Context } from "./context.js";
import { PACKAGE_VERSION } from "./package-version.js";

export { PACKAGE_VERSION };
/** Git release whose behaviour and formats this one follows. */
export const GIT_VERSION = "2.98.0";
/** Both, as patches and people get to see them. */
export const FULL_VERSION = `${GIT_VERSION} (git-ts ${PACKAGE_VERSION})`;
export const VERSION_LINE = `git version ${FULL_VERSION}`;
/** Sent to servers and to clients. */
export const DEFAULT_AGENT = `git/${GIT_VERSION}-git-ts`;

/**
 * The version and what it was built for, one fact per line.
 * @internal
 */
export function versionText(ctx: Context, build: boolean): string {
  if (!build) return VERSION_LINE + "\n";
  const { watcher, network } = ctx.platform;
  const { machine, runtime } = ctx.platform.facts();
  const library = runtime.some(([name]) => name === "OpenSSL") ? "OPENSSL" : "BLK";
  const facts = [
    ["cpu", machine], ["sizeof-long", "8"], ["sizeof-size_t", "8"], ["shell-path", "/bin/sh"],
    // Scripts ask for this before they start the daemon.
    ...(watcher && network?.listen ? [["feature", "fsmonitor--daemon"]] : []), ...runtime,
    ["SHA-1", `SHA1_${library}`], ["SHA-256", `SHA256_${library}`], ["default-ref-storage-format", "files"], ["default-hash", "sha1"],
  ];
  return [VERSION_LINE, ...facts.map(([name, value]) => `${name}: ${value}`)].join("\n") + "\n";
}
