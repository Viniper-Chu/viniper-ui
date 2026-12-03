import { DEFAULT_PRODUCT_SETTINGS, MAX_RUN_CONCURRENCY } from "../../core/cp7-contracts";

/** One FIFO admission queue per service. A workflow may delegate while holding its own slot. */
export class WorkflowSlots {
  readonly limit: number;
  private used = 0;
  private readonly waiting = new Set<() => void>();

  constructor(limit: number | undefined, private readonly cancelledMessage: string) {
    const requested = limit ?? DEFAULT_PRODUCT_SETTINGS.maxConcurrentRuns;
    this.limit = Number.isNaN(requested) ? DEFAULT_PRODUCT_SETTINGS.maxConcurrentRuns : Math.min(MAX_RUN_CONCURRENCY, Math.max(1, Math.floor(requested)));
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error(this.cancelledMessage);
    if (this.used < this.limit) {
      this.used++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiting.delete(grant);
          reject(new Error(this.cancelledMessage));
        };
        this.waiting.add(grant);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else {
        this.used--;
      }
    };
  }
}
