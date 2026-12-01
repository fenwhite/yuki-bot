
/**
 * 合并窗口。
 *
 * 每来一条新消息重置静默计时；从第一条算起超过"最长等待"强制 flush；
 * 攒满 maxMessages 立即 flush；净化链的 MergedCharLimitHandler 判定超限时
 * 先 flush 旧 buffer 再开新的（同步调用，避免异步 push 时机错乱）。
 */
export class MergeWindow {
  /**
   * @param {{config:object, sanitize?:object, log?:Function, onReady:(hit:object)=>void}} opts
   */
  constructor({ config, sanitize, log, onReady }) {
    this.config = config;
    this.sanitize = sanitize || null;
    this.log = log || console.log;
    this.onReady = onReady;
    this.pending = new Map(); // sessionKey -> { items, timer, firstAt }
  }

  _windowFor(hit) {
    return hit.kind === 'private'
      ? this.config.mergeWindowMsPrivate ?? 10000
      : this.config.mergeWindowMs ?? 3000;
  }

  _maxWaitFor(hit) {
    return hit.kind === 'private'
      ? this.config.mergeMaxWaitMsPrivate ?? 30000
      : this.config.mergeMaxWaitMs ?? 10000;
  }

  /** 把消息放进合并缓冲，等待窗口结束。 */
  push(hit) {
    const key = hit.sessionKey;
    let buf = this.pending.get(key);
    let flushed = false;

    // v1.4 MergedCharLimitHandler：字符总数超限 → 先 flush 旧 buffer 再开新的
    if (this.sanitize?.mergedLimit && buf) {
      const lc = this.sanitize.mergedLimit.process({
        text: hit.text || '',
        buffer: buf,
        log: this.log,
      });
      if (lc?.flushed) {
        this.flush(key);
        flushed = true;
      }
    }

    if (flushed || !buf) {
      // flushed：旧 buf 已释放，新建 buffer 接收当前 hit
      buf = { items: [], timer: null, firstAt: Date.now() };
      this.pending.set(key, buf);
    }

    buf.items.push(hit);

    if (buf.timer) clearTimeout(buf.timer);

    const elapsed = Date.now() - buf.firstAt;
    const remain = Math.max(0, this._maxWaitFor(hit) - elapsed);
    const delay = Math.min(this._windowFor(hit), remain);
    buf.timer = setTimeout(() => this.flush(key), delay);

    const limit = this.config.mergeMaxMessages ?? 10;
    if (buf.items.length >= limit) {
      this.log(`[router] merge buffer full (${buf.items.length}), flushing early`);
      this.flush(key);
    }
  }

  /** 窗口结束：合并成一条任务交给 onReady。 */
  flush(key) {
    const buf = this.pending.get(key);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    this.pending.delete(key);

    const items = buf.items;
    if (!items.length) {
      this.log(`***ERROR [router] flushMerged: no items for ${key}`);
      return;
    }

    const first = items[0];
    const text = items.map((h) => h.text).filter(Boolean).join('\n').trim();
    const replied = items.flatMap((h) => h.replied || []); // 窗口内所有引用一并带上

    // v2: images 必须显式 flatMap——此前 {...first} 只保留首条消息的图，
    // 同窗后续消息的图片会静默丢失（"图文同窗"的核心 bug）。
    // 聚合字段写在 ...first 之后，避免被首条覆盖。
    // 数量截断不在这里做：留给 router 按"每轮 maxImages"统一截一次，
    // 否则 10 条消息 × 3 张 = 30 次串行 Ollama，必破 outbox 180s jobTimeout。
    const merged = {
      ...first, // atSelf / kind / sessionKey / userId / isMaster 等会话字段沿用首条
      text,
      images: items.flatMap((h) => h.images || []),
      totalImages: items.reduce((n, h) => n + (h.totalImages || 0), 0),
      rejectedImages: items.reduce((n, h) => n + (h.rejectedImages || 0), 0),
      count: items.length,
      replied,
    };

    if (items.length > 1) {
      this.log(`[router] merged ${items.length} message(s) for ${key} images=${merged.images.length}`);
    }

    this.onReady(merged);
  }

  /** 是否有会话正在攒消息（主动会话用它避让被动回复）。 */
  get size() {
    return this.pending.size;
  }

  /** 停止所有窗口计时器（进程退出 / 测试收尾）。 */
  stop() {
    for (const [, buf] of this.pending) {
      if (buf.timer) clearTimeout(buf.timer);
    }
    this.pending.clear();
  }
}