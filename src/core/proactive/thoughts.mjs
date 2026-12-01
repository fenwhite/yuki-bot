import { randomBytes } from 'node:crypto';
import { ThoughtRepo, rowToObj } from '../../memory/thought-repo.mjs';
import { embedText, dot, DEFAULT_EMBED } from '../../memory/vectors.mjs';
import { canMergeByEventType } from '../../memory/event-type.mjs';
import { selectForProactive, retrieveForContext, getLookback, dedupeById } from '../../memory/retrieve.mjs';

/**
 * 念头队列门面（thought.md v2.4：typed 表单一后端）。
 *
 * 统一走 typed 表 thoughts（data/bot.sqlite 主库内，qq 列 + 索引），经
 * src/memory/thought-repo.mjs 读写——检索 / 衰减 / 审计的 SQL 能力都从这来。
 * 旧的 KV/JSON 文档逃生舱已移除（storage 已切 SQLite 且不再回退 file）；
 * 记忆启用要求 storage.driver==='sqlite'（无 db 句柄时记忆直接禁用，不降级到别的后端）。
 *
 * 字段契约 B0 定稿即冻结（L3/L4 共用，此后只许加字段带默认值，
 * 不许改语义/删字段——e2e 的"L4 契约冻结断言"是哨兵）。`add()` 返回值恒为
 * 9 个契约字段（typed 表的 L4 扩展列不外泄，保住冻结断言）：
 *
 *   id              随机短 id，evaluations 的 thoughtId 引用它
 *   content         不可变：记的时候是什么就是什么
 *   source          'chat'（:: note= 采集）| 'heartbeat'（tick 内心活动）| 'reflect'
 *   qq              所属目标用户
 *   createdAt       时间因子锚点——L4 的 λ_age 直接用它，语义从第一天就对
 *   baseMotivation  L3：B3 内核的 1-5 粗评分（note 采集时为 null）；
 *                   L4：由评分内核维护
 *   status          对外 'logged'/'acted'（表值 active/consumed，normStatus 映射）
 *   supersededBy    L4 预留：念头演化链（被哪条新念头取代），L3 恒 null
 *   metadata        JSON：L4 放评分明细；L3 放 { fromSession, noteRaw } 溯源
 *
 * L4 扩展列（strength / importance / decayTau / expiresAt / mergedFrom / links…）
 * 存表、进领域镜像，但不进 add() 返回值。
 *
 * 清理（必需项，不是可选项）：每 tick 一条 heartbeat 源念头，不清理会
 * 无限堆积——maxAgeDays 过期删 + maxItems 超出丢最旧（table 模式下衰减机制
 * 接管前暂由本逻辑兜底，见方案 §11-1）。
 */

const MAX_AGE_MS_DEFAULT = 7 * 24 * 60 * 60 * 1000;
const MAX_ITEMS_DEFAULT = 200;

