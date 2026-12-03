/** An admitted run can acquire a slot later, or finish in the queue without starting a provider. */
export class RunTasks {
  private readonly tasks = new Map<string, {
    done: Promise<void>;
    follow: (work: Promise<void>) => void;
  }>();

  register(id: string): void {
    let follow!: (work: Promise<void>) => void;
    const done = new Promise<void>(resolve => { follow = resolve; });
    this.tasks.set(id, { done, follow });
    // Success has no outstanding work. Retain a failure until a caller observes it.
    void done.then(() => this.tasks.delete(id), () => {});
  }

  follow(id: string, work: Promise<void>): void {
    this.tasks.get(id)!.follow(work);
  }

  async wait(id: string): Promise<void> {
    const task = this.tasks.get(id);
    if (!task) return;
    try { await task.done; }
    finally { if (this.tasks.get(id) === task) this.tasks.delete(id); }
  }

  async drain(settle: (id: string) => Promise<void>, unconfirmed: Iterable<string>): Promise<void> {
    let failure: PromiseRejectedResult | undefined;
    let ids = new Set([...unconfirmed, ...this.tasks.keys()]);
    while (ids.size) {
      const results = await Promise.allSettled([...ids].map(settle));
      ids = new Set(this.tasks.keys());
      failure ??= results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    }
    if (failure) throw failure.reason;
  }
}
