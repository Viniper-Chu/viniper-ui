import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

const mainPath = join(process.cwd(), "resources", "viniper-ui", "desktop", "main.js");
const source = readFileSync(mainPath, "utf8");
const parsed = ts.createSourceFile(mainPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function functions(names: string[]) {
  const selected = parsed.statements.filter((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && Boolean(node.name && names.includes(node.name.text)));
  assert.equal(selected.length, names.length);
  return selected.map((node) => node.getText(parsed)).join("\n");
}
const quitHook = parsed.statements.find((node) => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(parsed) === "app.on"
  && node.expression.arguments[0]?.getText(parsed) === '"before-quit"');
assert.ok(quitHook);

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const stopping = deferred();
  const owned = { pid: 12345 };
  const calls = { stop: 0, start: 0, brokerClose: 0, trayDestroy: 0, quit: 0, prevented: 0 };
  const alerts: string[] = [];
  let beforeQuit!: (event: { preventDefault(): void }) => void;
  const sandbox: any = {
    Promise, serverProcess: owned, serverStopPromise: null, serverReadyPromise: null, isQuitting: false, port: 18911,
    quitReady: false, quitPromise: null, updateQuitRequested: false, updateQuitReady: false,
    updateQuitPromise: null, mainWindow: null, DISPLAY_NAME: "fixture",
    stopOwnedProcess: async (process: unknown) => { assert.equal(process, owned); calls.stop++; await stopping.promise; },
    startServerProcess: async () => { calls.start++; sandbox.serverProcess = { pid: 12346 }; },
    requestReadiness: async () => null, serverStatusIsOwned: () => false,
    sharesServerDataDir: require(join(process.cwd(), "resources/viniper-ui/desktop/profile-owner.js")).sharesServerDataDir,
    findOpenPort: async (port: number) => port, waitForOwnedServer: async () => ({ ok: true }),
    closeSecretBroker: async () => { calls.brokerClose++; },
    tray: { destroy: () => { calls.trayDestroy++; } },
    dialog: { showErrorBox: (_title: string, message: string) => { alerts.push(message); } },
    app: {
      getPath: () => process.cwd(),
      on: (_event: string, callback: typeof beforeQuit) => { beforeQuit = callback; },
      quit: () => { calls.quit++; beforeQuit({ preventDefault: () => { calls.prevented++; } }); },
    },
  };
  vm.runInNewContext(`${functions(["stopServerProcess", "restartServer", "ensureServer", "connectServer"])}\n${quitHook!.getText(parsed)}`, sandbox, { filename: mainPath });
  return { sandbox, calls, stopping, owned, alerts,
    requestQuit: () => beforeQuit({ preventDefault: () => { calls.prevented++; } }) };
}

test("desktop restart then Command-Q awaits the same owned-stop barrier and never starts another server", async () => {
  const f = fixture();
  const restarting = f.sandbox.restartServer();
  const shared = f.sandbox.serverStopPromise;
  assert.ok(shared);
  assert.equal(f.sandbox.stopServerProcess(), shared);
  f.requestQuit();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.calls.stop, 1);
  assert.equal(f.calls.quit, 0);
  assert.equal(f.calls.brokerClose, 0);
  assert.equal(f.sandbox.quitReady, false);
  f.stopping.resolve();
  await Promise.all([restarting, f.sandbox.quitPromise]);
  assert.equal(f.calls.start, 0);
  assert.equal(f.calls.stop, 1);
  assert.equal(f.calls.quit, 1);
  assert.equal(f.calls.brokerClose, 1);
  assert.equal(f.calls.trayDestroy, 1);
  assert.equal(f.calls.prevented, 1, "the second app.quit passes once cleanup is complete");
  assert.equal(f.sandbox.serverStopPromise, null);
});

test("a failed shared desktop stop restores ownership for retry without claiming quit success", async () => {
  const f = fixture();
  const stopping = f.sandbox.stopServerProcess();
  f.requestQuit();
  const rejected = assert.rejects(stopping, /fixture-stop-failed/u);
  f.stopping.reject(new Error("fixture-stop-failed"));
  await Promise.all([rejected, f.sandbox.quitPromise]);
  assert.equal(f.sandbox.serverProcess, f.owned);
  assert.equal(f.sandbox.serverStopPromise, null);
  assert.equal(f.sandbox.quitReady, false);
  assert.equal(f.sandbox.isQuitting, false);
  assert.equal(f.calls.quit, 0);
  assert.deepEqual(f.alerts, ["fixture-stop-failed"]);
  f.sandbox.stopOwnedProcess = async () => {};
  await f.sandbox.stopServerProcess();
  assert.equal(f.sandbox.serverProcess, null);
});

