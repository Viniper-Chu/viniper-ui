import { SerialOperations } from "../../core/serial-operations";
import { DEFAULT_PRODUCT_SETTINGS, isRunConcurrency, MAX_RUN_CONCURRENCY, ProductSettingsSnapshot } from "../../core/cp7-contracts";

export interface ProductSettingsPersistence {
  load(key: string): Promise<unknown>;
  save(key: string, value: unknown): Promise<void>;
}

const STORAGE_KEY = "cp7.product-settings";

export class ProductSettingsService {
  private value: ProductSettingsSnapshot;
  private initialization?: Promise<void>;
  private readonly writes = new SerialOperations();

  constructor(
    private readonly persistence: ProductSettingsPersistence,
    defaults: Partial<ProductSettingsSnapshot> = {},
  ) {
    this.value = normalize({ ...DEFAULT_PRODUCT_SETTINGS, ...defaults });
  }

  initialize(): Promise<void> {
    this.initialization ??= Promise.resolve().then(() => this.persistence.load(STORAGE_KEY)).then(stored => {
      if (stored && typeof stored === "object" && !Array.isArray(stored)) this.value = normalize({ ...this.value, ...stored }, this.value);
    }).catch(error => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  snapshot(): ProductSettingsSnapshot { return { ...this.value }; }

  update(input: Partial<ProductSettingsSnapshot>): Promise<ProductSettingsSnapshot> {
    const patch = { ...input };
    return this.writes.run(async () => {
      await this.initialize();
      const next = normalize({ ...this.value, ...patch });
      await this.persistence.save(STORAGE_KEY, next);
      this.value = next;
      return this.snapshot();
    });
  }
}

function invalidSetting(key: keyof ProductSettingsSnapshot, value: unknown): string | undefined {
  if (typeof DEFAULT_PRODUCT_SETTINGS[key] === "boolean" && typeof value !== "boolean") return `设置 ${key} 需要布尔值。`;
  if (key === "maxConcurrentRuns" && !isRunConcurrency(value)) return `全局并发必须是 1 到 ${MAX_RUN_CONCURRENCY} 之间的整数。`;
  if (key === "localModelConcurrency" && !isRunConcurrency(value)) return `本地模型并发必须是 1 到 ${MAX_RUN_CONCURRENCY} 之间的整数。`;
  if (key === "memoryStaleDays" && !(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return "记忆提醒天数需要非负整数，0 表示关闭时间提醒。";
  if (key === "memoryWarningRatio" && !(typeof value === "number" && value > 0 && value < 1)) return "记忆容量提醒比例无效。";
}

function normalize(value: ProductSettingsSnapshot, existingDefaults?: ProductSettingsSnapshot): ProductSettingsSnapshot {
  for (const key of Object.keys(DEFAULT_PRODUCT_SETTINGS) as (keyof ProductSettingsSnapshot)[]) {
    const error = invalidSetting(key, value[key]);
    if (!error) continue;
    if (!existingDefaults) throw new Error(error);
    // Recover only the malformed historical field and leave the stored record untouched until the next edit.
    Object.assign(value, { [key]: existingDefaults[key] });
  }
  return value;
}
