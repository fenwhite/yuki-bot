import { docHandle } from '../store/ports.mjs';

import { parseMessage } from '../define/message.mjs';

/**
 * 校验层：消息"要不要回"的判定，以及跨重启的幂等去重。
 *
 * 从 router 抽出，因为这两件事都有持久化副作用、跟"怎么排队、怎么发"
 * 完全无关。Router 拿到 hit 之后不需要再关心判定细节。
 *
 * 分层：
 *   SeenStore     message_id 环形缓冲 + 延迟落盘（2s 合并写）
 *   InboundGuard  解析 → 黑名单 → 去重 → 群白名单/@ → 私聊权限 → 净化链
 */

/**
 * 去重存储：环形缓冲（默认 1000 条）+ 延迟落盘。
 *
 * 为什么延迟落盘：去重写入频繁但单条价值低，2s 内的多次变更合并成一次
 * 原子写（DocPort：sqlite 事务），避免进程中途退出留下半截数据。
 * 写盘失败只记日志，去重退化为内存态，不影响主流程。
 *
 * 持久化走 DocPort（storage-plan）：构造必须传 { doc, name? }（默认名 seen.json）。
 */
export class SeenStore {
  /**
   * @param {{doc:object, name?:string}} opts 必须传 DocPort（默认名 seen.json）。
   * @param {{size?:number, log?:Function}} [opts2]
   */
  constructor(opts, { size = 1000, log } = {}) {
    this.store = docHandle({ ...(opts || {}), defaultName: 'seen.json' });
    this.size = size;
    this.log = log || console.log;
    this.ids = [];        // 保持插入顺序，用于淘汰最旧
    this.set = new Set(); // O(1) 查询
    this._dirty = false;
    this._timer = null;
  }

  async load() {
    const arr = await this.store.read();
    this.ids = Array.isArray(arr) ? arr : [];
    this.set = new Set(this.ids);
    return this;
  }

  has(messageId) {
    return this.set.has(Number(messageId));
  }

  /**
   * 标记已处理。已存在返回 false（调用方应丢弃），否则写入并返回 true。
   *
   * "查 + 写"在同一个同步块内完成，保证并发下同一条消息恰好一个拿到 true
   * （shouldReply 是 async，仅靠它的检查挡不住竞态）。
   */
  mark(messageId) {
    const id = Number(messageId);
    if (this.set.has(id)) return false;
    this.ids.push(id);
    this.set.add(id);
    while (this.ids.length > this.size) {
      const old = this.ids.shift();
      this.set.delete(old);
    }
    this._dirty = true;
    this._scheduleSave();
    return true;
  }

  _scheduleSave() {
    if (this._timer) return;
    this._timer = setTimeout(async () => {
      this._timer = null;
      if (!this._dirty) return;
      this._dirty = false;
      try {
        await this.store.write(this.ids);
      } catch (e) {
        this.log(`[seen] save failed: ${e.message}`);
      }
    }, 2000);
  }

  /** 立即落盘（关闭 / 单测时用）。 */
  async flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._dirty) return;
    this._dirty = false;
    await this.store.write(this.ids);
    await this.store.flush();
  }
}

/**
 * 准入判定。
 *
 * 校验顺序（便宜的先做）：
 *   1. 可解析性（非消息事件 / 未知 message_type → unparseable）
 *   2. 屏蔽用户 / 去重
 *   3. 群：白名单 + 是否 @ 自己；私聊：private 权限
 *   4. 输入净化链（唯一 async 校验项）
 *
 * 只做判定，不写去重记录——`mark` 由 Router 在判定通过后调用，
 * 保证"判定"与"记录"两步职责分开（也保留并发兜底）。
 */
export class InboundGuard {
  /**
   * @param {{config:object, perms?:object, sanitize?:object, seen:SeenStore, log?:Function, limits?:object}} opts
   */
  constructor({ config, perms, sanitize, seen, log, limits }) {
    this.config = config;
    this.perms = perms || null;
    this.sanitize = sanitize || null;
    this.seen = seen;
    this.log = log || console.log;
    this.limits = limits || {};
  }

  /**
   * @param {object} event OneBot 11 消息事件
   * @param {number|string} [selfId] 机器人 QQ
   * @returns {Promise<{hit: object|null, reason: string|null}>}
   *   reason ∈ unparseable / blocked-user / duplicate / group-not-allowed /
   *            not-at-self / no-private-perm / sanitize-rejected
   */
  async check(event, selfId) {
    const parsed = parseMessage(event, selfId, { perms: this.perms, limits: this.limits });
    if (!parsed) return { hit: null, reason: 'unparseable' };

    if (this.config.blockedUsers.includes(parsed.userId)) return { hit: null, reason: 'blocked-user' };
    if (this.seen.has(parsed.messageId)) return { hit: null, reason: 'duplicate' };

    if (parsed.kind === 'group') {
      if (!this.config.allowedGroups.includes(parsed.groupId)) return { hit: null, reason: 'group-not-allowed' };
      if (!parsed.atSelf) return { hit: null, reason: 'not-at-self' };
    } else if (parsed.kind === 'private') {
      if (!this.perms || !this.perms.has(parsed.userId, 'private')) {
        return { hit: null, reason: 'no-private-perm' };
      }
    }

    // 净化链作为最后一道校验（唯一 async 项）
    if (!(await this._sanitize(parsed))) return { hit: null, reason: 'sanitize-rejected' };

    return { hit: parsed, reason: null };
  }

  /**
   * 净化校验（v1.4 输入净化责任链）。
   * 成功时**原地覆盖** `parsed.text` 为净化后文本；链中断 / 不应回复时返回 false。
   * 只改 `parsed.text`，不触碰其他字段。未配置 sanitize 时直接放行。
   */
  async _sanitize(parsed) {
    if (!this.sanitize) return true;
    const ctx = await this.sanitize.run({
      text: parsed.text,
      hit: { userId: parsed.userId, isMaster: parsed.isMaster },
      meta: {},
      log: this.log,
    });
    // 链中断（当前需求不发生，保留接口）；中断即视为不回复
    if (!ctx) return false;
    parsed.text = ctx.text;
    return true;
  }
}
