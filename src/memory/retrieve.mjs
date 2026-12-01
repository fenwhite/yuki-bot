/**
 * 检索与选题（thought.md v2.4 步 5/6，§2.4 / §5.3 / §7；门控 v2.6 实测标定）。
 *
 * 三类查询**各用各的语句**（v2.5）——它们对时效条目的态度本来就不同：
 *   - 检索（searchSimilar）：窗口内时效条目正常参与（该被搜到）；
 *   - 去重（thought-repo.dedupCandidatesRaw）：时效条目一律不进；
 *   - 选题（selectForProactive）：时效优先，但被 lastMentionedAt 抑制的跳过。
 *
 * 点积仍在应用层，SQL 只负责缩小候选集；向量**按需从 DB 解码、算完即弃**
 * （无持久向量索引，见 vectors.mjs 头注）。
 *
 * **门控两套判据（v2.6，判据以实测为准，别再拿绝对分当唯一标准）**：
 *   - normal（中长输入 / 改写后的完整句）：沿用两阶段门控，但 marginThresh
 *     0.08→**0.04**、tailDrop 0.15→**0.10**（原值会把「记忆系统改到哪一步了」
 *     这类真命中挡掉）；
 *   - short（原始短文本）：**绝对分在短句尺度上没有判别力**——实测 13 条真念头
 *     上 bge-m3 绝对分全带只有 0.38–0.63，噪音 0.541 比真命中 0.459 还高。
 *     改看「领先幅度」：`top ≥ shortFloor(0.30)` ∧ `margin ≥ shortMargin(0.03)`
 *     ∧（池 ≥4）`z ≥ zFloor(2.0)`，通过则**只注入 top1**。
 *
 * 阈值全部走 `config.memory.retrieve`（highThresh / lowThresh / marginThresh /
 * tailDrop / shortFloor / shortMargin / zFloor），默认值见 RETRIEVE_DEFAULTS。
 */
import { dot } from './vectors.mjs';
import { ThoughtRepo, rowToObj } from './thought-repo.mjs';

// ── 便宜预排序（两段式检索：先用「不解码向量」的键选出 top-k，再只给这 k 个做 dot）──
// 仅当候选池 > poolThreshold 时生效；小池直接全量打分，保留全池 z（见 retrieveForContext）。
// 各键都用 poolCandidatesRaw 行里现成字段，零 embedding 解码、零额外 DB。
// 预排序参数已硬编码（不再由 config 控制）：key='hybrid'、top=10、poolThreshold=30；
// 仅权重可由 config.memory.retrieve.preRankWeights 覆盖。
const PRERANK_KEY = 'hybrid';
const PRERANK_TOP = 10;
const PRERANK_POOL_THRESHOLD = 30;
const PRERANK_WEIGHTS_DEFAULT = { lexical: 0.5, recency: 0.2, strength: 0.3 };
function charBigrams(s) {
  const t = String(s ?? '').replace(/\s+/g, '');
  const set = new Set();
  if (t.length <= 1) { if (t) set.add(t); return set; }
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}
/** query 与 content 的字 bigram Jaccard 重叠（中文零成本分词，能抓「同义不同向量」候选）。 */
function lexicalOverlap(a, b) {
  const A = charBigrams(a), B = charBigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}
/** 时间近因：last_accessed_at 优先、回退 created_at；1 周半衰期指数衰减 → [0,1]。时间列是 ms epoch 数字。 */
function recencyScore(row, now) {
  const ts = row.last_accessed_at ?? row.created_at;
  if (ts == null) return 0;
  const ageMs = now - Number(ts);
  if (!isFinite(ageMs) || ageMs < 0) return 0;
  const TAU = 7 * 24 * 3600e3;
  return Math.exp(-ageMs / TAU);
}
/** 强度×重要性归一化到 [0,1]（复用 selectForProactive 的权重口径）。 */
function strengthNorm(row) {
  const s = Math.max(0, Math.min(2, Number(row.strength ?? 1)));
  const imp = Math.max(0, Math.min(1, Number(row.importance ?? 0.5)));
  return (s / 2) * imp;
}
/** 混合加权预排序分（hybrid = 三个键都算，其余键只算对应的一个）。 */
function preRankScore(row, pr, now) {
  const w = pr.weights || PRERANK_WEIGHTS_DEFAULT;
  let s = 0;
  if (pr.key === 'lexical' || pr.key === 'hybrid') s += (w.lexical ?? 0) * lexicalOverlap(pr.queryText, row.content);
  if (pr.key === 'recency' || pr.key === 'hybrid') s += (w.recency ?? 0) * recencyScore(row, now);
  if (pr.key === 'strength' || pr.key === 'hybrid') s += (w.strength ?? 0) * strengthNorm(row);
  return s;
}
/**
 * 生成 searchSimilar 需要的 preRank 对象。
 * 两段式预排序已硬编码开启（key='hybrid' / top=10 / poolThreshold=30），不可由 config 关闭；
 * 仅权重可由 config.memory.retrieve.preRankWeights 覆盖。
 */
