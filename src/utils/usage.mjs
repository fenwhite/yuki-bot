import { docHandle } from '../store/ports.mjs';

const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * 按天累计 token 用量（totalTokens，含缓存读取）。
 *
 * 文档结构：
 *   { "date": "2026-10-21", "total": 12345, "users": { "2320131959": 6789 } }
 *
 * 跨天自动归零。持久化走 DocPort（storage-plan）：构造必须传 { doc, name? }
 * （默认名 usage.json）。所有写操作串行化，避免并发下 read-modify-write 交错。
 */
export class UsageStore {
  /**
   * @param {{doc:object, name?:string}} opts 必须传 DocPort（默认名 usage.json）。
   */
  constructor(opts) {
    this.store = docHandle({ ...(opts || {}), defaultName: 'usage.json' });
    this.state = { date: dayKey(), total: 0, users: {} };
    this._chain = Promise.resolve();
  }

  async load() {
    const raw = await this.store.read();
    this.state = raw?.date === dayKey() ? raw : { date: dayKey(), total: 0, users: {} };
    if (!this.state.users || typeof this.state.users !== 'object') this.state.users = {};
    return this;
  }

  get total() {
    this._rollover();
    return this.state.total;
  }

  usedBy(userId) {
    this._rollover();
    return this.state.users[String(userId)] || 0;
  }

  /**
   * @returns {null | 'global' | 'user'} 超限类型；null 表示还有额度
   */
  check(userId, dailyLimit, perUserLimit) {
    this._rollover();
    if (dailyLimit > 0 && this.state.total >= dailyLimit) return 'global';
    if (perUserLimit > 0 && this.usedBy(userId) >= perUserLimit) return 'user';
    return null;
  }

  /** 累加用量；返回串行化后的 Promise，调用方可 await 确保落盘。 */
  add(userId, tokens) {
    const n = Number(tokens) || 0;
    if (n <= 0) return this._chain;
    this._chain = this._chain
      .then(async () => {
        this._rollover();
        this.state.total += n;
        const key = String(userId);
        this.state.users[key] = (this.state.users[key] || 0) + n;
        await this.store.write(this.state);
      })
      .catch(() => {});
    return this._chain;
  }

  _rollover() {
    const today = dayKey();
    if (this.state.date !== today) {
      this.state = { date: today, total: 0, users: {} };
    }
  }
}
