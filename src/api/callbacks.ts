export interface Login {
  username: string;
  password: string;
}
export interface LoginRequest {
  url: string;
  realm: string | null;
  /** The answer that was just refused, when this is a second try. */
  rejected: Login | null;
}
export interface Progress {
  title: string;
  done: number;
  /** 0 when nobody knows yet. */
  total: number;
  bytes?: number;
  finished: boolean;
  /** The other side of a connection is at work. */
  remote: boolean;
}
/** Asked for a login before any configured credential helper. Return null to go on to the helpers. */
export type CredentialCallback = (request: LoginRequest) => Promise<Login | null> | Login | null;
/** Told how far long work has come, whether or not a progress line is shown. */
export type ProgressCallback = (p: Progress) => void;
/** Told what the server of a remote says, such as where to open a pull request. One line at a time. */
export type RemoteMessageCallback = (line: string) => void;

/** What the caller wants to hear while git is at work. An error thrown by one of them calls the work off. */
export interface Callbacks {
  /** Asked for a login before the configured credential helpers. Null goes on to these. */
  onCredential?: CredentialCallback | undefined;
  /** Told how far long work has come. */
  onProgress?: ProgressCallback | undefined;
  /** Told what the server of a remote says, a line at a time. */
  onRemoteMessage?: RemoteMessageCallback | undefined;
}
