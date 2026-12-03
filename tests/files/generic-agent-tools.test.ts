import { NodeAgentFiles } from "../../src/platform/filesystem/node-agent-files";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFileTools } from "../../src/features/files/file-tools";

test("generic Viniper file tools expose absolute-path read/write/edit/move/delete consumers", async () => {
  const root = await mkdtemp(join(tmpdir(), "viniper-generic-tools-"));
  const recovery = join(root, "recovery");
  const path = join(root, "desktop.md");
  const moved = join(root, "moved.md");
  const tools = createFileTools({ open: async (value) => ({ ok: true, path: value }) }, new NodeAgentFiles(recovery));
  assert.deepEqual(tools.map((tool) => tool.name), ["file.open", "file.list", "file.read", "file.write", "file.edit", "file.move", "file.delete"]);
  const context = { sessionId: "s", runId: "r", signal: new AbortController().signal };
  const listed = await tools.find((tool) => tool.name === "file.list")!.execute({ id: "l", name: "file.list", summary: "list", readOnly: true, scope: "computer", input: { path: root } }, context);
  assert.equal(listed.isError, false);
  assert.deepEqual((listed.data as { entries: Array<unknown> }).entries, []);
  const write = await tools.find((tool) => tool.name === "file.write")!.execute({ id: "w", name: "file.write", summary: "write", readOnly: false, scope: "computer", input: { path, content: "alpha\n", mode: "create" } }, context);
  assert.equal(write.isError, false);
  const edit = await tools.find((tool) => tool.name === "file.edit")!.execute({ id: "e", name: "file.edit", summary: "edit", readOnly: false, scope: "computer", input: { path, oldText: "alpha", newText: "beta", expectedMatches: 1 } }, context);
  assert.equal(edit.isError, false);
  assert.equal(await readFile(path, "utf8"), "beta\n");
  const move = await tools.find((tool) => tool.name === "file.move")!.execute({ id: "m", name: "file.move", summary: "move", readOnly: false, scope: "computer", input: { sourcePath: path, targetPath: moved } }, context);
  assert.equal(move.isError, false);
  const remove = await tools.find((tool) => tool.name === "file.delete")!.execute({ id: "d", name: "file.delete", summary: "delete", readOnly: false, scope: "computer", input: { path: moved } }, context);
  assert.equal(remove.isError, false);
  await rm(root, { recursive: true, force: true });
});

test("text read returns a line window and resumes an exact UTF-8 text without dropping characters", async () => {
  const maintenance = join(process.cwd(), "codex", "运行残留");
  await mkdir(maintenance, { recursive: true });
  const root = await mkdtemp(join(maintenance, "file-window-"));
  try {
    const path = join(root, "中文 空格.md");
    const source = "标题\r\n甲😀乙\r\n保留的末行\n";
    await writeFile(path, source);
    const tool = createFileTools({ open: async (value) => ({ ok: true, path: value }) }, new NodeAgentFiles()).find((item) => item.name === "file.read")!;
    const read = async (input: Record<string, unknown>) => tool.execute({ id: "read", name: tool.name, summary: "read", readOnly: true, scope: "computer", input: { path, ...input } }, { sessionId: "s", runId: "r", signal: new AbortController().signal });
    const window = (await read({ startLine: 2, lineCount: 1 })).data as any;
    assert.equal(window.content, "甲😀乙\r\n");
    assert.equal(window.totalLines, 3);
    assert.equal(window.startLine, 2);
    assert.equal(window.truncated, true);
    assert.equal(((await read({ offset: window.nextOffset })).data as any).content, "保留的末行\n");
    let collected = "", offset = 0;
    while (true) {
      const chunk = (await read({ offset, maxChars: 2 })).data as any;
      assert.equal(chunk.content.includes("\uFFFD"), false);
      collected += chunk.content;
      if (!chunk.truncated) break;
      offset = chunk.nextOffset;
    }
    assert.equal(collected, source);
    assert.equal(((await read({ maxChars: source.length })).data as any).truncated, false);
    await writeFile(join(root, "文档.docx"), Buffer.from([80, 75, 0, 1]));
    assert.equal((await read({ path: join(root, "文档.docx") })).isError, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent create has one owner and tool operations declare the files they share", async t => {
  const root = await mkdtemp(join(tmpdir(), "file-ownership-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const path = join(root, "师生讲义.md"), next = join(root, "定稿.md");
  const tools = createFileTools({ open: async path => ({ok: true, path}) }, new NodeAgentFiles());
  const ctx = {sessionId: "s", runId: "r", signal: new AbortController().signal};
  const request = (name: string, input: Record<string, unknown>) => ({ id: "call", name, input, readOnly: false, scope: "computer" as const, summary: "" });
  const tool = (name: string) => tools.find(t => t.name === name)!;
  const attempts = await Promise.all(Array.from({length: 6}, (_, i) =>
    tool("file.write").execute(request("file.write", {path, content: "课件 " + i}), ctx)));
  const winners = attempts.flatMap((result, i) => result.isError ? [] : [i]);
  assert.equal(winners.length, 1);
  assert.equal(await readFile(path, "utf8"), "课件 " + winners[0]);
  assert.ok(attempts.every((result, i) => i === winners[0] || (result.data as {error:string}).error === "PATH_ALREADY_EXISTS"));
  for (const name of ["file.read", "file.list", "file.write", "file.edit", "file.delete"]) {
    assert.deepEqual(tool(name).resourceClaims?.(request(name, {path}), ctx), [{key: path, access: tool(name).readOnly ? "read" : "write"}]);
  }
  assert.deepEqual(tool("file.move").resourceClaims?.(request("file.move", {sourcePath:path, targetPath:next}), ctx),
    [{key:path, access:"write"}, {key:next, access:"write"}]);
  const listed = await tool("file.list").execute(request("file.list", {path: root, maxEntries: 1}), ctx);
  assert.equal((listed.data as {truncated:boolean}).truncated, false);
});

test("streamed text windows keep UTF-16 offsets, trailing lines and late binary detection", async t => {
  const root = await mkdtemp(join(tmpdir(), "file-text-window-"));
  t.after(() => rm(root, { recursive:true, force:true }));
  const file = join(root, "课件.txt"), files = new NodeAgentFiles();
  const signal = new AbortController().signal;
  const prefix = "a".repeat(65535), source = prefix + "🧮\r\n" + "中文\n" + "末行";
  await writeFile(file, source);
  const head = await files.readText(file, { startLine:1, maxChars:65536 }, signal);
  assert.equal(head?.content, prefix + "🧮");
  assert.equal(head.nextOffset, 65537);
  const row = await files.readText(file, { startLine:2, lineCount:1, maxChars:30 }, signal);
  assert.deepEqual(row, { content:"中文\n", startLine:2, totalLines:3, offset:65539, nextOffset:65542, truncated:true });
  const past = await files.readText(file, { startLine:7, maxChars:5 }, signal);
  assert.deepEqual(past, {content:"", startLine:3, totalLines:3, offset:source.length, truncated:false});
  await writeFile(file, source + "\n");
  assert.equal((await files.readText(file, {startLine:5, maxChars:4}, signal))?.startLine, 4);
  await writeFile(file, source + "\0");
  assert.equal(await files.readText(file, {startLine:1, maxChars:2}, signal), undefined);
});
