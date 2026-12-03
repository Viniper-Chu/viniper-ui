/** Each caller owns its result. The next operation waits only for settlement. */
export class SerialOperations {
  private tail = Promise.resolve();

  run<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  settled(): Promise<void> { return this.tail; }
}
