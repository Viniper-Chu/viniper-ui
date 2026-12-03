import { errorMessage } from "../../core/runtime-error-contracts";
import { extname, isAbsolute, resolve } from "node:path";
import { ToolRequest } from "../../core/contracts";
import { ToolExecutionContext, ToolExecutor, ToolResult } from "../tools/tool-registry";
import type { AgentFiles, FileOpener } from "./contracts";

/**
 * File tools deliberately use the same ToolRegistry/Application Port as
 * project tools, but accept absolute paths for the generic Agent.  They do
 * not bypass permission policy: every mutating operation is computer-scoped
 * and therefore remains approval-gated outside full access.
 */
export function createFileTools(opener: FileOpener, files: AgentFiles): ToolExecutor[] {
  return [
    new OpenFileTool(opener),
    new GenericFileListTool(files),
    new GenericFileReadTool(files),
    new GenericFileWriteTool(files),
    new GenericFileEditTool(files),
    new GenericFileMoveTool(files),
    new GenericFileDeleteTool(files),
  ];
}

class OpenFileTool implements ToolExecutor {
  readonly name = "file.open";
  readonly description = "用电脑已关联的原生应用打开一个绝对文件路径，例如桌面上的 PDF、图片或文档。";
  readonly readOnly = false;
  readonly authorizationScope = "computer" as const;
  readonly inputSchema = {
    type: "object" as const,
    properties: {
      path: { type: "string" as const, description: "要打开文件的绝对路径。" },
    },
    required: ["path"],
    additionalProperties: false,
  };

  constructor(private readonly opener: FileOpener) {}

  async execute(request: ToolRequest, _context: ToolExecutionContext): Promise<ToolResult> {
    const path = typeof request.input?.path === "string" ? request.input.path : "";
    const result = await this.opener.open(path);
    return {
      toolId: request.id,
      text: JSON.stringify(result),
      data: result,
      displayText: result.ok ? `已用系统默认应用打开：${result.path}` : result.error?.message ?? "文件未能打开。",
      isError: !result.ok,
    };
  }
}

abstract class GenericFileToolBase {
  readonly authorizationScope = "computer" as const;

  abstract readonly readOnly: boolean;
  constructor(protected readonly files: AgentFiles) {}

  resourceClaims(request: ToolRequest) {
    return this.claims([request.input?.path]);
  }

  protected claims(paths: unknown[]) {
    return paths.flatMap(path => typeof path === "string" && isAbsolute(path.trim())
      ? [{ key: resolve(path.trim()), access: this.readOnly ? "read" as const : "write" as const }]
      : []);
  }

  protected path(input: unknown, field = "path"): string {
    const value = input && typeof input === "object" ? (input as Record<string, unknown>)[field] : undefined;
    if (typeof value !== "string" || !value.trim() || !isAbsolute(value.trim())) {
      throw new Error(`${field} 需要绝对路径。`);
    }
    return resolve(value.trim());
  }

  protected result(request: ToolRequest, value: unknown, displayText: string, isError = false): ToolResult {
    return { toolId: request.id, text: JSON.stringify(value), data: value, displayText, isError };
  }
}

class GenericFileReadTool extends GenericFileToolBase implements ToolExecutor {
  readonly name = "file.read";
  readonly description = "读取绝对路径的 UTF-8 文本。局部修改用 startLine/lineCount 只读相关行；截断时用 nextOffset 作为 offset 续读。SQLite 数据库用 file.sqlite.inspect/query，DOCX 用 file.docx.inspect；本工具不能解析二进制文档。";
  readonly readOnly = true;
  readonly inputSchema = {
    type: "object" as const,
    properties: {
      path: { type: "string" as const },
      startLine: { type: "number" as const, minimum: 1, description: "从第几行开始，正整数，默认 1。" },
      lineCount: { type: "number" as const, minimum: 1, description: "本次需要的行数，正整数，例如 80。" },
      offset: { type: "number" as const, minimum: 0, description: "使用上次回执的 nextOffset 续读，优先于 startLine。" },
      maxChars: { type: "number" as const, minimum: 1 },
    },
    required: ["path"],
    additionalProperties: false,
  };

