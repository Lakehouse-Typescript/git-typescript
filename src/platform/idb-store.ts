import type { FsChange, MemoryFileSystem } from "./memory-fs.js";

/** Keeps a memory file system in IndexedDB, saving in the background shortly after each change. */
export class IndexedDbStore {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private failure: unknown = null;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly fs: MemoryFileSystem,
    private readonly delayMs: number,
  ) {}

  /** Load what was kept under `name` into `fs`, then keep it up to date. */
  static async attach(fs: MemoryFileSystem, name: string, o: { delayMs?: number } = {}): Promise<IndexedDbStore> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("nodes", { keyPath: "ino" });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const kept = await new Promise<FsChange[]>((resolve, reject) => {
      const r = db.transaction("nodes").objectStore("nodes").getAll();
      r.onsuccess = () => resolve(r.result as FsChange[]);
      r.onerror = () => reject(r.error);
    });
    if (kept.length) fs.load(kept);
    const s = new IndexedDbStore(db, fs, o.delayMs ?? 50);
    fs.watch(() => s.schedule());
    if (!kept.length) s.schedule();
    return s;
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      void this.save();
    }, this.delayMs);
  }
  private save(): Promise<void> {
    const changes = this.fs.takeChanges();
    if (!changes.length) return this.saving;
    this.saving = this.saving
      .then(
        () =>
          new Promise<void>((resolve, reject) => {
            // One transaction per save, so a page that closes midway leaves the previous state intact.
            const t = this.db.transaction("nodes", "readwrite", { durability: "relaxed" });
            const s = t.objectStore("nodes");
            for (const c of changes) {
              if (c.type === "gone") s.delete(c.ino);
              else s.put(c);
            }
            t.oncomplete = () => resolve();
            t.onerror = () => reject(t.error);
            t.onabort = () => reject(t.error);
          }),
      )
      .catch((e: unknown) => {
        this.failure = e;
      });
    return this.saving;
  }
  /** Resolves once everything written so far is stored. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.save();
    if (this.failure) {
      const e = this.failure;
      this.failure = null;
      throw e;
    }
  }
  async close(): Promise<void> {
    this.fs.watch(null);
    await this.flush();
    this.db.close();
  }
}
