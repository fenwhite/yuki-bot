import { docHandle } from '../../store/ports.mjs';

/**
 * 近期群聊环形缓冲（data/proactive/users/<qq>/recent.json）。
 *
 * 给装配器当"近期对话"段的真数据源——被动聊天的原文（只记目标用户
 * 与 bot 相关的那几条，过滤由调用方 onRecent 负责，这里只做环形）。
 *
 * 无状态：不持有 items 内存镜像。数据只在 docs 表的 `recent.json`，
 * push/list 每次直接从库里读回、处理、必要时写回（并发由调用方串行链保序）。
 *
 * 条目：{ ts, userId, name, text }，按时间升序，最多 maxItems 条，
 * 超出丢最旧（FIFO）。
 */

const MAX_ITEMS_DEFAULT = 20;

export class RecentStore {
  /**
   * @param {{doc:object, name:string, maxItems?:number, log?:Function}} opts
   *   doc+name = 端口（storage-plan）；path 旧签名已随 file 驱动删除。
   */
  constructor({ doc, name, maxItems, log } = {}) {
    this.store = docHandle({ doc, name, log });
    this.maxItems = maxItems ?? MAX_ITEMS_DEFAULT;
  }

  /** 无内存镜像：load 空操作（数据只在库里）。 */
  async load() {
    return this;
  }

  /** 追加一条（read-modify-write；ts 缺省用当前时间）。 */
  async push({ ts, userId, name, text }) {
    const raw = await this.store.read();
    let items = Array.isArray(raw?.items) ? raw.items : [];
    items.push({
      ts: ts ?? Date.now(),
      userId: String(userId ?? ''),
      name: String(name ?? ''),
      text: String(text ?? ''),
    });
    if (items.length > this.maxItems) items = items.slice(items.length - this.maxItems);
    await this.store.write({ items });
  }

  /** 最近 N 条（默认全部，时间升序）。 */
  async list(n = Infinity) {
    const raw = await this.store.read();
    const items = Array.isArray(raw?.items) ? raw.items : [];
    return n === Infinity ? items : items.slice(-n);
  }
}
