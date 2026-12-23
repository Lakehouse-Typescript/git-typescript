/** Release of this package. */
export const PACKAGE_VERSION = "0.1.0";
/** Git release whose behaviour and formats this one follows. */
export const GIT_VERSION = "2.98.0";
export const VERSION_LINE = `git version ${GIT_VERSION} (git-ts ${PACKAGE_VERSION})`;
/** Sent to servers and to clients. */
export const DEFAULT_AGENT = `git/${GIT_VERSION}-git-ts`;