test("desktop quit during restart readiness prevents spawn, while an ordinary restart still starts once", async () => {
  const f = fixture();
  const checking = deferred();
  const readiness = deferred<null>();
  f.sandbox.requestReadiness = async () => { checking.resolve(); return readiness.promise; };
  const restarting = f.sandbox.restartServer();
  f.stopping.resolve();
  await checking.promise;
  f.requestQuit();
  await f.sandbox.quitPromise;
  readiness.resolve(null);
  await restarting;
  assert.equal(f.calls.start, 0);

  const normal = fixture();
  const normalRestart = normal.sandbox.restartServer();
  normal.stopping.resolve();
  await normalRestart;
  assert.equal(normal.calls.start, 1);
});

test("desktop server startup rechecks quit after its asynchronous broker readiness barrier", async () => {
  const broker = deferred<unknown>();
  let starts = 0;
  const sandbox: any = {
    isQuitting: false,
    findPython: () => ({ command: "fixture-no-process", args: [] }),
    ensurePythonDependencies: () => {}, startSecretBroker: () => broker.promise,
    spawn: () => { starts++; throw new Error("A real process must never start in this fixture"); },
  };
  vm.runInNewContext(functions(["startServerProcess"]), sandbox, { filename: mainPath });
  const starting = sandbox.startServerProcess();
  sandbox.isQuitting = true;
  broker.resolve({ address: () => ({ port: 1 }) });
  await starting;
  assert.equal(starts, 0);
  sandbox.findPython = () => { throw new Error("Quit cannot initiate another startup probe"); };
  await sandbox.startServerProcess();
});

test("tray restart only navigates to the ready host for the current desktop release", async () => {
  const f = fixture();
  const loads: string[] = [];
  f.sandbox.mainWindow = {
    isDestroyed: () => false, reload: () => loads.push("unverified reload"),
    loadURL: async (url: string) => { loads.push(url); },
  };
  const previousBuild = { release_revision: 13 };
  f.sandbox.requestReadiness = async () => previousBuild;
  f.sandbox.serverStatusIsOwned = () => false;
  f.sandbox.waitForOwnedServer = async () => null;
  f.sandbox.findOpenPort = async () => 18912;
  f.sandbox.localUrl = () => "http://127.0.0.1:18912";
  const restarting = f.sandbox.restartServer();
  f.stopping.resolve();
  await restarting;
  assert.deepEqual(loads, [], "a previous revision or an unready server must not be loaded");
  assert.equal(f.calls.start, 1);
  assert.equal(f.alerts.length, 1, "a requested restart reports readiness failure");
});

test("a prior release using the selected data root stays intact during a tray restart", async () => {
  const f = fixture();
  const owner = { activeProfile: "preview", productName: "Viniper", preview: true,
    dataDir: process.cwd(), version: "3.0.1", releaseRevision: 14 };
  f.sandbox.app.getPath = () => owner.dataDir;
  f.sandbox.requestReadiness = async () => ({ ok: true, active_profile: "preview", product_name: "Viniper",
    preview: true, data_dir: process.cwd(), version: "3.0.1", release_revision: 13 });
  const restarting = f.sandbox.restartServer();
  f.stopping.resolve();
  await restarting;
  assert.equal(f.calls.start, 0, "a second host cannot open the same live data root");
  assert.equal(f.alerts.length, 1);
  assert.match(f.alerts[0], /数据目录/u);
});

test("the spawned host receives the bundled release and the selected desktop data directory", async () => {
  const dataDir = join(process.cwd(), "fixture-profile");
  let launched: NodeJS.ProcessEnv | undefined;
  const child = { stdout: { on() {} }, stderr: { on() {} }, on() {} };
  const sandbox = {
    isQuitting: false, findPython: () => ({ command: "fixture", args: [] }),
    ensurePythonDependencies() {}, startSecretBroker: async () => ({ address: () => ({ port: 1 }) }),
    app: { isPackaged: false, getPath: () => dataDir },
    path: require("node:path"), process: { env: { VINIPER_UI_VERSION: "old", VINIPER_UI_RELEASE_REVISION: "1" } },
    APP_ROOT: process.cwd(), ACTIVE_PROFILE_NAME: "formal-runtime", IS_PREVIEW: false, IS_WORKSTATION: false,
    BUNDLED_VERSION: "3.0.1", BUNDLED_REVISION: 14, port: 18911, secretBrokerToken: "", serverProcess: null,
    spawn: (_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => { launched = options.env; return child; },
  };
  const start = vm.runInNewContext(functions(["startServerProcess"]) + "\nstartServerProcess", sandbox);
  await start();
  assert.ok(launched);
  assert.equal(launched.VINIPER_UI_DATA_DIR, dataDir);
  assert.equal(launched.VINIPER_UI_VERSION, "3.0.1");
  assert.equal(launched.VINIPER_UI_RELEASE_REVISION, "14");
  assert.equal(launched.VINIPER_UI_PROFILE, "formal-runtime");
});