export function resolvePreRank(retrieveCfg, queryText) {
  return {
    key: PRERANK_KEY,
    top: PRERANK_TOP,
    poolThreshold: PRERANK_POOL_THRESHOLD,
    weights: retrieveCfg?.preRankWeights || RETRIEVE_DEFAULTS.preRankWeights,
    queryText,
  };
}

/**
 * 语义检索 top-k（§2.4）。statuses 按 IN 子句长度缓存由 repo 侧语句决定——
 * 这里直接复用 pool 语义：活跃池（active/consolidated）+ 未过期 + 有向量。
 * @returns {Array<{obj:object, score:number}>} score 降序
 */
export function searchSimilar(repo, qq, vec, { excludeId = null, limit = 10, now = Date.now(), preRank = null } = {}) {
  // 先收集候选行（便宜字段，暂不解码 embedding）
  const rows = [];
  for (const row of repo.poolCandidatesRaw(qq, now)) {
    if (excludeId && row.id === excludeId) continue;
    if (!row.embedding) continue;
    rows.push(row);
  }
  // 两段式：大池才用便宜键预排序、只给 top-k 解码+dot（省算力）；
  // 小池直接全量打分，保证 z 按全池算（v2.6 不变）。
  let subset = rows;
  if (preRank && preRank.key && preRank.key !== 'none' && rows.length > (preRank.poolThreshold ?? 30)) {
    subset = rows
      .map((row) => ({ row, pr: preRankScore(row, preRank, now) }))
      .sort((a, b) => b.pr - a.pr)
      .slice(0, preRank.top ?? 10)
      .map((r) => r.row);
  }
  // 昂贵的向量解码 + 点积，只对 subset 做
  const scored = [];
  for (const row of subset) {
    const v = ThoughtRepo.blobToVec(row.embedding);
    scored.push({ obj: rowToObj(row), score: dot(vec, v) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/** 门控阈值默认值（§5.2 v2.6 实测标定；config.memory.retrieve 可覆盖）。 */
export const RETRIEVE_DEFAULTS = {
  highThresh: 0.75,
  lowThresh: 0.50,
  /** v2.6：0.08 → 0.04（原值会挡掉 margin 0.06–0.19 的真命中） */
  marginThresh: 0.04,
  /** v2.6：0.15 → 0.10（分带只有 0.25 宽，0.15 几乎不裁东西） */
  tailDrop: 0.10,
  shortFloor: 0.30,
  shortMargin: 0.03,
  zFloor: 2.0,
  limit: 6,
  // 两段式预排序（候选池 > PRERANK_POOL_THRESHOLD 时省算力；小池仍全量，z 不变）。
  // key/top/poolThreshold 已硬编码于文件顶部常量；权重可由 config.memory.retrieve.preRankWeights 覆盖。
  preRankWeights: { lexical: 0.5, recency: 0.2, strength: 0.3 },
};

/**
 * 全池分数统计（z 必须按**全池**算，§5.2 v2.6）。
 * 按 top-k 截断后低尾被排除 → 均值抬高 → z 被低估（实测「yuki」全池 2.11 / top6 1.61）。
 * 标准差用样本口径（n-1）：池子小时更保守（std 偏大 → z 偏小 → 少误注入）。
 * @param {number[]} scores 降序
 * @returns {{mean:number, std:number, z:number}} z = (top1 - mean) / std
 */
export function poolStats(scores) {
  const n = scores.length;
  if (n === 0) return { mean: 0, std: 0, z: 0 };
  let sum = 0;
  for (const s of scores) sum += s;
  const mean = sum / n;
  if (n < 2) return { mean, std: 0, z: 0 };
  let v = 0;
  for (const s of scores) v += (s - mean) * (s - mean);
  const std = Math.sqrt(v / (n - 1));
  return { mean, std, z: std > 0 ? (scores[0] - mean) / std : 0 };
}

/**
 * 被动/主动共用的上下文检索（§5.2 两阶段门控 + v2.6 short 模式）。
 *
 * normal：`top < lowThresh` 整批不注入 → `top ≥ highThresh` 直接入选 →
 *   灰带看 `margin ≥ marginThresh` → 尾部按 `max(low, top - tailDrop)` 截断。
 * short：`top ≥ shortFloor` ∧ `margin ≥ shortMargin` ∧（池 ≥4）`z ≥ zFloor`
 *   → 通过则**只注入 top1**（短 query 分辨不出第 2 条，给一个锚点就够）。
 *
 * @returns {Promise<{items:Array, gated:boolean, reason:string,
 *                    top:number, second:number, margin:number, z:number, mode:string}>}
 *   reason：ok | no-vector | no-hit | below-low | below-floor | flat-margin | flat-pool
 */
export function retrieveForContext(repo, embedFn, qq, queryText, cfg = {}) {
  const mode = cfg.mode === 'short' ? 'short' : 'normal';
  const high = cfg.highThresh ?? RETRIEVE_DEFAULTS.highThresh;
  const low = cfg.lowThresh ?? RETRIEVE_DEFAULTS.lowThresh;
  const limit = cfg.limit ?? RETRIEVE_DEFAULTS.limit;
  const preRank = cfg.preRank || null;
  const gated = (reason, stat) => ({
    items: [],
    gated: true,
    reason,
    top: stat?.top ?? 0,
    second: stat?.second ?? 0,
    margin: stat?.margin ?? 0,
    z: stat?.z ?? 0,
    mode,
  });
  return embedFn(queryText).then((qvec) => {
    if (!qvec) return gated('no-vector');
    // 取**全池**算 z（limit: Infinity = 不截断）；大池时 preRank 已把打分集截到 top-k
    const hits = searchSimilar(repo, qq, qvec, { limit: Infinity, preRank });
    if (hits.length === 0) return gated('no-hit');
    const scores = hits.map((h) => h.score);
    const top = scores[0];
    const second = scores[1] ?? 0;
    const margin = top - second;
    const { z } = poolStats(scores);
    const stat = { top, second, margin, z };

    if (mode === 'short') {
      if (top < (cfg.shortFloor ?? RETRIEVE_DEFAULTS.shortFloor)) return gated('below-floor', stat);
      if (margin < (cfg.shortMargin ?? RETRIEVE_DEFAULTS.shortMargin)) return gated('flat-margin', stat);
      // 池 <4 条时标准差没意义，只信 margin（§5.2）
      if (scores.length >= 4 && z < (cfg.zFloor ?? RETRIEVE_DEFAULTS.zFloor)) {
        return gated('flat-pool', stat);
      }
      return { items: hits.slice(0, 1), gated: false, reason: 'ok', ...stat, mode };
    }

    if (top < low) return gated('below-low', stat);
    if (top < high && margin < (cfg.marginThresh ?? RETRIEVE_DEFAULTS.marginThresh)) {
      return gated('flat-margin', stat);
    }
    const floor = Math.max(low, top - (cfg.tailDrop ?? RETRIEVE_DEFAULTS.tailDrop));
    const items = hits.filter((h) => h.score >= floor).slice(0, limit);
    return { items, gated: items.length === 0, reason: items.length ? 'ok' : 'below-low', ...stat, mode };
  });
}

/**
 * 主动轮选题候选（§7.1）：时效优先 + lastMentionedAt 抑制。
 *   - 抑制：last_mentioned_at 距今 < suppressMs（时效 suppressTimelyMs 默认 6h /
 *     非时效 suppressMs 默认 24h）的条目不进候选；
 *   - 排序：时效条目按到期时间升序（快到期的先说），其余按 strength*importance 降序；
 *   - 应用层过滤（≤200 行，不值得为两种抑制窗口写两条 SQL）。
 * @returns {Array<object>} 领域对象（含 id），调用方去重后进 assembler
 */
export function selectForProactive(repo, qq, now, cfg = {}) {
  const timelyMs = cfg.suppressTimelyMs ?? 6 * 3600e3;
  const plainMs = cfg.suppressMs ?? 24 * 3600e3;
  const limit = cfg.limit ?? 6;
  const out = [];
  for (const t of repo.listByQq(qq)) {
    if (t.status !== 'active' && t.status !== 'consolidated') continue;
    if (t.expiresAt != null && Date.parse(t.expiresAt) <= now) continue; // 已过期
    const mentionedAt = t.lastMentionedAt ? Date.parse(t.lastMentionedAt) : null;
    if (mentionedAt && now - mentionedAt < (t.expiresAt != null ? timelyMs : plainMs)) continue;
    out.push(t);
  }
  out.sort((a, b) => {
    const ea = a.expiresAt != null ? Date.parse(a.expiresAt) : Infinity;
    const eb = b.expiresAt != null ? Date.parse(b.expiresAt) : Infinity;
    if (ea !== eb) return ea - eb; // 时效优先：快到期的排前（Infinity 排后）
    const wa = (a.strength ?? 1) * (a.importance ?? 0.5);
    const wb = (b.strength ?? 1) * (b.importance ?? 0.5);
    return wb - wa;
  });
  return out.slice(0, limit);
}

/**
 * 回看通道（§6）：最近 lookbackHours 内 consumed 的条目，只读日志视图——
 * 不参与语义检索、不占候选位，注入格式独立（「最近说过什么」）。
 */
export function getLookback(repo, qq, now, { hours = 24, limit = 10 } = {}) {
  const since = now - hours * 3600e3;
  return repo.listByQq(qq)
    .filter((t) => {
      if (t.status !== 'consumed') return false;
      const at = t.consumedAt ? Date.parse(t.consumedAt) : null;
      return at != null && at >= since;
    })
    .sort((a, b) => Date.parse(b.consumedAt) - Date.parse(a.consumedAt))
    .slice(0, limit);
}

/** 按 id 去重（主动路径素材 = 选题 ∪ 检索，可能撞车）。 */
export function dedupeById(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
  }
  return out;
}

// ── 被动路径（§5.1 v2.5：短输入三档 / §5.4 注入格式）────────

/**
 * 追问信号词表（零成本启发式，§5.1 v2.5——不许为此再烧一次 LLM）。
 * **只决定「要不要多花一次 LLM 去改写」，不再决定「检不检」**（v2.6）：
 * 短输入一律照检索，词表命中 → 改写后走 normal 门控；未命中 → 原文走 short 门控。
 * （`哪个|哪些` 放宽为 `哪`：「改到哪了」「哪天」这类省略式追问同样要命中。）
 */
export const FOLLOWUP_RE =
  /为什|怎么|咋|啥|哪|谁|何时|几时|呢|吗|\?|？|刚才|上面|那个|这个|它们|你说的|那件事|之前说的|然后|后来/;

/** 短输入判定：<6 token（源码常量，中文按字粗估）。 */
export function isShortInput(text) {
  const body = String(text ?? '').replace(/\s+/g, '');
  return body.length > 0 && body.length < 6;
}

/** §5.4 注入格式（被动段；状态标注 + content）。 */
export function formatSegment(items) {
  if (!items || items.length === 0) return '';
  const lines = items.map(({ obj }) => {
    const tags = [];
    if (obj.status === 'consolidated') tags.push('已巩固');
    if (obj.expiresAt != null) tags.push(`时效|至 ${obj.expiresAt}`);
    else tags.push(`强度 ${Number(obj.strength ?? 1).toFixed(1)}`);
    return `- [${tags.join(' | ')}] ${obj.content}`;
  });
  return `[相关历史思考]（供参考，不相关就忽略）\n${lines.join('\n')}`;
}
