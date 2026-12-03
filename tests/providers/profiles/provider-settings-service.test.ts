import { protocolRequest, testProfile } from "../protocol-test-kit";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SecretVault } from "../../../src/core/ports";
import { providerSecretId } from "../../../src/features/providers/provider-profile-catalog";
import { ProviderRegistry } from "../../../src/features/providers/provider-registry";
import { ProviderSettingsService } from "../../../src/features/providers/provider-settings-service";
import { SecretService } from "../../../src/features/secrets/secret-service";
import { FileStore } from "../../../src/platform/persistence/file-store";

test("per-profile settings expose configured state but never plaintext, and TeleChat requires all secret fields", async () => {
  await withSettingsFixture(async ({ service, secrets }) => {
    assert.equal(service.catalogSnapshot().profiles.length, 28);
    await service.setEndpoint("ctyun-telechat", "https://local.invalid/telechat/completions115");
    await service.setManualModel("ctyun-telechat", "telechat-fixture");
    await service.saveSecret("ctyun-telechat", "app-id", "fixture-app-value");
    await service.saveSecret("ctyun-telechat", "order-num", "fixture-order-value");
    let state = service.catalogSnapshot().profiles.find((item) => item.profile.id === "ctyun-telechat")!;
    assert.equal(state.credentialsReady, false);
    assert.equal(state.selectable, false);
    await service.saveSecret("ctyun-telechat", "api-key", "fixture-api-value");
    state = service.catalogSnapshot().profiles.find((item) => item.profile.id === "ctyun-telechat")!;
    assert.equal(state.credentialsReady, true);
    assert.equal(state.selectable, true);
    const snapshotText = JSON.stringify({ catalog: service.catalogSnapshot(), settings: service.snapshot(), secrets: secrets.snapshot() });
    assert.equal(snapshotText.includes("fixture-app-value"), false);
    assert.equal(snapshotText.includes("fixture-order-value"), false);
    assert.equal(snapshotText.includes("fixture-api-value"), false);
    await assert.rejects(service.saveSecret("ctyun-telechat", "unknown", "fixture"), /未声明/u);
  });
});

