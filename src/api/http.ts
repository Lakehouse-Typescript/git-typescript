/** Somebody asks for something in a repository. */
export interface AccessRequest {
  /** Null for a guest. */
  user: string | null;
  /** Path of the repository below `root`, such as "team/app.git". */
  repository: string;
  action: "fetch" | "push";
  request: Request;
}
export interface ReceivedUpdate {
  /** Full name of the ref, such as "refs/heads/main". */
  ref: string;
  /** Null for a ref that is new. */
  oldOid: string | null;
  /** Null for a ref that went away. */
  newOid: string | null;
}
export interface ReceivedPush {
  user: string | null;
  repository: string;
  updates: ReceivedUpdate[];
}

export interface HttpHandlerOptions {
  /** Directory with the repositories that are served. */
  root: string;
  /** Part of the URL path that comes before the path of a repository, such as "/git". */
  prefix?: string | undefined;
  /** Serve every repository, not only those with a file git-daemon-export-ok. */
  exportAll?: boolean | undefined;
  /**
   * Who sends a request; null for a guest. Guests may fetch, and named users may push too, unless a repository says
   * otherwise. A guest who pushes is asked for a login. An answer, such as one with status 401, turns the request down.
   */
  user?: ((request: Request) => string | null | Response | Promise<string | null | Response>) | undefined;
  /**
   * Whether somebody may fetch from a repository or push to it. This alone decides then, for every repository below
   * `root`. False asks guests for a login and tells users that access is denied. An answer is sent as it is.
   */
  authorize?: ((access: AccessRequest) => boolean | Response | Promise<boolean | Response>) | undefined;
  /** Told about every push that has changed something, once that has happened. What it throws goes to `log`. */
  onPush?: ((push: ReceivedPush) => void | Promise<void>) | undefined;
  /** Gets what a server would write to its log. */
  log?: ((text: string) => void) | undefined;
}

export type HttpHandler = (request: Request) => Promise<Response>;
