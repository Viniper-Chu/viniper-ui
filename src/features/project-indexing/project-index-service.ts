import { sameProjectRoot } from "../../core/project-root";
import { SerialOperations } from "../../core/serial-operations";
import { cloneJson } from "../../core/json-snapshot";
import { resolve } from "node:path";
import { ProjectIndexFiles, ProjectIndexScope, ProjectIndexRecord, ProjectIndexResult, ProjectIndexSnapshot } from "../../core/project-index-contracts";
import { ProjectIndexPersistence } from "../../core/ports";

const FILE_POLICY_VERSION = 1;
const SEARCH_LIMIT = 100;
const DEFAULT_SNAPSHOT: ProjectIndexSnapshot = {
  explicit: false,
  status: "disabled",
  revision: 0,
  records: [],
  stalePaths: [],
  semantic: { enabled: false, available: false },
  checkpoint: { processed: 0, total: 0 },
  source: "index",
};

type IndexJob = {
  state: Omit<ProjectIndexSnapshot, "pendingPaths">;
  remaining?: string[];
  fileScope?: ProjectIndexScope;
  discovery?: Promise<void>;
  operations: SerialOperations;
};

function indexJob(snapshot: ProjectIndexSnapshot): IndexJob {
  const {pendingPaths, ...state} = cloneJson(snapshot);
  return {state, remaining: pendingPaths?.reverse(), operations: new SerialOperations()};
}

function project(job: IndexJob): ProjectIndexSnapshot {
  return {...cloneJson(job.state), ...(job.remaining ? {pendingPaths: [...job.remaining].reverse()} : {})};
}

export class ProjectIndexService {
  private job = indexJob(DEFAULT_SNAPSHOT);
  private readonly writes = new SerialOperations();

  constructor(private readonly files: ProjectIndexFiles, private readonly persistence?: ProjectIndexPersistence, private readonly semanticAvailable = false) {}

  async initialize(): Promise<void> {
    const stored = await this.persistence?.loadLatestProjectIndexSnapshot();
    if (!stored) return;
    const {filePolicyVersion, fileScope, ...latest} = stored;
    this.job = indexJob(latest);
    const state = this.job.state;
    if (state.status === "indexing") state.status = "paused";
    if (!latest.explicit || !latest.projectRoot) return;
    this.job.fileScope = await this.files.indexScope();
    if (filePolicyVersion === FILE_POLICY_VERSION && JSON.stringify(fileScope) === JSON.stringify(this.job.fileScope)) return;
    // A legacy cache predates the selected project's managed/private path boundary.
    // Revalidate only its stored documents, keeping a paused build paused.
    let paths;
    try { paths = new Set(await this.files.listIndexPaths(latest.projectRoot)); }
    catch {
      state.records = [];
      state.stalePaths = [];
      state.status = "paused";
      state.checkpoint = {processed: 0, total: 0};
      this.job.remaining = undefined;
      return;
    }
    state.records = [];
    for (const prior of latest.records) {
      if (!paths.has(prior.path)) continue;
      const record = await this.readRecord(latest.projectRoot, prior.path);
      if (record) state.records.push(record);
    }
    state.stalePaths = state.stalePaths.filter(path => paths.has(path));
    this.job.remaining = this.job.remaining?.filter(path => paths.has(path));
    const processed = Math.max(0, state.checkpoint.processed - (latest.records.length - state.records.length));
    state.checkpoint = {processed, total: processed + (this.job.remaining?.length ?? 0)};
    state.revision++;
    await this.persist(this.job);
  }

  snapshot(): ProjectIndexSnapshot { return project(this.job); }

  async build(projectRoot: string, explicit: boolean): Promise<ProjectIndexSnapshot> {
    const revision = this.job.state.revision + 1;
    if (this.job.state.status === "indexing") this.job.state.status = "paused";
    const job = indexJob({...DEFAULT_SNAPSHOT, revision});
    this.job = job;
    if (!explicit) {
      await this.persist(job);
      return project(job);
    }
    const root = resolve(projectRoot);
    Object.assign(job.state, {projectRoot: root, explicit, status: "indexing"});
    job.state.semantic.available = this.semanticAvailable;
    job.discovery = (async () => {
      job.fileScope = await this.files.indexScope();
      const paths = await this.files.listIndexPaths(root);
      job.remaining = paths.reverse();
      job.state.checkpoint.total = paths.length;
    })();
    return this.scan(job);
  }

  private enqueue(job: IndexJob, operation: () => Promise<void>): Promise<ProjectIndexSnapshot> {
    return job.operations.run(async () => {
      await operation();
      return project(job);
    });
  }

  private scan(job: IndexJob): Promise<ProjectIndexSnapshot> {
    return this.enqueue(job, async () => {
      const state = job.state;
      try {
        await job.discovery;
        while (job === this.job && state.status === "indexing" && job.remaining?.length) {
          // A pause checkpoint still owns the current path until its record has been committed.
          const path = job.remaining.at(-1)!;
          const record = await this.readRecord(state.projectRoot!, path);
          if (job !== this.job || state.status !== "indexing") break;
          job.remaining.pop();
          if (record) state.records.push(record);
          state.checkpoint.processed++;
        }
        if (job === this.job && !job.remaining?.length) state.status = "ready";
      } catch (error) {
        if (job === this.job) {
          state.status = "failed";
          await this.persist(job);
        }
        throw error;
      }
      await this.persist(job);
    });
  }

  indexFile(root: string, path: string): Promise<ProjectIndexSnapshot> { return this.updatePaths(root, undefined, path); }

  markDeleted(root: string, path: string): Promise<ProjectIndexSnapshot> { return this.updatePaths(root, path); }

