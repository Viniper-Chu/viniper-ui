import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("host JSON publication preserves existing formats, isolates overlapping writes, and cleans failed writes", async () => {
  const residue = join(process.cwd(), "codex", "运行残留");
  await mkdir(residue, { recursive: true });
  const root = await mkdtemp(join(residue, "host-files-"));
  const script = `
import os, pathlib, sys
sys.path.insert(0, sys.argv[1])
from atomic_file import atomic_text_writer, write_json
p = pathlib.Path(sys.argv[2]) / 'subdir' / 'records.json'
write_json(p, {'中文': 3}, compact=True)
assert p.read_text('utf-8') == '{"中文":3}'
with atomic_text_writer(p) as later:
    later.write('complete')
    write_json(p, {'中文': 3}, trailing_newline=True)
    assert p.read_text('utf-8') == '{\\n  "中文": 3\\n}\\n'
assert p.read_text('utf-8') == 'complete'
try:
    write_json(p, {'nested': object()})
except TypeError:
    pass
else:
    raise AssertionError('unsupported value must fail')
assert p.read_text('utf-8') == 'complete'
assert list(p.parent.iterdir()) == [p]
`;
  try {
    const result = spawnSync(process.platform === "win32" ? "python" : "python3",
      ["-I", "-B", "-c", script, join(process.cwd(), "resources/viniper-ui"), root], { encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