  async execute(request: ToolRequest, context: ToolExecutionContext): Promise<ToolResult> {
    try {
      const path = this.path(request.input);
      const input = request.input as Record<string, unknown>;
      const window = await this.files.readText(path, {
        startLine: integer(input.startLine, 1, 1),
        lineCount: input.lineCount === undefined ? undefined : integer(input.lineCount, 1, 1),
        offset: input.offset === undefined ? undefined : integer(input.offset, 0, 0),
        maxChars: Math.min(200_000, integer(input.maxChars, 40_000, 1)),
      }, context.signal);
      if (!window) return this.result(request, { ok: false, path, error: "TEXT_FILE_REQUIRED" }, "此文件不是纯文本，请使用对应文档、图片工具或本机解析程序。", true);
      return this.result(request, { ok: true, path, ...window },
        `已读取 ${path}（从第 ${window.startLine} 行，${window.content.length} 字符${window.truncated ? "，后续可续读" : ""}）。`);
    } catch (error) {
      return this.result(request, { ok: false, error: errorMessage(error) }, errorMessage(error), true);
    }
  }
}

class GenericFileListTool extends GenericFileToolBase implements ToolExecutor {
  readonly name = "file.list";
  readonly description = "列出指定绝对目录下的文件与子目录名称，不读取文件内容。";
  readonly readOnly = true;
  readonly inputSchema = {
    type: "object" as const,
    properties: {
      path: { type: "string" as const, description: "要列出的绝对目录路径。" },
      includeHidden: { type: "boolean" as const },
      maxEntries: { type: "number" as const },
    },
    required: ["path"],
    additionalProperties: false,
  };

  async execute(request: ToolRequest, _context: ToolExecutionContext): Promise<ToolResult> {
    try {
      const input = request.input as Record<string, unknown>;
      const path = this.path(input);
      const includeHidden = input.includeHidden === true;
      const maxEntries = Math.max(1, Math.min(2_000, Number(input.maxEntries ?? 500)));
      const listing = await this.files.list(path, includeHidden, maxEntries);
      return this.result(request, { ok: true, path, ...listing }, `已列出 ${path}（${listing.entries.length} 项）。`);
    } catch (error) {
      return this.result(request, { ok: false, error: errorMessage(error) }, errorMessage(error), true);
    }
  }
}

class GenericFileWriteTool extends GenericFileToolBase implements ToolExecutor {
  readonly name = "file.write";
  readonly description = "创建或替换指定绝对路径的 UTF-8 文本文件。";
  readonly readOnly = false;
  readonly inputSchema = {
    type: "object" as const,
    properties: { path: { type: "string" as const }, content: { type: "string" as const }, mode: { type: "string" as const, enum: ["create", "replace"] } },
    required: ["path", "content"],
    additionalProperties: false,
  };

  async execute(request: ToolRequest, _context: ToolExecutionContext): Promise<ToolResult> {
    try {
      const input = request.input as Record<string, unknown>;
      const path = this.path(input);
      if (needsStructuredTool(path)) return this.result(request, { ok: false, path, error: "STRUCTURED_FILE_REQUIRED" }, "此文件需要文档、图片或数据库工具，不能用纯文本覆盖。", true);
      const content = typeof input.content === "string" ? input.content : "";
      const mode = input.mode === "replace" ? "replace" : "create";
      if (!(await this.files.writeText(path, content, mode))) {
        return this.result(request, { ok: false, path, error: "PATH_ALREADY_EXISTS" }, "目标文件已存在。", true);
      }
      return this.result(request, { ok: true, path, bytes: Buffer.byteLength(content, "utf8"), mode }, `已写入 ${path}。`);
    } catch (error) {
      return this.result(request, { ok: false, error: errorMessage(error) }, errorMessage(error), true);
    }
  }
}

