import { NodeAgentFiles } from "../../src/platform/filesystem/node-agent-files";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createLocalImageTool } from "../../src/features/files/local-image-tool";

test("a local image request reads only supported sizes and keeps historical upload names usable", async t => {
  const root = await fs.mkdtemp(join(process.cwd(), "codex", "运行残留", "vision-file-"));
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  const images: string[] = [];
  const tool = createLocalImageTool(new NodeAgentFiles());
  const context = {sessionId:"s", runId:"r", signal:new AbortController().signal,
    analyzeImage: async (image: string) => { images.push(image); return {text:"题图"}; },
    providerSnapshot:{providerId:"vision", profileId:"vision", modelId:"image"}};
  const inspect = (path: string) => tool.execute({ id:"image", name:tool.name, input:{path,prompt:"读取题图"}, readOnly:true, scope:"computer", summary:"" }, context);
  const legacy = join(root, "123456789a_png"), large = join(root, "大图.png");
  const png = Buffer.from("iVBORw0KGgo=", "base64");
  await fs.writeFile(legacy, png);
  assert.equal((await inspect(legacy)).displayText, "题图");
  assert.deepEqual(images, ["data:image/png;base64," + png.toString("base64")]);
  await fs.writeFile(large, "");
  await fs.truncate(large, 8 * 1024 * 1024 + 1);
  const read = t.mock.method(fs, "readFile");
  const rejected = await inspect(large);
  assert.equal(rejected.isError, true);
  assert.match(rejected.displayText ?? "", /8 MiB/);
  assert.equal(read.mock.callCount(), 0, "size must be checked before reading the entire file");
  assert.equal(images.length, 1);
});
