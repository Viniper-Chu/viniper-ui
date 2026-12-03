import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NativeSessionBindings } from "../../src/platform/runtime-host/native-session-bindings";

test("native identities survive a failed replacement and retry with their legacy metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-map-"));
  const file = join(root, "native-session-map.json");
  const original = {harnessSessionId: "existing", agent: "old-app", extra: "retained"};
  try {
    await writeFile(file, JSON.stringify({sessions: {"old-native": original}}));
    const bindings = new NativeSessionBindings(root);
    await bindings.load();
    await rm(file);
    await mkdir(file);
    const next = {harnessSessionId: "allocated-once"};
    await assert.rejects(bindings.edit("draft", () => bindings.replace("draft", next)));
    assert.equal(bindings.get("draft"), undefined, "readers must not expose a rejected binding");
    assert.equal(bindings.nativeIdFor(next.harnessSessionId), "");
    assert.deepEqual(bindings.entries(), [["old-native", original]]);
    assert.deepEqual(await readdir(root), ["native-session-map.json"]);
    await rm(file, {recursive: true});
    const retried = await bindings.edit("draft", async () => bindings.get("draft"));
    assert.deepEqual(retried, next);
    const restored = new NativeSessionBindings(root);
    await restored.load();
    assert.equal(restored.nativeIdFor(next.harnessSessionId), "draft");
    assert.deepEqual(restored.get("old-native"), original);
    assert.equal(JSON.parse(await readFile(file, "utf8")).version, 1);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("ambiguous legacy aliases stay unassigned and cannot target the same history", async () => {
  const root = await mkdtemp(join(tmpdir(),"native-aliases-"));
  const file = join(root,"native-session-map.json");
  try {
    const original = JSON.stringify({version:1,sessions:{a:{harnessSessionId:"shared"},b:{harnessSessionId:"shared"},other:{harnessSessionId:"unique"}}});
    await writeFile(file,original);
    const bindings = new NativeSessionBindings(root);
    await bindings.load();
    assert.equal(bindings.nativeIdFor("shared"),"");
    assert.throws(()=>bindings.get("a"),/多个桌面会话/);
    assert.throws(()=>bindings.get("b"),/多个桌面会话/);
    assert.equal(bindings.nativeIdFor("unique"),"other");
    assert.equal(await readFile(file,"utf8"),original);
  } finally {await rm(root,{recursive:true,force:true});}
});
