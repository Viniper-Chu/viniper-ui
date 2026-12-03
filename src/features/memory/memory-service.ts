import { DEFAULT_PRODUCT_SETTINGS } from "../../core/cp7-contracts";
import { SerialOperations } from "../../core/serial-operations";
import { sameProjectRoot } from "../../core/project-root";
import { cloneJson } from "../../core/json-snapshot";
import { MemoryCreateInput, MemoryEntry, MemorySnapshot } from "../../core/memory-contracts";
import { MemoryPersistence } from "../../core/ports";
import { newId } from "../../core/ids";

const DAY_MS = 86_400_000;
const SOFT_CAPACITY = 200;

export class MemoryService {
  private readonly writes = new SerialOperations();
  private readonly used = new Set<string>();
  private readonly entries = new Map<string, MemoryEntry>();

  constructor(
    private readonly persistence?: MemoryPersistence,
    private readonly now: () => number = Date.now,
    private readonly staleDays: () => number = () => DEFAULT_PRODUCT_SETTINGS.memoryStaleDays,
  ) {}

  async initialize(): Promise<void> {
    for (const stored of await this.persistence?.loadMemoryEntries() ?? []) {
      const entry = cloneJson(stored);
      if (entry.status === "deleted") entry.text = "";
      this.entries.set(entry.id, entry);
    }
  }

  snapshot(): MemorySnapshot {
    const cutoff = this.ageCutoff(this.now());
    return {
      entries: [...this.entries.values()].map(entry => this.view(entry, cutoff)),
      capacityWarning: [...this.entries.values()].filter((entry) => entry.status !== "deleted").length >= SOFT_CAPACITY,
      capacity: SOFT_CAPACITY,
    };
  }

  async create(input: MemoryCreateInput): Promise<MemoryEntry> {
    const text = input.text.trim();
    if (!text) throw new Error("记忆内容不能为空。");
    const timestamp = this.now();
    const entry: MemoryEntry = {
      id: newId("memory"),
      scope: input.scope,
      source: input.source,
      text,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      useCount: 0,
      status: "active",
      stale: false,
    };
    return this.writes.run(async () => {
      await this.persistence?.upsertMemoryEntries([entry]);
      this.entries.set(entry.id, entry);
      return cloneJson(entry);
    });
  }

  async update(id: string, text: string): Promise<boolean> {
    const next = text.trim();
    if (!next) return false;
    return this.edit(id, { text: next, stale: false, staleReason: undefined });
  }

  setEnabled(id: string, enabled: boolean): Promise<boolean> {
    return this.edit(id, { status: enabled ? "active" : "disabled" });
  }

  markConflict(id: string, conflict = true): Promise<boolean> {
    return this.edit(id, { stale: conflict, staleReason: conflict ? "conflict" : undefined });
  }

  delete(id: string): Promise<boolean> {
    return this.edit(id, { status: "deleted", text: "" });
  }

  private edit(id: string, change: Partial<Pick<MemoryEntry, "text" | "status" | "stale" | "staleReason">>): Promise<boolean> {
    return this.writes.run(async () => {
      const current = this.entries.get(id);
      if (!current || current.status === "deleted") return false;
      const patch = { ...change, updatedAt: this.now() };
      await this.persistence?.upsertMemoryEntries([{ ...current, ...patch }]);
      // A retrieval during persistence may have advanced the independent usage counters.
      Object.assign(current, patch);
      return true;
    });
  }

  selectForInjection(input: {
    sessionId?: string;
    projectRoot?: string;
    queryText?: string;
    enabled?: boolean;
    maxEntries?: number;
    maxChars?: number;
    /**
     * Automatic assistant captures already exist in canonical conversation
     * history.  Re-injecting them ahead of that history rewrites the system
     * prefix on every run and duplicates model-authored text.
     */
    excludeAutomaticSessionCapture?: boolean;
  }): MemoryEntry[] {
    if (input.enabled === false) return [];
    const usedAt = this.now();
    const cutoff = this.ageCutoff(usedAt);
    const selected: MemoryEntry[] = [];
    const queryTerms = relevanceTerms(input.queryText ?? "");
    const maxEntries = Math.min(20, Math.max(1, Math.floor(input.maxEntries ?? 8)));
    const maxChars = Math.min(12_000, Math.max(256, Math.floor(input.maxChars ?? 4_000)));
    let selectedChars = 0;
    for (const entry of this.entries.values()) {
      if (entry.status !== "active" || this.isStale(entry, cutoff)) continue;
      if (input.excludeAutomaticSessionCapture && entry.source === "session-auto") continue;
      if (entry.scope === "session-auto" && entry.sessionId !== input.sessionId) continue;
      if (entry.scope === "project" && !sameProjectRoot(entry.projectRoot, input.projectRoot)) continue;
      if (queryTerms.length > 0 && !isRelevant(entry.text, queryTerms)) continue;
      if (selected.length >= maxEntries || selectedChars + entry.text.length > maxChars) continue;
      entry.lastUsedAt = usedAt;
      entry.useCount += 1;
      if (this.persistence) this.used.add(entry.id);
      selected.push(this.view(entry, cutoff));
      selectedChars += entry.text.length;
    }
    if (this.used.size) {
      // A failed count write remains pending for the next retrieval or the shutdown barrier.
      void this.flush().catch(() => {});
    }
    return selected;
  }

  async captureSession(sessionId: string, projectRoot: string | undefined, text: string): Promise<MemoryEntry> {
    return this.create({
      scope: "session-auto",
      source: "session-auto",
      text,
      sessionId,
      ...(projectRoot ? { projectRoot } : {}),
    });
  }

  private ageCutoff(now: number): number {
    const days = this.staleDays();
    return days > 0 ? now - days * DAY_MS : Number.NEGATIVE_INFINITY;
  }

  private isStale(entry: MemoryEntry, cutoff: number): boolean {
    if (entry.stale && entry.staleReason !== "age") return true;
    const lastActivity = Math.max(entry.createdAt, entry.updatedAt, entry.lastUsedAt ?? 0);
    return entry.scope !== "session-auto" && entry.status === "active" && lastActivity <= cutoff;
  }

  private view(entry: MemoryEntry, cutoff: number): MemoryEntry {
    const result = cloneJson(entry);
    result.stale = this.isStale(entry, cutoff);
    if (!result.stale) delete result.staleReason;
    else if (!entry.stale || entry.staleReason === "age") result.staleReason = "age";
    return result;
  }

  flush(): Promise<void> {
    return this.writes.run(async () => {
      if (!this.used.size) return;
      const batch = [...this.used].map(id => cloneJson(this.entries.get(id)!));
      await this.persistence?.upsertMemoryEntries(batch);
      for (const entry of batch) {
        if (this.entries.get(entry.id)?.useCount === entry.useCount) this.used.delete(entry.id);
      }
    });
  }
}

function relevanceTerms(text: string): string[] {
  const normalized = text.toLocaleLowerCase().normalize("NFKC");
  const latin = normalized.match(/[a-z0-9_./-]{3,}/gu) ?? [];
  const han = normalized.match(/[\p{Script=Han}]{2,}/gu) ?? [];
  const hanWindows = han.flatMap((value) => value.length <= 4
    ? [value]
    : Array.from({ length: value.length - 2 }, (_, index) => value.slice(index, index + 3)));
  return [...new Set([...latin, ...hanWindows])].slice(0, 64);
}

function isRelevant(memoryText: string, queryTerms: string[]): boolean {
  const normalized = memoryText.toLocaleLowerCase().normalize("NFKC");
  return queryTerms.some((term) => normalized.includes(term));
}
