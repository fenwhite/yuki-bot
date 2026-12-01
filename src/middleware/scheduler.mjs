import { Cron } from 'croner';

/**
 * 调度抽象：Croner 唯一入口（src/middleware/，与 queue/merge-window/semaphore 同层）。
 *
 * 为什么抽这一层而不是直接在 proactive.mjs 里 new Cron：
 *   ① interaction / heartbeat 两种 tick 共用 catch/unref/命名/抖动约定；
 *   ② 测试可注入 FakeScheduler（不依赖真实时间），e2e 断言不退化；
 *   ③ 未来换 BullMQ / 系统 cron 只换这一层实现，proactive.mjs 不动。
 *
 * 抖动约定（重要）：jitterMs 是**幅度**——调度层内部抽样一次 U(0, jitterMs)（symmetric
 * 时为 ±jitterMs）叠加到触发时刻上。业务层只传幅度，不要自己抽样（否则双重抖动）。
 *
 * Croner 事实（v10 已核对）：无 maxJitter 选项（抖动必须这里实现）；one-shot 用 Date
 * pattern 且过去时刻永不触发（内部保证 at >= now+1）；内部每 30s 分块重排 setTimeout，
 * 任意远的未来 Date 都安全（顺带修 24.8 天截断 + 休眠漂移）。
 */
export class Scheduler {
  /**
   * @param {{log?:Function, now?:()=>number, random?:()=>number}} opts
   *   now 仅用于把 delay 折算成绝对 Date；random 供 jitter 抽样，测试可注入
   */
  constructor({ log, now, random } = {}) {
    this.log = log || (() => {});
    this.now = now || (() => Date.now());
    this.random = random || Math.random;
    this.jobs = new Map(); // id → entry { id, mode, job, evaluator?, anchor?, ... }
  }

  /**
   * 一次性延迟触发。
   * @param {string} id 任务 id（同 id 再注册会先 cancel，语义同原 clearTimeout）
   * @param {number} delayMs 基础延迟（不含抖动）
   * @param {number} jitterMs 抖动**幅度**（0 = 精确；内部抽样 U(0, jitterMs)）
   * @param {Function} fn 同步或返回 Promise；异常由 catch 兜住
   * @param {{symmetric?:boolean}} [opts] symmetric=true 时抖动为 ±jitterMs
   */
  scheduleOnce(id, delayMs, jitterMs, fn, { symmetric = false } = {}) {
    this.cancel(id);
    const now = this.now();
    // 至少 +1ms：Date 恰好等于 now 时 Croner 视为已过期、永不触发
    const at = new Date(Math.max(now + 1, now + Math.max(1, delayMs) + this._offset(jitterMs, symmetric)));
    const entry = { id, mode: 'once', at, fn, job: null };
    entry.job = new Cron(at, this._opts(id), async () => {
      try {
        await fn();
      } finally {
        this.jobs.delete(id); // one-shot 执行完自动出表
      }
    });
    this.jobs.set(id, entry);
    return entry;
  }

  /**
   * 周期触发。
   * jitterMs = 0 → 原生 Cron recurring；
   * jitterMs > 0 → 网格锚定自调度链：paused Cron 当 pattern 计算器，一次性 Cron 逐轮注册，
   *   fireAt = nominal + 抖动，到点后以「本网格」为 anchor 续排（抖动不累积漂移）。
   * @param {string} id
   * @param {string} cronExpr 标准 cron（Croner 支持 5/6/7 段）
   * @param {number} jitterMs 抖动幅度
   * @param {Function} fn
   * @param {{symmetric?:boolean}} [opts]
   */
  scheduleRecurring(id, cronExpr, jitterMs, fn, { symmetric = false } = {}) {
    this.cancel(id);
    const entry = {
      id,
      mode: 'recurring',
      cronExpr,
      jitterMs,
      fn,
      symmetric,
      anchor: null,
      evaluator: null,
      job: null,
      at: null,
      cancelled: false,
    };
    if (!jitterMs) {
      entry.job = new Cron(cronExpr, this._opts(id), fn);
      entry.at = entry.job.nextRun() || null;
    } else {
      entry.evaluator = new Cron(cronExpr, { paused: true }); // 只算网格，不触发
      this._armRecurring(entry);
    }
    this.jobs.set(id, entry);
    return entry;
  }

