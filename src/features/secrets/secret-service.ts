import { SerialOperations } from "../../core/serial-operations";
import { SecretReferencePersistence, SecretVault } from "../../core/ports";
import { SecretReference, SecretSnapshot } from "../../core/security-contracts";

export type SecretListener = (snapshot: SecretSnapshot) => void;

export class SecretService {
  private readonly access = new SerialOperations();
  private readonly references = new Map<string, SecretReference>();
  private readonly listeners = new Set<SecretListener>();

  constructor(
    private readonly vault: SecretVault,
    private readonly persistence: SecretReferencePersistence,
    private readonly now: () => number = Date.now,
  ) {}

  initialize(): Promise<void> {
    return this.access.run(async () => {
      for (const reference of await this.persistence.loadSecretReferences()) this.references.set(reference.id, reference);
      if (this.vault.isEncryptionAvailable()) {
        for (const reference of this.references.values()) {
          reference.configured = await this.vault.isConfigured(reference.id);
        }
        await this.persist();
      }
      this.publish();
    });
  }

  subscribe(listener: SecretListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  setSecret(id: string, value: string): Promise<{ configured: boolean; message: string }> {
    return this.access.run(async () => {
      if (!this.vault.isEncryptionAvailable()) {
        return { configured: false, message: "系统安全存储当前不可用，未保存密钥。" };
      }
      if (!value.trim()) return { configured: false, message: "请输入新的密钥。" };
      const result = await this.vault.setSecret(id, value);
      if (result !== "unchanged" || !this.references.get(id)?.configured) {
        this.references.set(id, { id, configured: true, updatedAt: this.now() });
      }
      await this.persist();
      this.publish();
      return { configured: true, message: "密钥已由系统安全存储加密保存；不会回显。" };
    });
  }

  deleteSecret(id: string): Promise<{ configured: false; message: string }> {
    return this.access.run(async () => {
      await this.vault.deleteSecret(id);
      this.references.set(id, { id, configured: false, updatedAt: this.now() });
      await this.persist();
      this.publish();
      return { configured: false, message: "密钥已删除。" };
    });
  }

  readForProvider(id: string): Promise<string | null> {
    return this.access.run(() => this.readAvailable(id));
  }

  /** Captures only the public reference. Replacing or deleting it revokes this reader. */
  bindReader(id: string): () => Promise<string | null> {
    const reference = this.references.get(id);
    return () => this.access.run(() => reference?.configured && this.references.get(id) === reference
      ? this.readAvailable(id) : null);
  }

  private readAvailable(id: string): Promise<string | null> {
    return this.vault.isEncryptionAvailable() ? this.vault.readSecret(id) : Promise.resolve(null);
  }

  isConfigured(id: string): boolean {
    return this.vault.isEncryptionAvailable() && (this.references.get(id)?.configured ?? false);
  }

  snapshot(): SecretSnapshot {
    const encryptionAvailable = this.vault.isEncryptionAvailable();
    return {
      encryptionAvailable,
      references: [...this.references.values()].map((reference) => ({
        ...reference,
        configured: encryptionAvailable && reference.configured,
      })),
      message: encryptionAvailable
        ? "密钥只由主进程安全存储持有，界面不会读取明文。"
        : "系统安全存储不可用；密钥功能已安全关闭。",
    };
  }

  private persist(): Promise<void> {
    return this.persistence.saveSecretReferences([...this.references.values()].map((reference) => ({ ...reference })));
  }

  private publish(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}
