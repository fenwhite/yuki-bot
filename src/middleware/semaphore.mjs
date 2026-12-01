/**
 * 全局并发闸：超过上限时自旋等待（上限通常很小，成本可忽略）。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Semaphore {
  constructor({ max = 2 } = {}) {
    this.max = Math.max(1, max);
    this.active = 0;
  }

  async acquire() {
    while (this.active >= this.max) {
      await sleep(50);
    }
    this.active++;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
  }
}