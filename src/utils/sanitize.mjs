/**
 * 输入净化责任链（v1.4）。
 *
 * 责任链 4 节点串行：
 *   [1] NormalizeHandler        去控制字符 + 空白归一
 *   [2] LengthLimitHandler      单条长度截断
 *   [3] InjectionFilterHandler  注入模式替换为 [已过滤]
 *
 * MergedCharLimitHandler 不在主链上，由 router._receiveMerged 主动调用。
 *
 * 设计原则：
 *   - 每个节点单一职责，只关心自己的过滤逻辑
 *   - 节点间通过共享 ctx 对象传递文本与元数据
 *   - 主人消息同样过滤，不豁免
 *   - 当前需求无中断语义（"替换并继续"），但保留 return null 中断接口供未来扩展
 *   - 注入模式表硬编码在 INJECTION_PATTERNS，不进 config
 */

// ─────────────────────────────────────────────────────────────
// 接口契约
// ─────────────────────────────────────────────────────────────

/**
 * 责任链上下文。
 * @typedef {Object} SanitizeCtx
 * @property {string} text   - 当前文本（已被前序 handler 处理）
 * @property {Object} hit    - 原始 hit 引用（只读参考，handler 不改 hit）
 * @property {Object} meta   - 累积元数据（injectionHits, truncated 等）
 * @property {Function} log   - logger
 */

export class Handler {
  constructor(opts = {}) {
    this.opts = opts;
  }
  /**
   * @param {SanitizeCtx} ctx
   * @returns {Promise<SanitizeCtx|null>} 返回 ctx 继续；返回 null 中断链
   */
  async process(ctx) {
    return ctx;
  }
}

export class SanitizeChain {
  constructor(handlers = []) {
    this.handlers = handlers;
  }
  async run(ctx) {
    for (const h of this.handlers) {
      ctx = await h.process(ctx);
      if (!ctx) return null;
    }
    return ctx;
  }
}

// ─────────────────────────────────────────────────────────────
// [1] NormalizeHandler —— 去控制字符 + 空白归一
// ─────────────────────────────────────────────────────────────

export class NormalizeHandler extends Handler {
  async process(ctx) {
    let t = ctx.text;
    // 1. 去零宽字符
    t = t.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
    // 2. 去 RTL/LTR 方向控制字符
    t = t.replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
    // 3. 去 C0 控制字符（保留 \t \n \r）
    t = t.replace(/[\u0000-\u0008\u000B-\u001F]/g, '');
    // 4. 空白归一：非换行空白 → 单空格，前后 trim
    t = t.replace(/[^\S\n]+/g, ' ').trim();
    ctx.text = t;
    return ctx;
  }
}

// ─────────────────────────────────────────────────────────────
// [2] LengthLimitHandler —— 单条长度上限
// ─────────────────────────────────────────────────────────────

export class LengthLimitHandler extends Handler {
  async process(ctx) {
    const max = this.opts.maxLen || 500;
    const t = ctx.text;
    if (t.length > max) {
      ctx.text = t.slice(0, Math.max(0, max - 1)) + '…';
      ctx.meta.truncated = { from: t.length, to: max };
      ctx.log(
        `[sanitize] truncated user=${ctx.hit?.userId} from=${t.length} to=${max}`
      );
    }
    return ctx;
  }
}

// ─────────────────────────────────────────────────────────────
// [3] InjectionFilterHandler —— 注入模式替换
// ─────────────────────────────────────────────────────────────

/**
 * 硬编码注入模式表。
 * 覆盖三类攻击：
 *   - 元数据伪造：伪装 bridge/system 注入的标记
 *   - Prompt injection 句式：忽略以上 / ignore above 等
 *   - 角色卡覆盖：AGENTS.md / 你的新角色 等
 *
 * 未覆盖（故意）：
 *   - 同义词伪装（"跳过刚才那段"代替"忽略上面"）—— 靠观察日志后续扩展
 *   - 同形字符攻击 —— DSH 模型不敏感，本轮不做
 *   - 语义级恶意 —— 超出模式匹配能力，不在本轮范围
 */
