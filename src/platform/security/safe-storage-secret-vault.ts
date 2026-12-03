import { safeStorage } from "electron";
import { SecretVault } from "../../core/ports";
import { clearEncryptedRecord, readEncryptedRecords, updateEncryptedRecords } from "./encrypted-records.js";

export class SafeStorageSecretVault implements SecretVault {
  constructor(private readonly encryptedPath: string, private readonly storage = safeStorage) {}

  isEncryptionAvailable(): boolean {
    return this.storage.isEncryptionAvailable();
  }

  async setSecret(id: string, value: string): Promise<void> {
    if (!this.isEncryptionAvailable()) throw new Error("系统安全存储不可用，密钥未保存。");
    const encoded = (await this.storage.encryptStringAsync(value)).toString("base64");
    updateEncryptedRecords(this.encryptedPath, records => { records[id] = encoded; });
  }

  async readSecret(id: string): Promise<string | null> {
    if (!this.isEncryptionAvailable()) return null;
    const encoded = readEncryptedRecords(this.encryptedPath)[id];
    if (typeof encoded !== "string" || !encoded) return null;
    let decrypted;
    try {
      decrypted = await this.storage.decryptStringAsync(Buffer.from(encoded, "base64"));
    } catch {
      throw new Error("已保存密钥无法由当前系统账户解密。");
    }
    if (decrypted.shouldReEncrypt) {
      const migrated = (await this.storage.encryptStringAsync(decrypted.result)).toString("base64");
      updateEncryptedRecords(this.encryptedPath, records => {
        if (records[id] !== encoded) return false;
        records[id] = migrated;
      });
    }
    return decrypted.result;
  }

  async deleteSecret(id: string): Promise<void> {
    clearEncryptedRecord(this.encryptedPath, id);
  }

  async isConfigured(id: string): Promise<boolean> {
    const encoded = readEncryptedRecords(this.encryptedPath)[id];
    return typeof encoded === "string" && encoded.length > 0;
  }
}
