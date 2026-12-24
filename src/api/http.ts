export interface HttpHandlerOptions {
  /** Directory with the repositories that are served. */
  root: string;
  /** Part of the URL path that comes before the path of a repository, such as "/git". */
  prefix?: string;
  /** Serve every repository, not only those with a file git-daemon-export-ok. */
  exportAll?: boolean;
  /**
   * Who sends a request; null for a guest. Guests may fetch, and named users may push too, unless a repository says
   * otherwise. A guest who pushes is asked for a login. An answer, such as one with status 401, turns the request down.
   */
  user?: (request: Request) => string | null | Response | Promise<string | null | Response>;
  /** Gets what a server would write to its log. */
  log?: (text: string) => void;
}

export type HttpHandler = (request: Request) => Promise<Response>;
