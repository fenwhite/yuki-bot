/**
 * 错误暂存池：按 sessionKey 暂存"未告知 LLM 的异常"。
 *
 * 五个感知点（agent / vision / tts / sticker / deliver，见 define/error.mjs）的失败
 * 都会调 note() 落一条记录；router._runAgent 在每次调用前 peek() 把积压的
 * notice 拼进输入，调用成功后 drain() 清除——失败继续积压顺延到再下次。
 *
 * 纯内存、不落盘：故障感知是短时上下文，重启丢失可接受，且故障期间写文件
 * 本身不可靠。封顶（maxPerSession 丢最旧）+ 过期（maxAgeMs）双保险防无限增长。
 */
import { describeError } from '../define/error.mjs';

export class ErrorMemory {
  /**
   * @param {{enabled?:boolean, maxPerSession?:number, maxAgeMs?:number, log?:Function}} opts
   */
  constructor({ enabled = true, maxPerSession = 5, maxAgeMs = 3600000, log = console.log } = {}) {
    this.enabled = enabled !== false;
    const mps = Number(maxPerSession);
    this.maxPerSession = Number.isFinite(mps) && mps > 0 ? Math.floor(mps) : 5;
    const ma = Number(maxAgeMs);
    this.maxAgeMs = Number.isFinite(ma) && ma > 0 ? ma : 3600000;
    this.log = typeof log === 'function' ? log : console.log;
    /** @type {Map<string, Array<{source:string, code:string, message:string, at:number}>>} */
    this.store = new Map();
  }

  /** 各 session 条数总和（启动日志用）。 */
  get size() {
    let n = 0;
    for (const list of this.store.values()) n += list.length;
    return n;
  }

  _purge(list, now) {
    if (!this.maxAgeMs) return list;
    return list.filter((e) => now - e.at < this.maxAgeMs);
  }

  /**
   * 记一条。自动补 at、淘汰过期、封顶丢最旧，并打一行日志让"已安排告知"可见。
   * @param {string} sessionKey
   * @param {{source:string, code:string, message:string}} entry normalize*() 的产出
   */
  note(sessionKey, entry) {
    if (!this.enabled || !sessionKey || !entry) return;
    const now = Date.now();
    let list = this.store.get(sessionKey);
    list = list ? this._purge(list, now) : [];
    list.push({ ...entry, at: now });
    while (list.length > this.maxPerSession) list.shift();
    this.store.set(sessionKey, list);
    this.log(`[router] error noted session=${sessionKey} ${describeError(entry)}`);
  }

  /**
   * 取该 session 仍有效（未过期）的条目，按时间正序。不删除。
   * @returns {Array<{source:string, code:string, message:string, at:number}>}
   */
  peek(sessionKey) {
    if (!this.enabled || !sessionKey) return [];
    const list = this.store.get(sessionKey);
    if (!list || list.length === 0) return [];
    return this._purge(list, Date.now());
  }

  /**
   * 取出并清空该 session（仅在 agent 调用成功后调）。
   * @returns {Array<{source:string, code:string, message:string, at:number}>}
   */
  drain(sessionKey) {
    if (!sessionKey) return [];
    const list = this.store.get(sessionKey);
    if (!list || list.length === 0) {
      this.store.delete(sessionKey);
      return [];
    }
    const purged = this._purge(list, Date.now());
    this.store.delete(sessionKey);
    return purged;
  }
}
