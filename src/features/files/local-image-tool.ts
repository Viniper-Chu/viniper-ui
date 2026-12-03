import { errorMessage } from "../../core/runtime-error-contracts";
import type { ImageFiles } from "./contracts";
import { basename, extname, isAbsolute } from "node:path";
import { ToolExecutor } from "../tools/tool-registry";

export function createLocalImageTool(files: ImageFiles): ToolExecutor {
  return {
    name: "file.image.analyze", readOnly: true, authorizationScope: "computer",
    description: "使用当前本机视觉模型读取一张指定图片，只回答 prompt 中的问题；不加载另一个模型。不清晰处须说明。",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "PNG/JPEG/WebP 的绝对路径。" }, prompt: { type: "string", description: "需要读取的具体内容或问题。" } }, required: ["path", "prompt"], additionalProperties: false },
    resourceClaims(request) {
      const path = request.input?.path;
      return typeof path === "string" && isAbsolute(path) ? [{ key: path, access: "read" }] : [];
    },
    async execute(request, context) {
      try {
        const path = String(request.input?.path ?? "");
        // Older uploads with an all-Chinese stem were stored as "<10 hex>_png".
        const legacy = /^[0-9a-f]{10}_(png|jpe?g|webp)$/i.exec(basename(path));
        const extension = legacy ? "." + legacy[1].toLowerCase() : extname(path).toLowerCase();
        const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" } as Record<string, string>)[extension];
        if (!isAbsolute(path) || !mime) throw new Error("请提供 PNG/JPEG/WebP 图片的绝对路径。");
        if (!context.providerSnapshot) throw new Error("缺少本轮模型连接。");
        if (!context.analyzeImage) throw new Error("当前模型连接未声明本机图像能力。");
        const image = await files.readImageBase64(path, context.signal);
        const result = await context.analyzeImage(`data:${mime};base64,${image}`, String(request.input?.prompt));
        const data = { ok: true, path, ...result };
        return { toolId: request.id, text: JSON.stringify(data), data, displayText: result.text, providerUsage: result.usage };
      } catch (error) {
        const text = errorMessage(error);
        return { toolId: request.id, text: JSON.stringify({ ok: false, error: text }), displayText: text, isError: true, cancelled: context.signal.aborted };
      }
    },
  };
}
