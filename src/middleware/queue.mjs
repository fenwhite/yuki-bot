/**
 * 队列层：消息合并窗口 + 按会话串行 + 全局并发闸。
 *
 * 从 router 抽出的原因：这三件事都是"任务调度"，不关心消息内容，
 * 也不关心模型调用。Router 只需要 push 一条 hit、拿回合并后的 hit。
 *
 *   SerialQueue  同一 key 串行执行（同一个人不会并发跑两轮）
 */

/**
 * 按 key 串行执行任务：同一个 key 的 Promise 链尾接尾，避免并发跑两轮。
 *
 * 任何一个任务抛错都不会断链（链上挂 catch），错误只记日志。
 */
export class SerialQueue {
  constructor({ log } = {}) {
    this.log = log || console.log;
    this.tails = new Map(); // key -> Promise
  }

  /**
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  run(key, fn) {
    const tail = this.tails.get(key) || Promise.resolve();
    const next = tail.then(fn).catch((e) => {
      this.log(`[router] queue error: ${e.stack || e.message}`);
      return undefined;
    });
    this.tails.set(key, next);
    next.finally(() => {
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
    return next;
  }

  get size() {
    return this.tails.size;
  }
}


/**
 * 通用异步任务队列。
 *
 * 单 worker 串行执行，避免 Ollama 与 DSH 并发打架；
 * 每个任务有总超时和有限重试；失败调 onError 收尾。
 *
 * 日志覆盖任务全生命周期：queued（入队）→ start（开始执行，带排队
 * 等待时长）→ done / gave up（收尾）。排队等待单独打点，便于区分
 * "还在队列里" 和 "已经跑起来了"（语音合成长达几十秒时尤其有用）。
 */
export class Outbox {
  constructor({ log, timeoutMs = 180000, retry = 0, maxQueue = 10 } = {}) {
    this.log = log || console.log;
    this.timeoutMs = timeoutMs;
    this.retry = retry;
    this.maxQueue = maxQueue;
    this.queue = [];
    this.running = false;
    this.seq = 0;
  }

  /**
   * 入队。
   * @returns {{ok:true,id:string} | {ok:false,reason:'full'}}
   */
  submit({ label = 'job', task, onError }) {
    if (this.queue.length >= this.maxQueue) {
      this.log(`[outbox] queue full (${this.maxQueue}), rejected (${label})`);
      return { ok: false, reason: 'full' };
    }
    const id = `job-${++this.seq}`;
    this.queue.push({ id, label, task, onError, enqueuedAt: Date.now() });
    this.log(`[outbox] queued ${id} (${label}), pending=${this.queue.length}`);
    this._drain();
    return { ok: true, id };
  }

  size() {
    return this.queue.length;
  }

  async _drain() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      const started = Date.now();
      const waited = started - (job.enqueuedAt ?? started);
      this.log(`[outbox] ${job.id} start (${job.label}), waited ${waited}ms, pending=${this.queue.length}`);
      let attempt = 0;
      let done = false;
      let lastError = null;

      while (!done && attempt <= this.retry) {
        attempt++;
        try {
          await this._withTimeout(Promise.resolve().then(job.task), this.timeoutMs);
          done = true;
        } catch (e) {
          lastError = e;
          this.log(`[outbox] ${job.id} attempt ${attempt} failed: ${e.message}`);
        }
      }

      const cost = Date.now() - started;
      if (done) {
        this.log(`[outbox] ${job.id} done in ${cost}ms`);
      } else {
        this.log(`[outbox] ${job.id} gave up after ${attempt} attempt(s), ${cost}ms`);
        try {
          await job.onError?.(lastError);
        } catch (e) {
          this.log(`[outbox] ${job.id} onError failed: ${e.message}`);
        }
      }
    }
    this.running = false;
  }

  _withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`outbox job timeout ${ms}ms`)), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }
}