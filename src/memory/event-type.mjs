/**
 * 念头 event_type（语用功能标签）——格式契约 + 安全 fallback。
 *
 * 设计来源 docs/event-type-plan.md §3.1（v0.2 校准稿）。三条硬规则：
 *
 *  1. **开放命名空间，不是封闭枚举**。只校验格式，不维护白名单——念头场景
 *     随 bot 行为演化，新类型随时会出现。允许 `naming`、`calling`，也允许
 *     `emotion.missed`、`plan.promise` 这类自拟命名空间。
 *  2. **`src.*` 是保留命名空间**，只给 fallback 用（`src.chat` / `src.heartbeat`
 *     / `src.reflect`）。LLM 输出 `src.*` 一律拒收 → 走 fallback。
 *     这条是必需的：原方案让 fallback 直接用 `source` 当 et（`reflect`），
 *     而推荐词表里恰好也有 `reflect`——两者无法区分，"是不是 fallback"这件事
 *     就永远说不清了，去重规则（§3.3）依赖这个区分。
 *  3. **失败留 NULL，不是 `unknown`**。header 路线已否决，et 不进向量，
 *     `NULL` 的"未标注"语义完全够用，且回填脚本靠 `IS NULL` 筛选天然幂等。
 *
 * `event_type` 描述的是**这条念头在做什么**（语用功能），不是"关于谁"。
 * 共享专名的三条念头（起名 / 呼唤 / 反思）应当拿到三个不同的 et——这是它
 * 与 `source`（来源级：chat/heartbeat/reflect）的核心区别。
 */

/** 格式：小写字母开头；允许一级命名空间，如 `plan.promise`。 */
export const EVENT_TYPE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/;

/** 长度上限（防 prompt 回灌式的超长串进 DB）。 */
export const EVENT_TYPE_MAX_LEN = 32;

/** 保留前缀：只给 fallback 用，LLM 不得使用。 */
export const FALLBACK_PREFIX = 'src.';

/**
 * 推荐词表（给 prompt 用，引导而非限制——模型可以自拟符合格式的新值）。
 * 与 `EVENT_TYPE_PROMPT_HINT` 同源，改这里就等于改所有 prompt 落点。
 */
export const EVENT_TYPE_SUGGESTIONS = [
  ['naming', '命名、起名、被赋予称呼'],
  ['calling', '呼唤、被叫、没被接住'],
  ['emotion', '情绪表达、感受（可用 emotion.xxx 细分）'],
  ['technical', '技术相关、代码/配置/方案'],
  ['reflect', '内省、反思、想明白了什么'],
  ['daily', '日常、琐事、行程'],
  ['plan', '承诺、答应过的事、待办（可用 plan.promise 细分）'],
];

/**
 * prompt 片段（assembler 与回填脚本共用，保证两处口径一致）。
 * 只列推荐值 + 格式要求，不列完整规则——字段越多模型越容易跑偏，
 * 所以刻意在一次输出里只多要这一个字段（方案 §1.3）。
 */
export const EVENT_TYPE_PROMPT_HINT = [
  'event_type：用一个简短英文标识概括这条念头的「事件类型/语用功能」（只描述这条念头在做什么，不描述关于谁）。',
  `推荐值（可选用，也可自拟符合格式的新值）：${EVENT_TYPE_SUGGESTIONS.map(([k, v]) => `${k} ${v}`).join('；')}。`,
  '格式：小写字母/数字/下划线，最多一个点分命名空间（如 plan.promise）；src. 开头保留给系统，不要用。',
].join('\n');

/**
 * 校验 + 归一化（trim / 转小写 / 空白转下划线），非法返回 null。
 * 拒收 `src.*`（保留命名空间）。
 * @param {unknown} v
 * @returns {string|null}
 */
export function normalizeEventType(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/\s+/g, '_');
  if (!s || s.length > EVENT_TYPE_MAX_LEN) return null;
  if (s.startsWith(FALLBACK_PREFIX)) return null; // 保留命名空间，防伪造
  return EVENT_TYPE_RE.test(s) ? s : null;
}

/** 只校验不归一化（需要保留原样时用）。 */
export function isValidEventType(v) {
  return normalizeEventType(v) !== null;
}

/**
 * 安全兜底：LLM 没给 / 给了非法值 → 用来源级标签，保证去重与统计永远有值可比。
 * 返回值**带 `src.` 前缀**，与 LLM 自拟值天然可分。
 * @param {'chat'|'heartbeat'|'reflect'|string|null|undefined} source
 * @returns {string}
 */
export function sourceFallbackEventType(source) {
  const s = String(source ?? '').trim().toLowerCase();
  if (s === 'chat' || s === 'heartbeat' || s === 'reflect') return `${FALLBACK_PREFIX}${s}`;
  return `${FALLBACK_PREFIX}unknown`;
}

/**
 * 完整解析链：原始值 → 归一化；失败 → 来源兜底。
 * @param {unknown} raw LLM 输出
 * @param {string} source 念头来源
 * @returns {{eventType:string, fallback:boolean}}
 */
export function resolveEventType(raw, source) {
  const normalized = normalizeEventType(raw);
  if (normalized) return { eventType: normalized, fallback: false };
  return { eventType: sourceFallbackEventType(source), fallback: true };
}

/** 是否 fallback 值（去重规则要用：fallback 值之间不互斥，退回纯 cosine）。 */
export function isFallbackEventType(et) {
  return typeof et === 'string' && et.startsWith(FALLBACK_PREFIX);
}

/**
 * 去重合并的 event_type 硬规则（方案 §3.3）：
 * **两侧都有真实 et 且不同 → 不合并**；否则退回纯 cosine。
 *
 * 三条判定，每一条都有对应的理由：
 *   - 任一侧未标注（`NULL`）→ 合并照旧。不能因为标签缺失就阻断去重，
 *     否则存量数据（回填前全是 NULL）会攒出一堆重复条目；
 *   - 任一侧是 fallback 值（`src.*`）→ 同上。fallback 的语义就是"没标出来"，
 *     两个不同的 fallback（src.chat / src.heartbeat）**不代表**类型不同；
 *   - 两侧都是真实 et → 必须完全相同才合并。这是保护"共享专名但功能不同"
 *     的念头（起名 / 呼唤 / 反思）不被去重吃掉。
 *
 * ⚠️ 双刃剑：LLM 若把本该同类的两条标成不同值，本该合并的就不会合并。
 * 正反两侧的回归测试都在 test/memory-write-check.mjs。
 *
 * @param {string|null} a
 * @param {string|null} b
 * @returns {boolean} true = 允许进入 cosine 判定
 */
export function canMergeByEventType(a, b) {
  if (!a || !b) return true; // 未标注 → 不阻断
  if (isFallbackEventType(a) || isFallbackEventType(b)) return true; // fallback = 未标注
  return a === b;
}
