import { NodeAgentFiles } from "../../src/platform/filesystem/node-agent-files";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFileTools } from "../../src/features/files/file-tools";
import { WindowsFileOpener } from "../../src/platform/process/windows-file-opener";

test("file.open is a computer-scoped managed tool and reports the native opener result", async () => {
  const opened: string[] = [];
  const [tool] = createFileTools({
    async open(path) {
      opened.push(path);
      return { ok: true, path };
    },
  }, new NodeAgentFiles());
  assert.equal(tool.name, "file.open");
  assert.equal(tool.authorizationScope, "computer");
  assert.equal(tool.readOnly, false);
  const result = await tool.execute({
    id: "open-1",
    name: "file.open",
    summary: "打开文件",
    readOnly: false,
    scope: "computer",
    input: { path: "D:\\fixture.pdf" },
  }, {
    sessionId: "session-a",
    runId: "run-a",
    signal: new AbortController().signal,
  });
  assert.deepEqual(opened, ["D:\\fixture.pdf"]);
  assert.equal(result.isError, false);
  assert.match(result.displayText ?? "", /系统默认应用打开/u);
});

test("file opener rejects a relative path before starting any operating-system process", async () => {
  const result = await new WindowsFileOpener().open("relative.pdf");
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "PATH_INVALID");
});
