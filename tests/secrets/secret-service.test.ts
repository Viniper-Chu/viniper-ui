import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SecretReferencePersistence, SecretVault } from "../../src/core/ports";
import { SecretReference } from "../../src/core/security-contracts";
import { SecretService } from "../../src/features/secrets/secret-service";

class FakeVault implements SecretVault {
  values = new Map<string, string>();
  constructor(public available: boolean) {}
  isEncryptionAvailable() { return this.available; }
  async setSecret(id: string, value: string) { this.values.set(id, value); }
  async readSecret(id: string) { return this.values.get(id) ?? null; }
  async deleteSecret(id: string) { this.values.delete(id); }
  async isConfigured(id: string) { return this.values.has(id); }
}

class MemoryReferences implements SecretReferencePersistence {
  references: SecretReference[] = [];
  async loadSecretReferences() { return structuredClone(this.references); }
  async saveSecretReferences(references: SecretReference[]) { this.references = structuredClone(references); }
}

test("secret snapshots and persisted references never expose plaintext", async () => {
  const vault = new FakeVault(true);
  const persistence = new MemoryReferences();
  const service = new SecretService(vault, persistence, () => 123);
  await service.initialize();
  const secret = "local-secret-fixture";
  const result = await service.setSecret("provider.deepseek", secret);
  assert.equal(result.configured, true);
  assert.equal(await service.readForProvider("provider.deepseek"), secret);
  assert.equal(JSON.stringify(service.snapshot()).includes(secret), false);
  assert.equal(JSON.stringify(persistence.references).includes(secret), false);
  assert.deepEqual(service.snapshot().references, [{ id: "provider.deepseek", configured: true, updatedAt: 123 }]);
  await service.deleteSecret("provider.deepseek");
  assert.equal(vault.values.size, 0);
});

test("unavailable safe storage fails closed without accepting a secret", async () => {
  const vault = new FakeVault(false);
  const persistence = new MemoryReferences();
  persistence.references = [{ id: "provider.deepseek", configured: true, updatedAt: 100 }];
  const service = new SecretService(vault, persistence);
  await service.initialize();
  assert.equal(service.isConfigured("provider.deepseek"), false);
  assert.equal(service.snapshot().references[0]?.configured, false);
  const result = await service.setSecret("provider.deepseek", "unavailable-fixture");
  assert.equal(result.configured, false);
  assert.match(result.message, /不可用/u);
  assert.equal(vault.values.size, 0);
});

test("desktop secret boundary exposes write/clear IPC without plaintext secret read IPC", async () => {
  const vaultSource = await readFile(join(process.cwd(), "src", "platform", "security", "safe-storage-secret-vault.ts"), "utf8");
  const preloadSource = await readFile(join(process.cwd(), "resources", "viniper-ui", "desktop", "preload.js"), "utf8");
  const mainSource = await readFile(join(process.cwd(), "resources", "viniper-ui", "desktop", "main.js"), "utf8");
  assert.match(vaultSource, /encryptStringAsync/u);
  assert.match(vaultSource, /decryptStringAsync/u);
  assert.match(preloadSource, /saveProviderSecret/u);
  assert.match(preloadSource, /clearProviderSecret/u);
  assert.match(mainSource, /viniper:save-provider-secret/u);
  assert.match(mainSource, /encrypted-records/u);
  assert.doesNotMatch(preloadSource, /readSecret|getSecret|secretValue/u);
});

test("bound credentials permit identical host submissions, revoke replacement and serialize outstanding vault work", async () => {
  const vault = new FakeVault(true);
  const service = new SecretService({
    isEncryptionAvailable: () => true, isConfigured: id => vault.isConfigured(id),
    setSecret: async (id, value) => {
      if (vault.values.get(id) === value) return "unchanged";
      await vault.setSecret(id, value);
    },
    deleteSecret: id => vault.deleteSecret(id), readSecret: id => vault.readSecret(id),
  }, new MemoryReferences(), () => 1);
  const id = "provider.fixture";
  await service.setSecret(id, "first"); const prior = service.bindReader(id);
  await service.setSecret(id, "first"); assert.equal(await prior(), "first");
  const rotate = service.setSecret(id, "second");
  const stale = prior();
  await rotate; assert.equal(await stale, null);
  const fresh = service.bindReader(id); assert.equal(await fresh(), "second");
  await service.deleteSecret(id); assert.equal(await fresh(), null);
});