test("model discovery uses one local non-generation request and makes only the configured profile selectable", async () => {
  let requestCount = 0;
  let requestedUrl = "";
  await withSettingsFixture(async ({ service, registry }) => {
    await service.setEndpoint("deepseek", "http://127.0.0.1:47831/v1/chat/completions");
    await service.saveSecret("deepseek", "api-key", "fixture-deepseek-value");
    const result = await service.testConnection("deepseek");
    assert.deepEqual(result, { connected: true, models: ["local-model-a"], message: "已读取 1 个模型；未发起生成。" });
    assert.equal(requestCount, 1);
    assert.match(requestedUrl, /^http:\/\/127\.0\.0\.1:47831\/v1\/models/u);
    assert.equal(registry.list().find((provider) => provider.id === "deepseek")?.available, true);
    assert.equal(registry.list().filter((provider) => provider.id !== "demo" && provider.available).length, 1);
  }, (async (input: string | URL | Request) => {
    requestCount += 1;
    requestedUrl = String(input);
    return new Response(JSON.stringify({ data: [{ id: "local-model-a" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch);
});

test("legacy DeepSeek settings migrate into schema v2 without moving its existing secret id", async () => {
  await withSettingsFixture(async ({ service, store }) => {
    await store.saveProviderSettings({
      schemaVersion: 2,
      profiles: service.snapshot().profiles,
    });
    assert.equal(service.snapshot().schemaVersion, 2);
    assert.equal(service.snapshot().profiles.deepseek.endpoint, "https://api.deepseek.com/chat/completions");
    assert.equal(service.snapshot().profiles.deepseek.selectedModel, "deepseek-chat");
    assert.equal(providerSecretId("deepseek", "api-key"), "provider.deepseek");
  }, undefined, {
    deepseekBaseUrl: "https://api.deepseek.com",
    deepseekModels: ["deepseek-chat"],
    deepseekConnectionState: "connected",
    deepseekMessage: "旧设置",
  });
});

async function withSettingsFixture(
  run: (fixture: { service: ProviderSettingsService; secrets: SecretService; registry: ProviderRegistry; store: FileStore }) => Promise<void>,
  fetchImpl?: typeof fetch,
  legacy?: {
    deepseekBaseUrl: string;
    deepseekModels: string[];
    deepseekConnectionState: "connected";
    deepseekMessage: string;
  },
): Promise<void> {
  const outputRoot = join(process.cwd(), "codex", "运行残留");
  await mkdir(outputRoot, { recursive: true });
  const root = await mkdtemp(join(outputRoot, "provider-settings-test-"));
  try {
    const store = new FileStore(root);
    if (legacy) {
      await writeFile(store.providerSettingsPath, JSON.stringify(legacy), "utf8");
    }
    const vault = new MemoryVault();
    if (legacy) await vault.setSecret("provider.deepseek", "fixture-legacy-value");
    const secrets = new SecretService(vault, store, () => 100);
    await secrets.initialize();
    const registry = new ProviderRegistry(1);
    const service = new ProviderSettingsService(store, secrets, registry, { now: () => 100, fetchImpl });
    await service.initialize();
    await run({ service, secrets, registry, store });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

class MemoryVault implements SecretVault {
  private readonly values = new Map<string, string>();
  isEncryptionAvailable(): boolean { return true; }
  async setSecret(id: string, value: string): Promise<void> { this.values.set(id, value); }
  async readSecret(id: string): Promise<string | null> { return this.values.get(id) ?? null; }
  async deleteSecret(id: string): Promise<void> { this.values.delete(id); }
  async isConfigured(id: string): Promise<boolean> { return this.values.has(id); }
}

test("failed settings persistence keeps committed UI and runtime route, queued edits survive a retry", async () => {
  await withSettingsFixture(async ({ service, registry, store }) => {
    const id = "deepseek";
    await service.setEndpoint(id, "http://127.0.0.1:47831/v1/chat/completions");
    await service.saveSecret(id, "api-key", "fixture");
    await service.setManualModel(id, "first");
    const committed = service.snapshot(), active = registry.get(id);
    const original = store.saveProviderSettings.bind(store);
    let announce!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { announce = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    store.saveProviderSettings = async () => { announce(); await gate; throw new Error("catalog write failed"); };
    const attempt = service.setEndpoint(id, "http://127.0.0.1:47832/v1/chat/completions");
    const rejected = assert.rejects(attempt, /catalog write failed/);
    await started;
    try {
      assert.deepEqual(service.snapshot(), committed);
      assert.equal(registry.get(id), active);
    } finally { resume(); await rejected; }
    assert.deepEqual(service.snapshot(), committed);
    assert.equal(registry.get(id), active);
    store.saveProviderSettings = original;
    await Promise.all([service.setManualModel(id, "second"), service.setManualModel("gemini", "other")]);
    assert.equal(service.snapshot().profiles[id].selectedModel, "second");
    assert.equal(service.snapshot().profiles.gemini.selectedModel, "other");
    assert.deepEqual(await store.loadProviderSettings(), service.snapshot());
  });
});

test("a late discovery cannot replace a newly selected endpoint or persist a different profile's checking state", async () => {
  let started!: () => void, release!: () => void;
  const sent = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  await withSettingsFixture(async ({ service, store }) => {
    const id = "deepseek", next = "http://127.0.0.1:47832/v1/chat/completions";
    await service.setEndpoint(id, "http://127.0.0.1:47831/v1/chat/completions");
    await service.saveSecret(id, "api-key", "fixture");
    await service.setManualModel(id, "old");
    const refresh = service.refreshModelCatalog(id);
    await sent;
    let persistedChecking;
    try {
      assert.equal(service.catalogSnapshot().profiles.find(p => p.profile.id === id)?.configuration.connectionState, "checking");
      await service.setManualModel("gemini", "independent");
      const stored = await store.loadProviderSettings();
      persistedChecking = stored && "profiles" in stored && stored.profiles[id].connectionState === "checking";
      await service.setEndpoint(id, next);
      await service.setManualModel(id, "chosen");
    } finally { release(); }
    const result = await refresh;
    assert.equal(persistedChecking, false);
    assert.equal(service.snapshot().profiles[id].selectedModel, "chosen");
    assert.equal(service.snapshot().profiles[id].endpoint, next);
    assert.equal(result.status, "failed");
    assert.deepEqual(await store.loadProviderSettings(), service.snapshot());
  }, async () => { started(); await gate; return Response.json({ data: [{ id: "stale" }] }); });
});

test("restart clears an interrupted legacy check and moving endpoints invalidates its discovery evidence", async () => {
  await withSettingsFixture(async ({ service, store }) => {
    const id = "deepseek";
    await service.saveSecret(id, "api-key", "fixture");
    const legacy = service.snapshot(), saved = legacy.profiles[id];
    saved.models = ["first"];
    saved.selectedModel = "first";
    saved.connectionState = "checking";
    saved.lastCheckedAt = 10;
    saved.modelCatalog = { status: "checking", lastSuccessfulAt: 10, lastAttemptAt: 20, removedModelIds: [], message: "checking" };
    await store.saveProviderSettings(legacy);
    await service.initialize();
    const restored = service.snapshot().profiles[id];
    assert.equal(restored.selectedModel, "first");
    assert.equal(restored.modelCatalog?.status, "current");
    assert.equal(restored.connectionState, "ready");
    assert.equal(restored.modelCatalog?.lastSuccessfulAt, 10);
    await service.setEndpoint(id, "http://127.0.0.1:47831/v1/chat/completions");
    const moved = service.snapshot().profiles[id];
    assert.equal(moved.selectedModel, "first");
    assert.equal(moved.modelCatalog?.status, "unknown");
    assert.equal(moved.modelCatalog?.lastSuccessfulAt, undefined);
    assert.equal(moved.lastCheckedAt, undefined);
  });
});

test("a running client cannot read the credential saved for a replacement route", async () => {
  const requests: string[] = [];
  await withSettingsFixture(async ({ service, registry }) => {
    const first = "http://127.0.0.1:17851/v1/chat/completions", second = "http://127.0.0.1:17852/v1/chat/completions";
    const id = "openai-compatible", model = "local-fixture";
    await service.setManualModel(id, model, {endpoint:first});
    await service.saveSecret(id, "api-key", "fixture-a");
    const prior = registry.get(id), input = protocolRequest(testProfile("openai-chat", first), model);
    const consume = async (provider: typeof prior) => {
      for await (const _ of provider.stream(input, new AbortController().signal)) { /* drain the stream */ }
    };
    await service.setManualModel(id, model, {endpoint:second});
    await consume(prior);
    assert.deepEqual(requests, [first]);
    await service.saveSecret(id, "api-key", "fixture-b");
    await assert.rejects(consume(prior), /鉴权/u);
    await consume(registry.get(id));
    assert.deepEqual(requests, [first, second]);
  }, async url => {
    requests.push(String(url));
    return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
});

test("a replacement endpoint cannot use the previous account during or after a rejected host credential update", async t => {
  await withSettingsFixture(async ({ service, registry, secrets, store }) => {
    const profile = "openai-compatible", model = "work-model";
    const first = "http://127.0.0.1:41001/v1", second = "http://127.0.0.1:41002/v1";
    await service.prepareHostRoute(profile, model, { endpoint: first }, "synthetic-A");
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    const write = t.mock.method(secrets, "setSecret", async () => {
      entered(); await gate; return { configured: false, message: "synthetic denial" };
    });
    const pending = service.prepareHostRoute(profile, model, { endpoint: second }, "synthetic-B");
    await waiting;
    const exposedDuringSave = registry.find(profile, model);
    release();
    const outcome = await Promise.allSettled([pending]);
    write.mock.restore();
    assert.equal(Boolean(exposedDuringSave), false, "no client may borrow the old key for the new endpoint");
    assert.equal(outcome[0].status, "rejected");
    assert.equal(registry.find(profile, model), undefined);
    const reopened = new ProviderSettingsService(store, secrets, new ProviderRegistry());
    await reopened.initialize();
    const state = () => reopened.catalogSnapshot().profiles.find(item => item.profile.id === profile)!;
    assert.equal(state().selectable, false);
    assert.equal((await reopened.prepareHostRoute(profile, model, { endpoint: second }, "")), undefined);
    assert.equal((await reopened.testConnection(profile)).connected, false);
    await reopened.saveSecret(profile, "api-key", "synthetic-B");
    assert.equal(state().selectable, true);
    assert.ok(await reopened.prepareHostRoute(profile, model, { endpoint: second }, ""));
  });
});

test("an interrupted final registration stays unavailable after reopening until explicitly confirmed", async t => {
  await withSettingsFixture(async ({ service, secrets, registry, store }) => {
    const id = "openai-compatible", model = "local-only", endpoint = "http://127.0.0.1:42002/v1";
    await service.prepareHostRoute(id, model, { endpoint: "http://127.0.0.1:42001/v1" }, "synthetic-A");
    const save = store.saveProviderSettings.bind(store);
    const failure = t.mock.method(store, "saveProviderSettings", async (input: Parameters<typeof save>[0]) => {
      if ("profiles" in input && input.profiles[id].endpoint === endpoint && !input.profiles[id].pendingCredentialField) {
        throw new Error("fixture final commit");
      }
      await save(input);
    });
    await assert.rejects(service.prepareHostRoute(id, model, { endpoint }, "synthetic-B"), /fixture final commit/);
    failure.mock.restore();
    assert.equal(registry.find(id, model), undefined);
    const restored = new ProviderSettingsService(store, secrets, registry);
    await restored.initialize();
    assert.equal(registry.find(id, model), undefined);
    assert.equal(restored.isModelAvailable(id, model), false);
    assert.equal((await restored.refreshModelCatalog(id)).status, "failed");
    assert.ok(await restored.prepareHostRoute(id, model, { endpoint }, "synthetic-B"));
  });
});
