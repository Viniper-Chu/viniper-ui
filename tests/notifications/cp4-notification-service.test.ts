import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createHarnessApplication } from "../../src/platform/bootstrap/create-harness-application";
import { NotificationService } from "../../src/features/notifications/notification-service";

test("CP4 notification delivery failure preserves canonical in-app state and hides lock-screen body", async () => {
  const requests: Array<{ title: string; body?: string; sound: boolean; lockScreenBody: boolean }> = [];
  const service = new NotificationService({
    deliver: async (request) => { requests.push(request); throw new Error("adapter unavailable"); },
    now: () => 123,
  });
  const notification = await service.notify({
    kind: "approval-waiting",
    title: "等待批准",
    body: "不应进入锁屏正文",
    sessionId: "s",
    runId: "r",
  });
  assert.equal(notification.delivery, "failed");
  assert.equal(service.snapshot().items.length, 1);
  assert.equal(requests[0].sound, false);
  assert.equal(requests[0].lockScreenBody, false);
  assert.equal(requests[0].body, undefined);
});

test("CP4 ordinary status stays app-only", async () => {
  let calls = 0;
  const service = new NotificationService({ deliver: async () => { calls += 1; }, now: () => 1 });
  const notification = await service.notify({ kind: "ordinary-status", title: "运行中", body: "内部状态" });
  assert.equal(notification.delivery, "app-only");
  assert.equal(calls, 0);
});

test("a host without a system notification adapter records its completed turn as in-app only", async t => {
  const residue = join(process.cwd(), "codex/运行残留");
  await mkdir(residue, {recursive: true});
  const root = await mkdtemp(join(residue, "notification-host-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const {application, runtime} = await createHarnessApplication({
    dataRoot: join(root, "data"), workingDirectory: root, assetsRoot: join(root, "assets"),
    allowExternalNetwork: false, demoDelayMs: 0,
    secretVault: {isEncryptionAvailable: () => false, isConfigured: async () => false,
      readSecret: async () => null, setSecret: async () => {}, deleteSecret: async () => {}},
  });
  try {
    const session = runtime.getSession(runtime.snapshot().activeSessionId)!;
    const accepted = await runtime.send({sessionId: session.id, text: "你是谁", attachments: [],
      selectedModel: session.selectedModel, permissionMode: session.permissionMode});
    assert.ok(accepted.accepted);
    await runtime.flushPersistence();
    const notification = application.snapshot().notifications?.items.find(row => row.kind === "completion");
    assert.ok(notification);
    assert.equal(notification.sessionId, session.id);
    assert.equal(notification.delivery, "app-only");
  } finally { await application.dispose(); }
});

test("Electron receives the selected sound setting and only the public notification title", async () => {
  const shown: Array<Record<string, unknown>> = [];
  class NativeNotification {
    static isSupported() { return true; }
    constructor(private readonly options: Record<string, unknown>) {}
    show() { shown.push({ ...this.options }); }
  }
  const modulePath = require.resolve("../../src/platform/notifications/electron-notification-adapter");
  const sandbox = {exports: {} as typeof import("../../src/platform/notifications/electron-notification-adapter"),
    require(id: string) { assert.equal(id, "electron"); return {Notification: NativeNotification}; }};
  runInNewContext(await readFile(modulePath, "utf8"), sandbox, {filename: modulePath});
  const service = new NotificationService(new sandbox.exports.ElectronNotificationAdapter());
  for (const soundEnabled of [false, true]) {
    service.setPreferences({soundEnabled});
    const result = await service.notify({kind: "completion", title: "完成", body: "仅在应用内显示"});
    assert.equal(result.delivery, "sent");
  }
  assert.deepEqual(shown, [{title: "完成", silent: true}, {title: "完成", silent: false}]);
});