class GenericFileEditTool extends GenericFileToolBase implements ToolExecutor {
  readonly name = "file.edit";
  readonly description = "按明确 oldText/newText 编辑指定绝对路径的 UTF-8 文本文件。";
  readonly readOnly = false;
  readonly inputSchema = {
    type: "object" as const,
    properties: { path: { type: "string" as const }, oldText: { type: "string" as const }, newText: { type: "string" as const }, expectedMatches: { type: "number" as const } },
    required: ["path", "oldText", "newText"],
    additionalProperties: false,
  };

  async execute(request: ToolRequest, _context: ToolExecutionContext): Promise<ToolResult> {
    try {
      const input = request.input as Record<string, unknown>;
      const path = this.path(input);
      if (needsStructuredTool(path)) return this.result(request, { ok: false, path, error: "STRUCTURED_FILE_REQUIRED" }, "此文件需要专用工具，不能按纯文本替换。", true);
      const oldText = String(input.oldText ?? "");
      const newText = String(input.newText ?? "");
      const expected = Number.isInteger(input.expectedMatches) ? Number(input.expectedMatches) : 1;
      const { changed, matches } = await this.files.editText(path, oldText, newText, expected);
      if (!changed) return this.result(request, { ok: false, path, matches, error: "EDIT_CONFLICT" }, "编辑匹配数不符，未写入。", true);
      return this.result(request, { ok: true, path, matches }, `已编辑 ${path}。`);
    } catch (error) {
      return this.result(request, { ok: false, error: errorMessage(error) }, errorMessage(error), true);
    }
  }
}

class GenericFileMoveTool extends GenericFileToolBase implements ToolExecutor {
  readonly name = "file.move";
  readonly description = "移动指定绝对路径的文件。";
  readonly readOnly = false;
  readonly inputSchema = {
    type: "object" as const,
    properties: { sourcePath: { type: "string" as const }, targetPath: { type: "string" as const } },
    required: ["sourcePath", "targetPath"],
    additionalProperties: false,
  };

  resourceClaims(request: ToolRequest) {
    return this.claims([request.input?.sourcePath, request.input?.targetPath]);
  }

  async execute(request: ToolRequest, _context: ToolExecutionContext): Promise<ToolResult> {
    try {
      const input = request.input as Record<string, unknown>;
      const sourcePath = this.path(input, "sourcePath");
      const targetPath = this.path(input, "targetPath");
      await this.files.move(sourcePath, targetPath);
      return this.result(request, { ok: true, sourcePath, targetPath }, `已移动文件到 ${targetPath}。`);
    } catch (error) {
      return this.result(request, { ok: false, error: errorMessage(error) }, errorMessage(error), true);
    }
  }
}

class GenericFileDeleteTool extends GenericFileToolBase implements ToolExecutor {
  readonly name = "file.delete";
  readonly description = "可恢复地删除指定绝对路径文件；回执可用于恢复。";
  readonly readOnly = false;
  readonly inputSchema = {
    type: "object" as const,
    properties: { path: { type: "string" as const } },
    required: ["path"],
    additionalProperties: false,
  };

  async execute(request: ToolRequest, _context: ToolExecutionContext): Promise<ToolResult> {
    try {
      const path = this.path(request.input);
      const receipt = await this.files.recoverableDelete(path);
      if (!receipt) return this.result(request, { ok: false, path, error: "RECOVERY_UNAVAILABLE" }, "当前会话没有可恢复删除目录。", true);
      return this.result(request, { ok: true, path, ...receipt }, `已可恢复删除 ${path}。`);
    } catch (error) {
      return this.result(request, { ok: false, error: errorMessage(error) }, errorMessage(error), true);
    }
  }
}


function integer(value: unknown, fallback: number, minimum: number): number {
  return Number.isInteger(value) && Number(value) >= minimum ? Number(value) : fallback;
}

function needsStructuredTool(path: string): boolean {
  return /^\.(docx?|xlsx?|pptx?|pdf|sqlite3?|db|png|jpe?g|webp|gif|zip)$/iu.test(extname(path));
}