const newId = () =>
  `t_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;

/** list(status) 的等价类归一化（§1.2：logged/active 同池，acted/consumed 同池）。 */
const STATUS_EQUIV = {
  logged: ['logged'],
  active: ['logged'],
  acted: ['acted'],
  consumed: ['acted'],
};

export class ThoughtStore {
  /**
   * @param {{db:object, qq?:string, repo?:object, maxItems?:number, maxAgeDays?:number,
   *          now?:()=>number, log?:Function,
   *          embed?:{enabled?:boolean, model?:string, baseUrl?:string,
   *                  dedupThreshold?:number, fetchImpl?:Function}}} opts
   *   db 必填（typed 表后端）；repo 可选（注入单例省 prepared 语句，缺省自建）。
   *   无 items 内存镜像：读一律走 repo，写同步落库。
   *   embed 控制向量回填：enabled=false → 无向量模式，embedding 全 NULL，
   *   检索退化为不做、去重不跑（维护任务可后补重算）。
   */
  constructor({ db, qq, repo, maxItems, maxAgeDays, now, log, embed }) {
    if (!db) throw new Error('ThoughtStore requires {db} (kv backend removed)');
    this.now = now || (() => Date.now());
    this.maxItems = maxItems ?? MAX_ITEMS_DEFAULT;
    this.maxAgeMs = (maxAgeDays ?? 7) * 24 * 60 * 60 * 1000;
    this.log = typeof log === 'function' ? log : () => {};
    this.qq = qq != null ? String(qq) : undefined;
    this.repo = repo || new ThoughtRepo(db, { log: this.log });
    // 回填管线（v2.5：单飞；§3.3）
    const cfg = { ...DEFAULT_EMBED };
    if (embed) for (const [k, v] of Object.entries(embed)) if (v !== undefined) cfg[k] = v;
    this._embedModel = cfg.model;
    this._dedupThreshold = cfg.dedupThreshold ?? 0.85;
    this._embedFn = cfg.enabled === false
      ? null
      : (text) => embedText(text, { model: cfg.model, baseUrl: cfg.baseUrl, fetchImpl: cfg.fetchImpl });
    this._pending = new Set();
    this._backfilling = false;
  }

  /** 无内存镜像：load 只做一次过期/超量清理（数据始终以表为准）。 */
  async load() {
    this._cleanup();
    return this;
  }

  /**
   * 记一条念头（同步签名：先落库拿稳定 id，向量/去重走异步回填，§3.3）。
   * @param {{content:string, source:'chat'|'heartbeat'|'reflect', qq:string,
   *          baseMotivation?:number|null, metadata?:object|null,
   *          expiresAt?:string|number|null, thoughtType?:string,
   *          decayTau?:number, importance?:number, eventType?:string|null}} entry
   *   eventType（v2.7）：念头语用功能标签，L4 扩展列——**存表、进领域镜像，
   *   但不进 add() 返回值**（与 strength/importance 同级，保住 9 字段冻结）。
   *   调用方负责先用 event-type.mjs 的 resolveEventType 归一化。
   * @returns {object} 9 契约字段（B0 冻结；L4 扩展不外泄）
   */
  add({ content, source, qq, baseMotivation = null, metadata = null, ...l4 }) {
    const thought = {
      id: newId(),
      content: String(content ?? ''),
      source,
      qq: String(qq ?? this.qq),
      createdAt: new Date(this.now()).toISOString(),
      baseMotivation: baseMotivation ?? null,
      status: 'logged',
      supersededBy: null,
      metadata: metadata ?? null,
    };
    const full = {
      ...thought,
      // L4 扩展列补全默认值（镜像领域对象必须完整，否则回填算式会拿到 undefined）
      expiresAt: l4.expiresAt ?? null,
      thoughtType: l4.thoughtType ?? 'general',
      strength: 1.0,
      strengthBaseline: 1.0,
      importance: l4.importance ?? 0.5,
      decayTau: l4.decayTau ?? 30,
      mergedFrom: [],
      links: [],
      // v2.7：语用功能标签（默认 null = 未标注；回填脚本按 IS NULL 幂等补标）
      eventType: l4.eventType ?? null,
    };
    this.repo.insert(full);
    this._cleanup();
    // 异步回填（embed + 去重调和）排队；单飞触发（§3.3 v2.5）
    if (this._embedFn) {
      this._pending.add(thought.id);
      if (!this._backfilling) {
        this._backfilling = true;
        void this._backfill();
      }
    }
    return { ...thought };
  }

  /** 按状态列念头（默认 logged；按 createdAt 升序，老的在前）。 */
  list(status = 'logged') {
    const eq = STATUS_EQUIV[status] || [status];
    return this.repo.listByStatus(this.qq, eq);
  }

  /** L3 念头流转：把 oldest 一条 logged 标 acted（发送成功时调用）。 */
  markOldestActed() {
    const target = this.repo.oldestActive(this.qq);
    if (!target) return null;
    const at = new Date(this.now()).toISOString();
    this.repo.setStatus(target.id, 'consumed', {
      consumedAt: at,
      consumedReason: 'mentioned',
    });
    return { ...target, status: 'acted', consumedAt: at, consumedReason: 'mentioned' };
  }

  /** links 互相关联（§8.1：reflect 的意图-事实分离）。 */
  linkThoughts(idA, idB) {
    for (const [a, b] of [[idA, idB], [idB, idA]]) {
      const t = this.repo.get(a);
      if (!t || t.links?.includes(b)) continue;
      this.repo.setLinks(a, [...(t.links ?? []), b]);
    }
  }

  // ── 异步回填管线（thought.md v2.4 步 4 / §3.3）──────────────

  /**
   * 单飞回填（v2.5）：同一时刻只跑一个循环；`while (_pending.size)` 吃完为止
   * ——循环期间新写入的条目会被轮到，不丢。中途抛错 → finally 复位标记，
   * 剩余条目留 embedding=NULL，由每日维护按 idx_thoughts_pending 兜底重算。
   */
  async _backfill() {
    try {
      while (this._pending.size) {
        for (const id of [...this._pending]) {
          this._pending.delete(id);
          await this._backfillOne(id);
        }
      }
    } catch (e) {
      this.log(`[memory] backfill error qq=${this.qq}: ${e.message}`);
    } finally {
      this._backfilling = false;
    }
  }

  async _backfillOne(id) {
    const raw = this.repo.getRaw(id);
    if (!raw) return;
    const vec = await this._embedFn(raw.content);
    if (!vec) return; // embed 失败：留 NULL（不抛进主链路），维护任务重算
    this.repo.setEmbedding(id, vec, this._embedModel, this.now());
    // 时效条目永不合并（candidate 侧；best 侧由 dedupPoolStmt 的
    // expires_at IS NULL 挡住——双侧排除，v2.5）
    if (raw.expires_at != null) return;
    // v2.7：去重候选按 event_type 预筛（§3.3）——两侧都有真实 et 且不同 → 跳过，
    // 未标注 / fallback 值 → 退回纯 cosine（标签缺失不该阻断去重）。
    const best = this._searchDedup(vec, id, raw.event_type);
    if (!best || best.score < this._dedupThreshold) return;
    // 方案 B（§1.3-①）：best.content 不动；新行标 superseded 保留（id 不悬空），
    // 其原文进 best.merged_from 留档（B0「content 不可改」的补偿）
    const nowIso = new Date(this.now()).toISOString();
    // 封顶 2.0（初始 1.0，方案原稿 min(1.0, +0.2) 会把强化永远压回初值——v2.5 修正）
    const strength = Math.min(2.0, (best.obj.strength ?? 1.0) + 0.2);
    const importance = Math.max(best.obj.importance ?? 0.5, raw.importance ?? 0.5);
    // merged_from 留档：被合并掉的念头原文（B0「content 不可改」的补偿）。
    // v2.7：顺带留 eventType——否则这条念头的类型信息随合并一起消失。
    const mergedFrom = [
      ...(best.obj.mergedFrom ?? []),
      { id, content: raw.content, eventType: raw.event_type ?? null },
    ];
    this.repo.reinforce(best.obj.id, {
      strength,
      strengthBaseline: strength,
      importance,
      lastReinforcedAt: nowIso,
      mergedFrom,
    });
    this.repo.markSuperseded(id, best.obj.id);
    // 无镜像：表是唯一权威源，reinforce/markSuperseded 已落库，无内存副本需同步
  }

  /**
   * 去重检索：**独立语句**（dedupPoolStmt：时效条目一律不进，§2.4 v2.5）+
   * 应用层点积（向量懒加载索引），返回 top-1。
   *
   * v2.7：`eventType` 非空时，先按 `canMergeByEventType` 过滤候选——不匹配的
   * 直接跳过（顺带省掉一轮 `rowToObj`）。返回 `{obj, row, score}`：`row` 是
   * 原始行（含 `event_type` 列），`obj` 是领域对象（给 reinforce 用）。
   */
  _searchDedup(vec, excludeId, eventType = null) {
    let best = null;
    // dedupCandidatesRaw 已含 embedding 列；按行解码、算完即弃，无持久索引
    for (const row of this.repo.dedupCandidatesRaw(this.qq, excludeId)) {
      if (!row.embedding) continue;
      if (!canMergeByEventType(eventType, row.event_type)) continue;
      const v = ThoughtRepo.blobToVec(row.embedding);
      const score = dot(vec, v);
      if (!best || score > best.score) best = { obj: rowToObj(row), row, score };
    }
    return best;
  }

  // ── 主动路径门面（thought.md v2.4 步 5/6）────────────────

  /**
   * 主动素材（§5.3 / §7.1）：选题候选（时效优先 + lastMentionedAt 抑制）
   * ∪ 语义检索 top-k，按 id 去重。无向量时退化为纯选题；选题也空则退回
   * 全量 logged（保底：念头段不因检索空而消失——B3 主动连续性的底线）。
   */
  async materialForProactive(queryText, cfg = {}) {
    const selected = selectForProactive(this.repo, this.qq, this.now(), cfg);
    if (!this._embedFn) {
      return selected.length > 0 ? selected : this.list('logged');
    }
    const { items } = await retrieveForContext(this.repo, this._embedFn, this.qq, queryText, cfg);
    const merged = dedupeById([...selected, ...items.map((h) => h.obj)]);
    return merged.length > 0 ? merged.slice(0, cfg.limit ?? 6) : this.list('logged');
  }

  /** 回看通道（§6）：最近 consumed 条目，只读。 */
  lookback({ hours = 24, limit = 10 } = {}) {
    return getLookback(this.repo, this.qq, this.now(), { hours, limit });
  }

  /**
   * 防重复换轨（§7.3 v2.5）：只对 decide 回报的 usedThoughtIds 写
   * `lastMentionedAt`——**不批量标素材段**（没说的条目不该被压 24h）。
   * 未回报 / 回报的 id 不在池里 → 一个都不标（宁可漏抑制，不可误抑制）。
   * @returns {string[]} 实际被标记的 id
   */
  markMentioned(ids, at = this.now()) {
    const touched = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const t = this.repo.get(id);
      if (!t) continue;
      this.repo.touchMentioned(id, at);
      touched.push(id);
    }
    return touched;
  }

  /** 7 天过期 + 数量上限（FIFO 丢最旧）。返回删除条数。 */
  _cleanup() {
    const now = this.now();
    const expired = this.repo.deleteExpired(this.qq, now - this.maxAgeMs);
    const trimmed = this.repo.trimKeep(this.qq, this.maxItems);
    return expired + trimmed;
  }
}
