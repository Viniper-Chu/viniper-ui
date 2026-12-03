import type { PersistedExtensionMetadata } from "../../src/core/extension-contracts";
import type { ExtensionPersistence } from "../../src/core/ports";

export class MemoryExtensionStore implements ExtensionPersistence {
  private value: PersistedExtensionMetadata = { enabledSkillsBySession: {} };
  async loadExtensionMetadata() { return structuredClone(this.value); }
  async saveExtensionMetadata(value: PersistedExtensionMetadata) { this.value = structuredClone(value); }
  async updateExtensionMetadata(update: (current: PersistedExtensionMetadata) => PersistedExtensionMetadata) {
    await this.saveExtensionMetadata(update(structuredClone(this.value)));
  }
}
