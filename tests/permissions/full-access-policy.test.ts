import assert from "node:assert/strict";
import { test } from "node:test";
import { PermissionPolicy, decideToolPermission } from "../../src/features/permissions/permission-policy";

const readTool = {
  id: "read-call",
  name: "project.read",
  summary: "读取 fixture.txt",
  readOnly: true,
  scope: "project" as const,
};

const writeTool = {
  id: "write-call",
  name: "project.write",
  summary: "写入 fixture.txt",
  readOnly: false,
  scope: "project" as const,
};

test("v0.16 permissions have exactly manual review, auto review and full access semantics", () => {
  assert.deepEqual(decideToolPermission("ask", readTool), { allowed: false, reason: "approval-required" });
  assert.deepEqual(decideToolPermission("ask", writeTool), { allowed: false, reason: "approval-required" });
  assert.deepEqual(decideToolPermission("auto", readTool), { allowed: true, reason: "auto-read-only" });
  assert.deepEqual(decideToolPermission("auto", writeTool), { allowed: true, reason: "auto-approved" });
  assert.deepEqual(decideToolPermission("full", readTool), { allowed: true, reason: "full-access" });
  assert.deepEqual(decideToolPermission("full", writeTool), { allowed: true, reason: "full-access" });
});

test("manual review stays interactive and full access never creates a pending approval", async () => {
  const policy = new PermissionPolicy("interactive", () => 100);
  await policy.initialize();
  const manual = policy.begin({
    sessionId: "session-a",
    runId: "run-a",
    permissionMode: "ask",
    projectRoot: "D:\\fixture-a",
    tool: writeTool,
    signal: new AbortController().signal,
  });
  assert.equal(manual.state, "pending");
  assert.equal(policy.resolve("session-a", "run-a", "write-call", "reject"), true);
  assert.equal((await manual.resolution).allowed, false);

  const full = policy.begin({
    sessionId: "session-a",
    runId: "run-b",
    permissionMode: "full",
    tool: { ...writeTool, id: "computer-call", scope: "computer" as const },
    signal: new AbortController().signal,
  });
  assert.equal(full.state, "allowed");
  assert.deepEqual(await full.resolution, { allowed: true, reason: "full-access" });
  assert.equal(policy.snapshot().pending.length, 0);
});

test("fail-closed CLI rejects manual review but permits explicit full access", async () => {
  const policy = new PermissionPolicy("fail-closed", () => 100);
  await policy.initialize();
  const manual = policy.begin({
    sessionId: "session-cli",
    runId: "run-manual",
    permissionMode: "ask",
    tool: writeTool,
    signal: new AbortController().signal,
  });
  assert.equal(manual.state, "rejected");
  assert.equal((await manual.resolution).allowed, false);

  const full = policy.begin({
    sessionId: "session-cli",
    runId: "run-full",
    permissionMode: "full",
    tool: writeTool,
    signal: new AbortController().signal,
  });
  assert.deepEqual(await full.resolution, { allowed: true, reason: "full-access" });
});

test("restored project trust retains a literal space or backslash in a POSIX directory name", { skip: process.platform === "win32" }, async () => {
  for (const spelling of ["/projects/Notes ", "/projects/Notes\\"]) {
    let stored = [spelling];
    const policy = new PermissionPolicy("interactive", Date.now, {
      loadTrustedProjectRoots: async () => [...stored],
      saveTrustedProjectRoots: async roots => { stored = [...roots]; },
    });
    await policy.initialize();
    policy.freezeRun("original", "approved", spelling + "/");
    policy.freezeRun("sibling", "separate", "/projects/Notes");
    assert.deepEqual(policy.snapshot().access.activeRuns.map(run => run.runId), ["approved"]);
    await policy.setAccess("another", "/projects/unrelated", "project-trusted");
    assert.ok(stored.includes(spelling));
  }
});

test("root keys preserve drive roots and use the host's path separators", async () => {
  const { projectRootKey } = await import("../../src/core/project-root");
  assert.equal(projectRootKey("C:/Courses/Math//", "win32"), projectRootKey("c:\\courses\\math", "win32"));
  assert.notEqual(projectRootKey("C:/", "win32"), projectRootKey("C:", "win32"));
  assert.equal(projectRootKey("//files/share/", "win32"), projectRootKey("\\\\files\\share", "win32"));
  assert.equal(projectRootKey("/", "darwin"), "/");
  assert.notEqual(projectRootKey("/", "darwin"), projectRootKey("", "darwin"));
});

test("project trust is invisible until saved, and an unrelated successful save cannot revive a rejected grant", async () => {
  let stored: string[] = [];
  let begin!: () => void, reject!: (err: Error) => void;
  const pending = new Promise<void>(resolve => { begin = resolve; });
  let first = true;
  const policy = new PermissionPolicy("interactive", Date.now, {
    loadTrustedProjectRoots: async () => stored.slice(),
    saveTrustedProjectRoots: async roots => {
      if (first) {
        first = false;
        await new Promise<void>((_, fail) => { reject = fail; begin(); });
      }
      stored = roots.slice();
    },
  });
  await policy.initialize();
  const denied = policy.setAccess("one", "/first", "project-trusted");
  await pending;
  policy.freezeRun("one", "pending-run", "/first");
  const during = policy.snapshot().access;
  const next = policy.setAccess("two", "/second", "project-trusted");
  const rejection = assert.rejects(denied, /fixture/);
  reject(new Error("fixture storage rejection"));
  await rejection;
  assert.ok(await next);
  assert.deepEqual(during.activeRuns, []);
  assert.deepEqual(during.trustedProjects, []);
  assert.deepEqual(stored, ["/second"]);
  assert.deepEqual(policy.snapshot().access.trustedProjects, stored);
});

test("a failed persistent revocation stays suppressed for new runs in this process and can be retried", async () => {
  let stored = ["/example"], fail = true;
  const policy = new PermissionPolicy("interactive", Date.now, {
    loadTrustedProjectRoots: async () => stored.slice(),
    saveTrustedProjectRoots: async roots => {
      if (fail) throw new Error("fixture unavailable");
      stored = roots.slice();
    },
  });
  await policy.initialize();
  await assert.rejects(policy.setAccess("one", "/example", "standard"), /fixture unavailable/);
  policy.freezeRun("two", "after-clear", "/example");
  assert.deepEqual(policy.snapshot().access.activeRuns, []);
  assert.deepEqual(stored, ["/example"]);
  fail = false;
  assert.ok(await policy.setAccess("one", "/example", "standard"));
  assert.deepEqual(stored, []);
});

test("an already started review retains its original project decision after settings change", async () => {
  const policy = new PermissionPolicy("interactive");
  await policy.initialize();
  policy.freezeRun("original", "old-run", "/example");
  await policy.setAccess("settings", "/example", "project-trusted");
  policy.freezeRun("next", "new-run", "/example");
  const review = (sessionId: string, runId: string) => policy.begin({
    sessionId, runId, projectRoot: "/example", permissionMode: "review",
    tool: { ...writeTool, name: "project.test-fixture" }, signal: new AbortController().signal,
  });
  assert.equal(review("original", "old-run").state, "rejected");
  assert.equal(review("next", "new-run").state, "allowed");
});
