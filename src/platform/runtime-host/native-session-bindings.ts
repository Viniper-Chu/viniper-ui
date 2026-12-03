import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { newSessionId } from "../../features/sessions/session-factory";

interface SessionBinding {
  pending?: true;
  harnessSessionId: string;
  providerId?: string;
  model?: string;
  agent?: string;
  updatedAt?: string;
}

/** Own the native-to-Harness identity and its version-1 disk representation. */
export class NativeSessionBindings {
  private committed = new Map<string, SessionBinding>();
  private staged = this.committed;
  private readonly owners = new Map<string, string | null>();
  private readonly edits = new Map<string, Promise<unknown>>();
  private readonly path: string;
  private writing?: Promise<void>;

  constructor(root: string) { this.path = join(root, "native-session-map.json"); }

  async load(): Promise<void> {
    let text: string;
    try { text = await readFile(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const stored = JSON.parse(text);
      if ((stored.version !== undefined && stored.version !== 1) || !stored.sessions ||
          typeof stored.sessions !== "object" || Array.isArray(stored.sessions)) throw new Error();
      const entries = Object.entries<SessionBinding>(stored.sessions);
      if (!entries.every(([, binding]) => typeof binding?.harnessSessionId === "string" && binding.harnessSessionId)) throw new Error();
      this.publish(new Map(entries));
      this.staged = this.committed;
    } catch {
      throw new Error("无法读取现有桌面会话映射，请检查 native-session-map.json 的格式或恢复备份。");
    }
  }

  private publish(snapshot: Map<string, SessionBinding>): void {
    this.committed = snapshot;
    this.owners.clear();
    for (const [id, binding] of snapshot) {
      const owner = binding.harnessSessionId;
      this.owners.set(owner, this.owners.has(owner) ? null : id);
    }
  }

  get(id: string): SessionBinding | undefined {
    const binding = this.committed.get(id);
    if (binding && this.owners.get(binding.harnessSessionId) !== id) {
      throw new Error("多个桌面会话指向同一段历史，原映射已保留。");
    }
    return binding;
  }

  entries(): [string, SessionBinding][] { return [...this.committed]; }

  nativeIdFor(harnessId: string): string {
    const id = this.owners.get(harnessId);
    return id && !this.committed.get(id)?.pending ? id : "";
  }

  async edit<T>(id: string, operation: () => Promise<T>, {flushPending = true} = {}): Promise<T> {
    if (!id) throw new Error("native session id is required");
    const preceding = this.edits.get(id) ?? Promise.resolve();
    const perform = async () => {
      if (flushPending) await this.flush();
      return operation();
    };
    const pending = preceding.then(perform, perform);
    this.edits.set(id, pending);
    try { return await pending; }
    finally { if (this.edits.get(id) === pending) this.edits.delete(id); }
  }

  /** Persist the identity before creation so a cold retry can finish the same assignment. */
  async reserve(id: string): Promise<string> {
    const existing = this.get(id);
    if (existing?.pending) return existing.harnessSessionId;
    const harnessSessionId = newSessionId("viniper");
    await this.replace(id, { harnessSessionId, pending: true });
    return harnessSessionId;
  }

  async confirm(id: string, route: SessionBinding): Promise<void> {
    const current = this.get(id);
    if (!current || current.harnessSessionId !== route.harnessSessionId) throw new Error("桌面会话归属已改变。");
    const {pending: _reserved, ...metadata} = current;
    await this.replace(id, {...metadata, ...route, updatedAt:new Date().toISOString()});
  }

  async replace(id: string, binding: SessionBinding | null): Promise<void> {
    const candidate = new Map(this.staged);
    if (binding) candidate.set(id, binding);
    else candidate.delete(id);
    this.staged = candidate;
    await this.flush();
  }

  private async flush(): Promise<void> {
    while (this.committed !== this.staged) {
      if (!this.writing) {
        const candidate = this.staged;
        const json = JSON.stringify({version: 1, sessions: Object.fromEntries(candidate)}, null, 2);
        this.writing = this.replaceFile(json).then(() => { this.publish(candidate); })
          .finally(() => { this.writing = undefined; });
      }
      await this.writing;
    }
  }

  private async replaceFile(json: string): Promise<void> {
    const temporary = join(dirname(this.path), ".viniper-map-" + randomUUID() + ".tmp");
    const handle = await open(temporary, "wx", 0o600);
    try {
      try { await handle.writeFile(json, "utf8"); }
      finally { await handle.close(); }
      await rename(temporary, this.path);
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}