  /** 网格锚定自调度：nominal = nextRun(anchor)，fireAt = nominal ± 抖动，执行后以本网格续排。 */
  _armRecurring(entry) {
    if (entry.cancelled) return;
    const anchor = entry.anchor ? new Date(entry.anchor.getTime() + 1) : new Date(this.now());
    const nominal = entry.evaluator.nextRun(anchor);
    if (!nominal) {
      this.log(`[scheduler] recurring id=${entry.id} no further run`);
      return;
    }
    entry.anchor = nominal; // 关键：锚定本网格（不是 now），抖动不累积漂移

    // 防触发点倒挂：抖动幅度钳制在半个网格间距内
    const next = entry.evaluator.nextRun(new Date(nominal.getTime() + 1));
    const gap = next ? next.getTime() - nominal.getTime() : Infinity;
    const amp = Math.min(entry.jitterMs, gap / 2);

    const at = new Date(Math.max(this.now() + 1, nominal.getTime() + this._offset(amp, entry.symmetric)));
    entry.at = at;
    entry.job = new Cron(at, this._opts(entry.id), async () => {
      try {
        await entry.fn();
      } finally {
        if (!entry.cancelled) this._armRecurring(entry); // 无论成败都续排，链不断
      }
    });
  }

  cancel(id) {
    const entry = this.jobs.get(id);
    if (!entry) return;
    entry.cancelled = true;
    entry.job?.stop();
    entry.evaluator?.stop();
    this.jobs.delete(id);
  }

  stopAll() {
    for (const id of [...this.jobs.keys()]) this.cancel(id);
  }

  /** 纯计算下个触发点（paused 探针，不注册任务）。无未来点返回 null。 */
  nextRun(cronExpr) {
    const probe = new Cron(cronExpr, { paused: true });
    const next = probe.nextRun();
    probe.stop();
    return next || null;
  }

  has(id) {
    return this.jobs.has(id);
  }

  get size() {
    return this.jobs.size;
  }

  list() {
    return [...this.jobs.values()].map((e) => ({
      id: e.id,
      mode: e.mode,
      at: e.at || null,
      cronExpr: e.cronExpr || null,
    }));
  }

  /**
   * 立即执行一次已注册任务（测试 / 调试用，业务层请勿依赖）。
   *
   * 语义（与 FakeScheduler 拉齐，见 docs/scheduler-trigger-plan.md §2）：
   *   - mode='once'      → 先停计时器并出表，再执行 fn（避免手动跑后到点再跑一次）
   *   - mode='recurring' → 只执行一次 fn，**排期完全不动**（不续排、不顺延、不影响 anchor）
   *
   * @param {string} id 任务 id
   * @returns {Promise<boolean>} true=已执行；false=无此任务（未注册或已出表），不抛错
   * @throws fn 自身的异常**透传**给调用方（区别于 cron 路径的 catch+log）
   */
  async trigger(id) {
    const entry = this.jobs.get(id);
    if (!entry) return false; // ① 未注册 → false，不抛
    if (entry.mode === 'once') {
      entry.job?.stop(); // ② 先停计时器：防 fn 跑得久时到点自然触发造成二次执行
      this.jobs.delete(id); // ③ 出表在前（与 Fake.runOnce 同为 delete-then-run）
    }
    await entry.fn(); // ④ 必须是原始 fn，绝不调 Cron 回调包装（陷阱 A：否则会续排双链）
    return true;
  }

  /** 抖动抽样：after = [0, amp)；symmetric = [-amp, +amp)。amp ≤ 0 恒为 0。 */
  _offset(amp, symmetric) {
    const j = Number.isFinite(amp) && amp > 0 ? amp : 0;
    if (!j) return 0;
    return symmetric ? (this.random() * 2 - 1) * j : this.random() * j;
  }

  /** 统一选项：unref 不阻进程退出；catch 兜住 handler 的同步/异步异常。 */
  _opts(id) {
    return {
      unref: true,
      catch: (e) => this.log(`***ERROR [scheduler] job=${id} ${e.stack || e.message}`),
    };
  }
}