  markRenamed(root: string, oldPath: string, newPath: string): Promise<ProjectIndexSnapshot> {
    return this.updatePaths(root, oldPath, newPath);
  }

  private async updatePaths(root: string, removed?: string, updated?: string): Promise<ProjectIndexSnapshot> {
    const job = this.job, state = job.state;
    if (!state.explicit || !sameProjectRoot(state.projectRoot, root && resolve(root))) return project(job);
    return this.enqueue(job, async () => {
      if (job !== this.job) return;
      const oldPath = removed === undefined ? undefined : normalizeRelative(removed);
      const newPath = updated === undefined ? undefined : normalizeRelative(updated);
      const record = newPath === undefined ? undefined : await this.readRecord(state.projectRoot!, newPath);
      if (this.job !== job) return;
      const touched = (path: string) => path === oldPath || path === newPath;
      state.records = state.records.filter(item => !touched(item.path));
      if (record) state.records.push(record);
      state.stalePaths = state.stalePaths.filter(path => !touched(path));
      if (oldPath !== undefined && oldPath !== newPath) state.stalePaths.push(oldPath);
      if (job.remaining?.length) {
        const before = job.remaining.length;
        job.remaining = job.remaining.filter(path => !touched(path));
        state.checkpoint.processed += before - job.remaining.length;
      }
      state.revision++;
      await this.persist(job);
    });
  }

  async search(projectRoot: string, query: string, scope: "indexed" | "selected-project" = "indexed"): Promise<ProjectIndexResult> {
    const job = this.job, state = job.state;
    const useIndex = state.explicit && sameProjectRoot(state.projectRoot, projectRoot && resolve(projectRoot)) && state.status !== "disabled";
    if (!projectRoot.trim() || (!useIndex && scope !== "selected-project")) {
      return { results: [], source: "live-fallback", truncated: false };
    }
    const needle = query.trim().toLocaleLowerCase("zh-CN");
    const matches = new Map<string, ProjectMatch>();
    const append = (record: ProjectIndexRecord, source: ProjectMatch["source"]) => {
      for (const hit of recordMatches(record, needle, source)) {
        const key = JSON.stringify([hit.path, hit.match, hit.snippet]);
        if (!matches.has(key)) matches.set(key, hit);
        if (matches.size > SEARCH_LIMIT) break;
      }
    };
    const stale = new Set(useIndex ? state.stalePaths : []);
    for (const record of useIndex ? state.records : []) {
      if (!record.stale && !stale.has(record.path)) append(record, "index");
      if (matches.size > SEARCH_LIMIT) break;
    }
    let source: ProjectIndexResult["source"] = "index";
    if (matches.size <= SEARCH_LIMIT && (!matches.size || stale.size || state.status !== "ready")) {
      source = "live-fallback";
      for (const path of await this.files.listIndexPaths(projectRoot)) {
        if (useIndex && job !== this.job) break;
        const record = await this.readRecord(projectRoot, path);
        if (record) append(record, "live");
        if (matches.size > SEARCH_LIMIT) break;
      }
    }
    if (useIndex && job !== this.job) return {results: [], source: "live-fallback", truncated: false};
    return {results: [...matches.values()].slice(0, SEARCH_LIMIT), source, truncated: matches.size > SEARCH_LIMIT};
  }

  async setSemanticEnabled(enabled: boolean): Promise<ProjectIndexSnapshot> {
    const job = this.job;
    job.state.semantic = { enabled: enabled && this.semanticAvailable, available: this.semanticAvailable };
    job.state.revision++;
    await this.persist(job);
    return project(job);
  }

  async pause(): Promise<ProjectIndexSnapshot> {
    const job = this.job;
    if (job.state.status === "indexing") job.state.status = "paused";
    job.state.revision++;
    await this.persist(job);
    return project(job);
  }

  async resume(): Promise<ProjectIndexSnapshot> {
    const job = this.job;
    if (job.state.status !== "paused") return project(job);
    if (!job.remaining && job.state.projectRoot) return this.build(job.state.projectRoot, true);
    job.state.status = "indexing";
    job.state.revision++;
    return this.scan(job);
  }

  private async readRecord(root: string, path: string): Promise<ProjectIndexRecord | undefined> {
    const file = await this.files.readIndexFile(root, path);
    if (!file) return undefined;
    const symbols = [...file.text.matchAll(/\b(?:export\s+)?(?:function|class|interface|const|let|type)\s+([\w\u4e00-\u9fff$]+)/gu)]
      .map(match => match[1]);
    return {...file, symbols, stale: false};
  }

  private async persist(job: IndexJob): Promise<void> {
    if (job !== this.job || !this.persistence) return;
    if (job.state.status === "indexing" || job.state.status === "paused") await job.discovery;
    if (job !== this.job) return;
    const snapshot = project(job);
    await this.writes.run(() => this.persistence!.saveProjectIndexSnapshot({...snapshot, filePolicyVersion: FILE_POLICY_VERSION, fileScope: job.fileScope}));
  }
}

function normalizeRelative(path: string): string {
  return path.replace(/[\\]+/gu, "/").replace(/^\.\//u, "");
}

type ProjectMatch = ProjectIndexResult["results"][number];

function* recordMatches(record: ProjectIndexRecord, needle: string, source: ProjectMatch["source"]): Iterable<ProjectMatch> {
  const includes = (value: string) => value.toLocaleLowerCase("zh-CN").includes(needle);
  const {path} = record;
  if (includes(path)) yield {path, match: "path", snippet: path, source};
  const symbol = record.symbols.find(includes);
  if (symbol) yield {path, match: "symbol", snippet: symbol, source};
  const line = record.text.split(/\r?\n/u).find(includes);
  if (line) yield {path, match: "text", snippet: line.slice(0, 240), source};
}
