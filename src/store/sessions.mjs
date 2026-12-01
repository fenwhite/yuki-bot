import { docHandle } from './ports.mjs';
import { sessionKey } from '../utils/keys.mjs';

/**
 * 会话键 → { sessionId, createdAt } 持久化映射。
 *
 * DSH 原生会话维护上下文（含压缩与缓存），bridge 只负责存映射，
 * 不动 $DSH_HOME/sessions 里的会话文件。
 *
 * 持久化走 DocPort（storage-plan）：构造必须传 { doc, name? }（默认名 sessions.json）。
 *
 * 键格式由 keys.mjs 统一生成（三处共用，别在这里手拼）：
 *   group   "<QQ号>"          群聊（沿用旧键，保证老数据不丢）
 *   private "private:<QQ号>"   私聊
 *   active  "active:<QQ号>"    主动开口（v1.2，与上面两个完全隔离）
 *
 * 注意：同一 user_id 在不同群共享会话（当前选择）。
 * 若要按群隔离，把 key 改成 `${group_id}:${user_id}`。
 */
export class SessionStore {
  /**
   * @param {{doc:object, name?:string}} opts 必须传 DocPort（默认名 sessions.json）。
   */
  constructor(opts) {
    this.store = docHandle({ ...(opts || {}), defaultName: 'sessions.json' });
    this.map = new Map();
  }

  async load() {
    const obj = await this.store.read();
    this.map = obj && typeof obj === 'object' ? new Map(Object.entries(obj)) : new Map();
    return this;
  }

  /**
   * 生成会话键（scope：group / private / active）。
   * 只是 keys.mjs 的转出，方便调用方 `sessions.keyFor(uid, 'active')`。
   */
  keyFor(userId, scope = 'group') {
    return sessionKey(userId, scope);
  }

  get(userId) {
    const v = this.map.get(String(userId));
    return v ? v.sessionId : null;
  }

  async set(userId, sessionId) {
    this.map.set(String(userId), {
      sessionId,
      createdAt: new Date().toISOString(),
    });
    await this.store.write(Object.fromEntries(this.map));
  }

  async delete(userId) {
    this.map.delete(String(userId));
    await this.store.write(Object.fromEntries(this.map));
  }

  /** 清空全部映射（tool-mode 工具面变更的运维口子；scripts/storage.mjs 用）。 */
  async clear() {
    this.map = new Map();
    await this.store.write({});
  }
}
