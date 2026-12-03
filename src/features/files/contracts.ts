export interface FileOpenResult {
  ok: boolean;
  path: string;
  error?: { code: "PATH_INVALID" | "PATH_NOT_FOUND" | "PATH_NOT_FILE" | "OPEN_FAILED"; message: string };
}

export interface FileOpener {
  open(path: string): Promise<FileOpenResult>;
}

export interface TextWindow {
  startLine: number;
  lineCount?: number;
  offset?: number;
  maxChars: number;
}

export interface TextWindowResult {
  content: string;
  startLine: number;
  totalLines: number;
  offset: number;
  truncated: boolean;
  nextOffset?: number;
}

export interface AgentFiles {
  list(path: string, includeHidden: boolean, limit: number): Promise<{
    entries: { name: string; type: "directory" | "file" | "other" }[]; truncated: boolean;
  }>;
  readText(path: string, range: TextWindow, signal: AbortSignal): Promise<TextWindowResult | undefined>;
  writeText(path: string, text: string, mode: "create" | "replace"): Promise<boolean>;
  editText(path: string, oldText: string, newText: string, expectedMatches: number): Promise<{ changed: boolean; matches: number }>;
  move(source: string, target: string): Promise<void>;
  recoverableDelete(path: string): Promise<{ receiptId: string; recoveryPath: string } | undefined>;
}

export interface DocumentPaths {
  taskDirectory(current: string | undefined, requested?: string): Promise<string>;
  sourceFile(path: string): Promise<string>;
}

export interface ImageFiles {
  readImageBase64(path: string, signal: AbortSignal): Promise<string>;
}
