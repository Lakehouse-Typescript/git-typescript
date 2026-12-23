import type { Context } from "../context.js";
import type { Credential } from "../transport/credential.js";
import { fromText, toText, type BStr } from "../util/bytes.js";

/** Logins from the program we are part of, which goes before all helpers and looks after its answers itself. */
export class OwnerLogin {
  private given: { username: string; password: string } | null = null;
  private name: BStr | null = null;

  constructor(private readonly ctx: Context) {}

  /** Whether what we log in with comes from here. */
  get used(): boolean {
    return this.given !== null;
  }

  /** Ask for the first time or, after a refusal, again. False when it has nothing new to say. */
  async fill(c: Credential, realm: BStr | null): Promise<boolean> {
    const { onCredential } = this.ctx;
    if (!onCredential) return false;
    const rejected = this.given;
    this.given = null;
    if (rejected) c.username = this.name;
    this.name = c.username;
    const got = await onCredential({ url: toText(c.describe(true)), realm: realm === null ? null : toText(realm), rejected });
    if (!got || (got.username === rejected?.username && got.password === rejected.password)) return false;
    this.given = { username: got.username, password: got.password };
    c.username = fromText(got.username);
    c.password = fromText(got.password);
    return true;
  }
}
