import test from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import { clearEncryptedRecord, readEncryptedRecords, updateEncryptedRecords } from "../../src/platform/security/encrypted-records.js";
import { SafeStorageSecretVault } from "../../src/platform/security/safe-storage-secret-vault";
import path from "node:path";
import { runInNewContext } from "node:vm";

const main = readFileSync("resources/viniper-ui/desktop/main.js", "utf8");
const start = main.indexOf("async function secureStorageAvailable(");
const end = main.indexOf("\nasync function startSecretBroker(", start);
assert.ok(start >= 0 && end > start);
const refs = { viniper: "provider.deepseek", claude: "provider.anthropic.api-key" };
const target = "/fixture/current/secrets.enc.json";
const legacy = "/fixture/legacy/secrets.enc.json";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const scratch = new Set<string>();
test.after(() => { for (const root of scratch) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(overrides: Record<string, any> = {}, nativeCredentialVault: any = null) {
  const maintenance = path.resolve("codex", "运行残留");
  fs.mkdirSync(maintenance, { recursive: true });
  const root = fs.mkdtempSync(path.join(maintenance, "desktop-vault-"));
  scratch.add(root);
  const local = (name: string) => path.join(root, path.posix.relative("/fixture", name));
  const files = {
    get: (name: string) => fs.existsSync(local(name)) ? readFileSync(local(name), "utf8") : undefined,
    set(name: string, content: string) {
      fs.mkdirSync(path.dirname(local(name)), { recursive: true });
      fs.writeFileSync(local(name), content);
    },
  };
  const writes: string[] = [];
  let syncCalls = 0;
  const syncForbidden = () => { syncCalls++; throw new Error("sync Keychain must not be retried"); };
  const safeStorage: any = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async () => Buffer.from("opaque-encrypted-fixture"),
    decryptStringAsync: async () => ({ result: "dummy-fixture-value", shouldReEncrypt: false }),
    isEncryptionAvailable: syncForbidden, encryptString: syncForbidden, decryptString: syncForbidden,
    ...overrides,
  };
  const api: any = runInNewContext(`${main.slice(start, end)}; ({ secureStorageAvailable, decryptSafeValue, encryptSafeValue, readSecureSecret, writeSecureSecret, writeSecureSecretRef, migrateSecureVault, secureSecretMetadata })`, {
    Buffer, path, Object, String, Error, SECRET_REFS_BY_MODE: refs, safeStorage, nativeCredentialVault,
    secureVaultPath: () => local(target), legacySecureVaultPath: () => local(legacy),
    app: { getPath: () => local("/fixture/current") },
    fs, readEncryptedRecords, clearEncryptedRecord,
    updateEncryptedRecords: (file: string, edit: (records: Record<string, unknown>) => void | false) =>
      updateEncryptedRecords(file, records => {
        if (edit(records) === false) return false;
        writes.push(file);
      }),
  });
  return { api, files, local, writes, safeStorage, syncCalls: () => syncCalls };
}

test("Keychain authorization can remain pending while the main event loop responds", async () => {
  const authorization = deferred<boolean>();
  const ctx = fixture({ isAsyncEncryptionAvailable: () => authorization.promise });
  let settled = false;
  const save = ctx.api.writeSecureSecret("viniper", "dummy-new-value").then((value: any) => { settled = true; return value; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false); assert.equal(ctx.syncCalls(), 0); assert.equal(ctx.writes.length, 0);
  authorization.resolve(true);
  assert.equal((await save).ok, true);
  const stored = ctx.files.get(target)!;
  assert.equal(stored.includes("dummy-new-value"), false);
  assert.equal(JSON.parse(stored)[refs.viniper], Buffer.from("opaque-encrypted-fixture").toString("base64"));
});

test("credential status reads stored metadata without requesting either Agent's Keychain access", async () => {
  let calls = 0;
  const ctx = fixture({ isAsyncEncryptionAvailable: () => { calls++; throw new Error("must stay locked"); } });
  ctx.files.set(target, JSON.stringify({ [refs.viniper]: "encrypted-viniper", [refs.claude]: "encrypted-claude" }));
  for (const ref of Object.values(refs)) {
    const status = ctx.api.secureSecretMetadata(ref);
    assert.equal(status.configured, true); assert.equal(status.access, "not-checked");
    await ctx.api.migrateSecureVault(ref);
  }
  assert.equal(calls, 0); assert.equal(ctx.syncCalls(), 0); assert.equal(ctx.writes.length, 0);
});

test("the broker serves status while encrypted credentials remain locked, without migration or warmup", async () => {
  let listening = false; let handler: any;
  const brokerStart = main.indexOf("async function startSecretBroker()");
  const brokerEnd = main.indexOf("\nasync function closeSecretBroker", brokerStart);
  assert.ok(brokerEnd > brokerStart);
  const refResolver = main.slice(main.indexOf("function secretRefForMode("), main.indexOf("async function writeSecureSecretRef("));
  const startBroker = runInNewContext(`${refResolver}\n${main.slice(brokerStart, brokerEnd)}; startSecretBroker`, {
    secretBroker: null, secretBrokerToken: "", hostMigrationToken: "", hostMigrationConsumed: false,
    migrateSecureVault: () => { throw new Error("startup cannot migrate credentials"); },
    readSecureSecret: () => { throw new Error("status cannot decrypt credentials"); },
    secureSecretMetadata: () => ({ configured: true, access: "not-checked" }),
    SECRET_REFS_BY_MODE: refs, URL,
    crypto: { randomBytes: () => Buffer.from("fixture-token") }, process: { env: {} },
    http: { createServer: (callback: any) => { handler = callback; return { once() {}, removeListener() {}, listen(_port: number, _host: string, ready: () => void) { listening = true; ready(); } }; } },
  }) as () => Promise<any>;
  await startBroker(); assert.equal(listening, true);
  let response = "";
  await handler({ socket: { remoteAddress: "127.0.0.1" }, method: "GET", url: "/secret/status?mode=viniper",
    headers: { authorization: `Bearer ${Buffer.from("fixture-token").toString("hex")}` } }, {
    setHeader() {}, writeHead(status: number) { assert.equal(status, 200); }, end(text: string) { response = text; },
  });
  assert.equal(JSON.parse(response).configured, true);
  assert.equal(JSON.parse(response).access, "not-checked");
});

test("an async availability denial never falls back to synchronous Keychain or changes the vault", async () => {
  for (const probe of [async () => false, async () => { throw new Error("consent denied"); }]) {
    const ctx = fixture({ isAsyncEncryptionAvailable: probe });
    const original = JSON.stringify({ [refs.viniper]: "existing-encrypted-record", [refs.claude]: "other-encrypted-record" });
    ctx.files.set(target, original);
    const result = await ctx.api.writeSecureSecret("viniper", "dummy-replacement");
    assert.equal(result.ok, false); assert.equal(ctx.files.get(target), original);
    assert.equal(ctx.writes.length, 0); assert.equal(ctx.syncCalls(), 0);
  }
});

test("async encryption failure preserves all encrypted records and never retries synchronously", async () => {
  const ctx = fixture({ encryptStringAsync: async () => { throw new Error("authorization cancelled"); } });
  const original = JSON.stringify({ [refs.viniper]: "previous-ciphertext", [refs.claude]: "other-ciphertext" });
  ctx.files.set(target, original);
  const result = await ctx.api.writeSecureSecretRef(refs.viniper, "dummy-sensitive-value");
  assert.equal(result.ok, false); assert.equal(JSON.stringify(result).includes("dummy-sensitive-value"), false);
  assert.equal(ctx.files.get(target), original); assert.equal(ctx.writes.length, 0); assert.equal(ctx.syncCalls(), 0);
});

test("async decryption uses Electron's result object and rejects errors without a sync retry", async () => {
  const ctx = fixture({ decryptStringAsync: async () => ({ result: "dummy-decrypted", shouldReEncrypt: true }) });
  const original = JSON.stringify({ [refs.viniper]: Buffer.from("old-ciphertext").toString("base64") });
  ctx.files.set(target, original);
  assert.equal(await ctx.api.readSecureSecret(refs.viniper), "dummy-decrypted");
  ctx.safeStorage.decryptStringAsync = async () => { throw new Error("Keychain unavailable"); };
  assert.equal(await ctx.api.readSecureSecret(refs.viniper), null);
  ctx.safeStorage.decryptStringAsync = async () => ({ shouldReEncrypt: false });
  assert.equal(await ctx.api.readSecureSecret(refs.viniper), null);
  assert.equal(ctx.files.get(target), original); assert.equal(ctx.writes.length, 0); assert.equal(ctx.syncCalls(), 0);
});

test("concurrent asynchronous saves retain both Agents' encrypted records", async () => {
  const first = deferred<Buffer>(), second = deferred<Buffer>();
  const ctx = fixture({ encryptStringAsync: (value: string) => value === "dummy-first" ? first.promise : second.promise });
  const one = ctx.api.writeSecureSecretRef(refs.viniper, "dummy-first");
  const two = ctx.api.writeSecureSecretRef(refs.claude, "dummy-second");
  second.resolve(Buffer.from("cipher-second")); await two;
  first.resolve(Buffer.from("cipher-first")); await one;
  assert.deepEqual(JSON.parse(ctx.files.get(target)!), { [refs.claude]: Buffer.from("cipher-second").toString("base64"), [refs.viniper]: Buffer.from("cipher-first").toString("base64") });
  assert.equal(ctx.syncCalls(), 0);
});

test("legacy migration denial leaves source and target intact without synchronous retry", async () => {
  const ctx = fixture({ decryptStringAsync: async () => { throw new Error("legacy key denied"); } });
  const old = JSON.stringify({ [refs.viniper]: "old-encrypted-record" });
  const existing = JSON.stringify({ unrelated: "existing-encrypted-record" });
  ctx.files.set(legacy, old); ctx.files.set(target, existing);
  await ctx.api.migrateSecureVault();
  assert.equal(ctx.files.get(legacy), old); assert.equal(ctx.files.get(target), existing);
  assert.equal(ctx.files.get("/fixture/current/migration-backups/secrets.enc.json.source"), old);
  assert.equal(ctx.writes.length, 0); assert.equal(ctx.syncCalls(), 0);
});

test("synchronous compatibility is used only when the corresponding async APIs do not exist", async () => {
  let calls = 0;
  const ctx = fixture({ isAsyncEncryptionAvailable: undefined, encryptStringAsync: undefined, decryptStringAsync: undefined,
    isEncryptionAvailable: () => { calls++; return true; },
    encryptString: () => { calls++; return Buffer.from("legacy-encrypted-fixture"); },
    decryptString: () => { calls++; return "dummy-legacy-value"; },
  });
  assert.equal((await ctx.api.writeSecureSecret("viniper", "dummy-legacy-value")).ok, true);
  assert.equal(await ctx.api.readSecureSecret(refs.viniper), "dummy-legacy-value");
  assert.equal(calls, 4);
});

test("native credentials round-trip without accessing Electron Keychain", async () => {
  const native = { available: async () => true, encrypt: async () => "vpk1:opaque", decrypt: async () => "native-fixture" };
  const ctx = fixture({ isAsyncEncryptionAvailable: async () => { throw new Error("legacy access forbidden"); } }, native);
  assert.equal((await ctx.api.writeSecureSecret("viniper", "native-fixture")).ok, true);
  assert.equal(JSON.parse(ctx.files.get(target)!)[refs.viniper], "vpk1:opaque");
  assert.equal(await ctx.api.readSecureSecret(refs.viniper), "native-fixture");
});

test("legacy credentials migrate only after successful native encryption", async () => {
  for (const succeeds of [true, false]) {
    const native = { available: async () => true, encrypt: async () => { if (!succeeds) throw new Error("denied"); return "vpk1:migrated"; } };
    const ctx = fixture({}, native);
    ctx.files.set(target, JSON.stringify({ [refs.viniper]: "legacy-opaque", [refs.claude]: "other-opaque" }));
    assert.equal(await ctx.api.readSecureSecret(refs.viniper), "dummy-fixture-value");
    const stored = JSON.parse(ctx.files.get(target)!);
    assert.equal(stored[refs.viniper], succeeds ? "vpk1:migrated" : "legacy-opaque");
    assert.equal(stored[refs.claude], "other-opaque");
  }
});

test("legacy migration preserves a newer save while authorization is pending", async () => {
  const encryption = deferred<string>();
  const ctx = fixture({}, { available: async () => true, encrypt: () => encryption.promise });
  ctx.files.set(target, JSON.stringify({ [refs.viniper]: "legacy-opaque" }));
  const reading = ctx.api.readSecureSecret(refs.viniper);
  await new Promise<void>(resolve => setImmediate(resolve));
  ctx.files.set(target, JSON.stringify({ [refs.viniper]: "vpk1:newer-save" }));
  encryption.resolve("vpk1:older-migration");
  assert.equal(await reading, "dummy-fixture-value");
  assert.equal(JSON.parse(ctx.files.get(target)!)[refs.viniper], "vpk1:newer-save");
});

test("saving to a damaged vault leaves the original bytes available for recovery", async () => {
  for (const original of ['{"existing":', "[]", "null"]) {
    const ctx = fixture();
    ctx.files.set(target, original);
    await assert.rejects(ctx.api.writeSecureSecret("viniper", "synthetic-value"), /安全存储/u);
    assert.equal(ctx.files.get(target), original);
  }
});

test("a failed vault replacement preserves ciphertext and removes its temporary file", async t => {
  const ctx = fixture();
  const original = JSON.stringify({ [refs.claude]: "opaque-other" });
  ctx.files.set(target, original);
  t.mock.method(fs, "renameSync", () => { throw new Error("simulated replacement failure"); });
  await assert.rejects(ctx.api.writeSecureSecret("viniper", "dummy"), /安全存储文件无法保存/u);
  assert.equal(ctx.files.get(target), original);
  assert.deepEqual(fs.readdirSync(path.dirname(ctx.local(target))), ["secrets.enc.json"]);
});

test("the standalone vault and desktop preserve each other's records during delayed re-encryption", async () => {
  const ctx = fixture();
  const encrypted = deferred<Buffer>();
  const entered = deferred<void>();
  const original = Buffer.from("old-format").toString("base64");
  ctx.files.set(target, JSON.stringify({ [refs.viniper]: original, future: { retained: true } }));
  const storage = { ...ctx.safeStorage, isEncryptionAvailable: () => true,
    decryptStringAsync: async () => ({ result: "synthetic", shouldReEncrypt: true }),
    encryptStringAsync: () => { entered.resolve(); return encrypted.promise; },
  };
  const standalone = new SafeStorageSecretVault(ctx.local(target), storage);
  const pending = standalone.readSecret(refs.viniper);
  await entered.promise;
  await ctx.api.writeSecureSecret("viniper", "dummy-newer-save");
  await ctx.api.writeSecureSecret("claude", "dummy-other");
  const saved = ctx.files.get(target);
  encrypted.resolve(Buffer.from("stale-re-encryption"));
  assert.equal(await pending, "synthetic");
  assert.equal(ctx.files.get(target), saved);
  assert.deepEqual(JSON.parse(saved!).future, { retained: true });
  if (process.platform !== "win32") assert.equal(fs.statSync(ctx.local(target)).mode & 0o777, 0o600);
  await standalone.deleteSecret(refs.claude);
  assert.deepEqual(JSON.parse(ctx.files.get(target)!), { [refs.viniper]: JSON.parse(saved!)[refs.viniper], [refs.claude]: null, future: { retained: true } });
});

test("an explicit clear stays cleared across legacy import, status reads and re-opening the store", async () => {
  const ctx = fixture();
  const archived = JSON.stringify({ [refs.viniper]: "old-opaque", [refs.claude]: "other-opaque" });
  ctx.files.set(legacy, archived);
  assert.equal((await ctx.api.writeSecureSecret("viniper", "")).ok, true);
  const standalone = new SafeStorageSecretVault(ctx.local(target), { ...ctx.safeStorage, isEncryptionAvailable: () => true });
  assert.equal(await standalone.isConfigured(refs.viniper), false);
  await standalone.deleteSecret(refs.viniper);
  assert.equal(ctx.api.secureSecretMetadata(refs.viniper).configured, false);
  assert.equal(await ctx.api.readSecureSecret(refs.viniper), null);
  assert.equal(await ctx.api.readSecureSecret(refs.claude), "dummy-fixture-value");
  assert.equal(ctx.files.get(legacy), archived);
  assert.equal((await ctx.api.writeSecureSecret("viniper", "dummy-replacement")).ok, true);
  assert.equal(await standalone.isConfigured(refs.viniper), true);
});

test("clearing during legacy decryption prevents the delayed import from restoring the record", async () => {
  const started = deferred<void>();
  const value = deferred<{ result: string }>();
  const ctx = fixture({ decryptStringAsync: () => { started.resolve(); return value.promise; } });
  ctx.files.set(legacy, JSON.stringify({ [refs.viniper]: "old-opaque" }));
  const importing = ctx.api.migrateSecureVault(refs.viniper);
  await started.promise;
  const clearing = ctx.api.writeSecureSecretRef(refs.viniper, "");
  await clearing;
  value.resolve({ result: "synthetic-legacy" });
  await importing;
  assert.equal(ctx.api.secureSecretMetadata(refs.viniper).configured, false);
  assert.equal(await ctx.api.readSecureSecret(refs.viniper), null);
});
