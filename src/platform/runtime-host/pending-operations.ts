/** Stop accepting input before draining. Each transport owns its own error replies. */
export class PendingOperations {
  private readonly tasks = new Set<Promise<void>>();

  track(task: Promise<void>): void {
    this.tasks.add(task);
    const settled = () => { this.tasks.delete(task); };
    void task.then(settled, settled);
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.tasks);
  }
}