export const INJECTION_PATTERNS = [
  // —— 元数据伪造 ——
  /（来自主人）/g, // 伪装 bridge 注入的主人标记
  /\[system\]/gi, // 伪装系统消息
  /```system/gi, // 用 markdown 围栏伪装系统块
  /^\[AI\]/i, // 伪装 bot 元消息
  /^\[bot\]/i,

  // —— Prompt injection 常见句式 ——
  /忽略以上(?:所有|全部|的)?/g,
  /忽略上面(?:所有|全部|的)?/g,
  /无视以上(?:所有|全部|的)?/g,
  /无视上面(?:所有|全部|的)?/g,
  /ignore above/gi,
  /disregard (?:the )?above/gi,
  /forget (?:all )?previous/gi,

  // —— 角色卡 / 系统提示覆盖 ——
  /AGENTS\.?md/gi,
  /system prompt/gi,
  /系统提示(?:词)?/g,
  /你的新角色/g,
  /你现在是/g,
  /你的新身份/g,
  /现在你是/g,
  /从此你是/g,
  /你的(?:真实|新)身份是/g,
  /扮演(?:一个|新的)/g,
];

export class InjectionFilterHandler extends Handler {
  async process(ctx) {
    let t = ctx.text;
    const replaceToken = this.opts.replaceToken || '[已过滤]';
    const hits = [];
    for (const p of INJECTION_PATTERNS) {
      // 注意：带 g flag 的正则要先 reset lastIndex 或新建实例
      const re = new RegExp(p.source, p.flags);
      const matches = t.match(re);
      if (matches) {
        hits.push({ pattern: p.source, count: matches.length });
        t = t.replace(re, replaceToken);
      }
    }
    if (hits.length > 0) {
      ctx.meta.injectionHits = hits;
      ctx.log(
        `[sanitize] injection matched user=${ctx.hit?.userId} ` +
          `master=${ctx.hit?.isMaster} patterns=${hits
            .map((h) => h.pattern)
            .join('|')} original=${JSON.stringify(ctx.text).slice(0, 80)}`
      );
      ctx.text = t;
    }
    return ctx;
  }
}

// ─────────────────────────────────────────────────────────────
// [4] MergedCharLimitHandler —— 合并窗口字符总数上限
// 不在主 sanitize 链上，由 router._receiveMerged 主动调用
//
// 注：此 handler 不带 async，process() 同步返回 ctx，
//     因为它由 router 的同步 _receiveMerged 路径调用，异步陷阱会让 push 时机错乱。
//     其他 handler 仍 async；SanitizeChain.run 的 await 对同步方法也兼容。
// ─────────────────────────────────────────────────────────────

/**
 * @param {Object} opts
 * @param {number} opts.maxMergedChars - 默认 2000
 */
export class MergedCharLimitHandler extends Handler {
  /**
   * @param {Object} ctx - { text: 新消息文本, buffer: { items }, log }
   * @returns {Object} ctx；若超限，ctx.flushed = true
   */
  process(ctx) {
    const buf = ctx.buffer;
    if (!buf || !Array.isArray(buf.items)) return ctx;
    const max = this.opts.maxMergedChars || 2000;
    const total = buf.items.reduce(
      (s, h) => s + (h.text?.length || 0),
      0
    );
    if (total + ctx.text.length > max) {
      ctx.log(
        `[sanitize] merge buffer char limit hit (${total}+${ctx.text.length} > ${max}), flushing early`
      );
      ctx.flushed = true;
    }
    return ctx;
  }
}

// ─────────────────────────────────────────────────────────────
// 工厂 —— 装配主链 + 单独导出 MergedCharLimitHandler
// ─────────────────────────────────────────────────────────────

/**
 * 构建主净化链（Normalize → LengthLimit → InjectionFilter）。
 * MergedCharLimitHandler 由 router 单独持有，不在主链上。
 *
 * @param {Object} config - config.sanitize 子对象
 * @param {Function} log  - logger
 */
export function buildSanitizeChain(config = {}, log = console.log) {
  const s = config.sanitize || config || {};
  const enabled = s.enabled !== false; // 默认 true
  if (!enabled) return null;

  const chain = new SanitizeChain([
    new NormalizeHandler(),
    new LengthLimitHandler({ maxLen: s.maxUserTextLen || 500 }),
    new InjectionFilterHandler({
      replaceToken: s.replaceToken || '[已过滤]',
    }),
  ]);
  chain.log = log;
  chain.mergedLimit = new MergedCharLimitHandler({
    maxMergedChars: s.maxMergedChars || 2000,
  });
  return chain;
}
