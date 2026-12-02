// 轻量异步队列：生产者随时 push，消费者 for-await 逐条拉取。
// 用于并行任务（只读工具滚动池、并行子代理）把事件实时汇入主循环。
export class AsyncQueue<T> {
  private buf: T[] = [];
  /** head 游标：shift() 每次都要搬移整个数组，事件多时是 O(n²) */
  private head = 0;
  private waiter: (() => void) | null = null;
  private done = false;

  push(item: T): void {
    if (this.done) return;
    this.buf.push(item);
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w();
    }
  }

  close(): void {
    this.done = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w();
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      while (this.head < this.buf.length) {
        const item = this.buf[this.head++];
        // 已消费的前缀定期压缩，避免长流里数组无限增长
        if (this.head >= 1024 && this.head * 2 >= this.buf.length) {
          this.buf = this.buf.slice(this.head);
          this.head = 0;
        }
        yield item;
      }
      if (this.done) return;
      await new Promise<void>((r) => { this.waiter = r; });
    }
  }
}
