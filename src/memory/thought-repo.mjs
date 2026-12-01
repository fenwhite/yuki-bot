/**
 * ThoughtRepo：thoughts typed 表的行 ↔ 领域对象映射 + 查询（thought.md v2.4）。
 *
 * 职责边界：
 *   - 列名 snake_case / 领域对象 camelCase，映射集中在 rowToObj / objToRow；
 *   - 时间列存 ms epoch（索引友好），领域对象一律 ISO 串（B0 契约 createdAt）；
 *   - status 表值域 active|consolidated|faded|consumed|archived|superseded，
 *     对外契约值 logged|acted|…（normStatus 双向映射，调用方零改动，§1.2）；
 *   - JSON 列（merged_from / links / metadata）在此 parse/stringify；
 *   - embedding BLOB 不进领域对象（走向量索引，§2.4），只提供列级读写。
 *
 * 两条 hard rule（v2.5）：
 *   - 去重候选必须走 dedupPoolStmt（expires_at IS NULL），绝不复用检索 pool——
 *     检索要捞窗口内时效条目，去重一分钟效条目都不能有（§2.4）；
 *   - content 不可变（B0）：本 repo 没有任何更新 content 的语句。
 */
import { ensureMemorySchema } from './db.mjs';

/** 表值 → 对外契约值（list('logged') 归一化兼容）。 */
export function statusToPublic(s) {
  if (s === 'active') return 'logged';
  if (s === 'consumed') return 'acted';
  return s;
}

/** 对外契约值 → 表值。 */
export function statusToStorage(s) {
  if (s === 'logged') return 'active';
  if (s === 'acted') return 'consumed';
  return s;
}

const TIME_COLS = [
  'expiresAt', 'consumedAt', 'lastReinforcedAt', 'lastAccessedAt', 'lastMentionedAt',
];

/** ms epoch → ISO 串（null 透传）。 */
function toIso(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

/** ISO 串 → ms epoch（null 透传；非法输入返回 null 而不是 NaN）。 */
function toMs(iso) {
  if (iso == null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** 表行 → 领域对象（camelCase / ISO 时间 / JSON 反序列化）。 */
export function rowToObj(r) {
  if (!r) return null;
  const obj = {
    id: r.id,
    qq: r.qq,
    content: r.content,
    source: r.source,
    status: statusToPublic(r.status),
    baseMotivation: r.base_motivation,
    createdAt: toIso(r.created_at),
    thoughtType: r.thought_type,
    strength: r.strength,
    strengthBaseline: r.strength_baseline,
    importance: r.importance,
    decayTau: r.decay_tau,
    expiresAt: toIso(r.expires_at),
    consumedAt: toIso(r.consumed_at),
    consumedReason: r.consumed_reason,
    lastReinforcedAt: toIso(r.last_reinforced_at),
    lastAccessedAt: toIso(r.last_accessed_at),
    lastMentionedAt: toIso(r.last_mentioned_at),
    userResponseSummary: r.user_response_summary,
    userFeedbackType: r.user_feedback_type,
    supersededBy: r.superseded_by,
    promotedTo: r.promoted_to,
    mergedFrom: safeJson(r.merged_from, []),
    links: safeJson(r.links, []),
    metadata: safeJson(r.metadata, null),
    embeddingModel: r.embedding_model,
    eventType: r.event_type ?? null,
  };
  return obj;
}

function safeJson(text, fallback) {
  if (text == null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 领域对象 → 表行参数（insert 顺序）。时间字段收 ISO 串或 ms 都行
 * （迁移脚本手里是 ISO，标注管线可能直接给 ms）。
 */
export function objToRowParams(o) {
  const time = (v) =>
    v == null ? null : typeof v === 'number' ? v : toMs(v);
  return [
    o.id,
    o.qq,
    o.content,
    o.source,
    statusToStorage(o.status),
    o.baseMotivation ?? null,
    time(o.createdAt),
    o.thoughtType ?? 'general',
    o.strength ?? 1.0,
    o.strengthBaseline ?? 1.0,
    o.importance ?? 0.5,
    o.decayTau ?? 30,
    time(o.expiresAt),
    time(o.consumedAt),
    o.consumedReason ?? null,
    time(o.lastReinforcedAt),
    time(o.lastAccessedAt),
    time(o.lastMentionedAt),
    o.userResponseSummary ?? null,
    o.userFeedbackType ?? null,
    o.supersededBy ?? null,
    o.promotedTo ?? null,
    JSON.stringify(o.mergedFrom ?? []),
    JSON.stringify(o.links ?? []),
    o.metadata == null ? null : JSON.stringify(o.metadata),
    o.eventType ?? null,
  ];
}

const INSERT_SQL = `
  INSERT OR IGNORE INTO thoughts (
    id, qq, content, source, status, base_motivation, created_at,
    thought_type, strength, strength_baseline, importance, decay_tau,
    expires_at, consumed_at, consumed_reason, last_reinforced_at,
    last_accessed_at, last_mentioned_at, user_response_summary,
    user_feedback_type, superseded_by, promoted_to, merged_from, links,
    metadata, event_type
  ) VALUES (${Array.from({ length: 26 }, (_, i) => '?').join(', ')})
`;

export class ThoughtRepo {
  /**
   * @param {import('better-sqlite3').Database} db 端口层已打开的句柄
   * @param {{log?:Function}} [opts]
   */
  constructor(db, { log } = {}) {
    ensureMemorySchema(db);
    this.db = db;
    this.log = typeof log === 'function' ? log : () => {};
    this._st = {
      insert: db.prepare(INSERT_SQL),
      get: db.prepare('SELECT * FROM thoughts WHERE id = ?'),
      listByQq: db.prepare('SELECT * FROM thoughts WHERE qq = ? ORDER BY created_at ASC, rowid ASC'),
      listActive: db.prepare("SELECT * FROM thoughts WHERE qq = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC"),
      listConsumed: db.prepare("SELECT * FROM thoughts WHERE qq = ? AND status = 'consumed' ORDER BY created_at ASC, rowid ASC"),
      oldestActive: db.prepare("SELECT * FROM thoughts WHERE qq = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC LIMIT 1"),
      countByQq: db.prepare('SELECT COUNT(*) AS c FROM thoughts WHERE qq = ?'),
      setStatus: db.prepare(
        'UPDATE thoughts SET status = ?, consumed_at = ?, consumed_reason = ? WHERE id = ?'
      ),
      deleteExpired: db.prepare('DELETE FROM thoughts WHERE qq = ? AND created_at < ?'),
      trimKeep: db.prepare(`
        DELETE FROM thoughts WHERE qq = ? AND id NOT IN (
          SELECT id FROM thoughts WHERE qq = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
        )`),
      // ── 向量列（步 4 回填管线用，先备好语句）──
      setEmbedding: db.prepare(
        'UPDATE thoughts SET embedding = ?, embedding_model = ?, embedding_at = ? WHERE id = ?'
      ),
      clearEmbedding: db.prepare('UPDATE thoughts SET embedding = NULL WHERE id = ?'),
      clearEmbeddingByModel: db.prepare(
        'UPDATE thoughts SET embedding = NULL WHERE embedding_model IS NOT NULL AND embedding_model != ?'
      ),
      listPending: db.prepare('SELECT * FROM thoughts WHERE qq = ? AND embedding IS NULL'),
      listVectors: db.prepare('SELECT id, embedding FROM thoughts WHERE qq = ? AND embedding IS NOT NULL'),
      // ── 去重专用（v2.5：expires_at IS NULL，绝不复用检索 pool）──
      dedupPool: db.prepare(`
        SELECT * FROM thoughts
        WHERE qq = ? AND status IN ('active', 'consolidated')
          AND expires_at IS NULL
          AND embedding IS NOT NULL AND id != ?
      `),
      // ── 检索 pool（§2.4）：窗口内时效条目正常参与（与去重的关键差异）──
      searchPool: db.prepare(`
        SELECT * FROM thoughts
        WHERE qq = ? AND status IN ('active', 'consolidated')
          AND (expires_at IS NULL OR expires_at > ?)
          AND embedding IS NOT NULL
      `),
      reinforce: db.prepare(`
        UPDATE thoughts SET
          strength = ?, strength_baseline = ?, importance = ?,
          last_reinforced_at = ?, merged_from = ?
        WHERE id = ?`),
      markSuperseded: db.prepare(
        'UPDATE thoughts SET status = ?, superseded_by = ? WHERE id = ?'
      ),
      touchAccessed: db.prepare('UPDATE thoughts SET last_accessed_at = ? WHERE id = ?'),
      touchMentioned: db.prepare('UPDATE thoughts SET last_mentioned_at = ? WHERE id = ?'),
      setLinks: db.prepare('UPDATE thoughts SET links = ? WHERE id = ?'),
      // ── event_type（v2.7，docs/event-type-plan.md）──
      setEventType: db.prepare('UPDATE thoughts SET event_type = ? WHERE id = ?'),
      listEventTypePending: db.prepare(
        'SELECT id, qq, content, source FROM thoughts WHERE event_type IS NULL ORDER BY qq ASC, created_at ASC, rowid ASC'
      ),
      // ── 每日维护（§8.2：衰减 / 审计 / 归因）──
      decayPool: db.prepare(
        "SELECT * FROM thoughts WHERE qq = ? AND status IN ('active', 'consolidated')"
      ),
      markFaded: db.prepare('UPDATE thoughts SET status = ?, faded_at = ? WHERE id = ?'),
      archive: db.prepare('UPDATE thoughts SET status = ? WHERE id = ?'),
      setPromoted: db.prepare('UPDATE thoughts SET promoted_to = ? WHERE id = ?'),
      applyAttribution: db.prepare(
        'UPDATE thoughts SET user_feedback_type = ?, user_response_summary = ?, strength = ?, strength_baseline = ? WHERE id = ?'
      ),
      listExpiredTimely: db.prepare(
        "SELECT * FROM thoughts WHERE qq = ? AND status IN ('active', 'consolidated') AND expires_at IS NOT NULL AND expires_at <= ?"
      ),
      listFeedbackPending: db.prepare(
        "SELECT * FROM thoughts WHERE qq = ? AND status IN ('active', 'consolidated') AND expires_at IS NULL AND last_mentioned_at IS NOT NULL AND user_feedback_type IS NULL"
      ),
      listFaded: db.prepare("SELECT * FROM thoughts WHERE qq = ? AND status = 'faded'"),
    };
    this._insertTx = db.transaction((params) => this._st.insert.run(...params));
  }

  /** 插入一条（领域对象）。重复 id 静默忽略（幂等，迁移脚本依赖）。 */
  insert(obj) {
    this._insertTx(objToRowParams(obj));
  }

  /** @returns {object|null} 领域对象（不含 embedding 本体） */
  get(id) {
    return rowToObj(this._st.get.get(id));
  }

  /** 原始表行（向量回填需要 embedding BLOB 时用）。 */
  getRaw(id) {
    return this._st.get.get(id) ?? null;
  }

  /** 该用户全部条目（created_at 升序）。 */
  listByQq(qq) {
    return this._st.listByQq.all(qq).map(rowToObj);
  }

  /**
   * 按**对外状态**（logged/acted/…）列条目，created_at 升序。
   * 单一状态走预编译语句；多状态（DTO 扩展用）走动态 IN。
   */
  listByStatus(qq, statuses) {
    const storage = [...new Set((statuses || []).map(statusToStorage))];
    if (storage.length === 0) return [];
    if (storage.length === 1) {
      if (storage[0] === 'active') return this._st.listActive.all(qq).map(rowToObj);
      if (storage[0] === 'consumed') return this._st.listConsumed.all(qq).map(rowToObj);
    }
    const ph = storage.map(() => '?').join(',');
    return this.db
      .prepare(`SELECT * FROM thoughts WHERE qq=? AND status IN (${ph}) ORDER BY created_at ASC, rowid ASC`)
      .all(qq, ...storage)
      .map(rowToObj);
  }

  /** 最旧的一条 active（markOldestActed 用）。 */
  oldestActive(qq) {
    return rowToObj(this._st.oldestActive.get(qq));
  }

  countByQq(qq) {
    return this._st.countByQq.get(qq)?.c ?? 0;
  }

  /** 状态流转（consumed / superseded / consolidated…）。at 收 ISO 或 ms。 */
  setStatus(id, status, { consumedAt = null, consumedReason = null } = {}) {
    const t = consumedAt == null ? null : typeof consumedAt === 'number' ? consumedAt : toMs(consumedAt);
    this._st.setStatus.run(statusToStorage(status), t, consumedReason, id);
  }

  /** maxAge 清理：删 created_at 早于 beforeMs 的行。@returns {number} 删除数 */
  deleteExpired(qq, beforeMs) {
    return this._st.deleteExpired.run(qq, beforeMs).changes;
  }

  /** FIFO：只留最新 keep 条（created_at 降序），删其余。@returns {number} 删除数 */
  trimKeep(qq, keep) {
    return this._st.trimKeep.run(qq, qq, keep).changes;
  }

  // ── 向量列 ────────────────────────────────────────────────

  /** Float32Array → BLOB（拷贝出独立 buffer，避开 Node 内存池共享）。 */
  static vecToBlob(vec) {
    return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
  }

  /** BLOB → Float32Array。**必须按 byteOffset 取**（Node Buffer 内存池坑，§1.1-②）。 */
  static blobToVec(buf) {
    return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
  }

  setEmbedding(id, vec, model, at = Date.now()) {
    this._st.setEmbedding.run(ThoughtRepo.vecToBlob(vec), model, at, id);
  }

  clearEmbedding(id) {
    this._st.clearEmbedding.run(id);
  }

  /** 换 embedding 模型 → 全部置 NULL（维护任务按 idx_thoughts_pending 重算）。 */
  clearEmbeddingByModel(model) {
    return this._st.clearEmbeddingByModel.run(model).changes;
  }

  /** 待回填行（原始行，含 id/content/status）。 */
  listPendingRaw(qq) {
    return this._st.listPending.all(qq);
  }

  /** 已有向量行（懒加载索引灌入用，仅 id + embedding BLOB）。 */
  listVectorsRaw(qq) {
    return this._st.listVectors.all(qq);
  }

  /**
   * 去重候选（v2.5）：**独立语句**——任何时效条目都不进（无论过没过期），
   * 只含 active/consolidated 且已有向量。绝不复用检索的 pool 语句。
   */
  dedupCandidatesRaw(qq, excludeId) {
    return this._st.dedupPool.all(qq, excludeId ?? '');
  }

  /** 检索候选（§2.4 pool 语句）：未过期（含窗口内时效条目）+ 有向量。 */
  poolCandidatesRaw(qq, nowMs) {
    return this._st.searchPool.all(qq, nowMs);
  }

  /** 去重强化（方案 B）：best.content 不动，只涨强度并留档 candidate 原文。 */
  reinforce(id, { strength, strengthBaseline, importance, lastReinforcedAt, mergedFrom }) {
    this._st.reinforce.run(
      strength,
      strengthBaseline,
      importance,
      typeof lastReinforcedAt === 'number' ? lastReinforcedAt : toMs(lastReinforcedAt) ?? Date.now(),
      JSON.stringify(mergedFrom ?? []),
      id,
    );
  }

  markSuperseded(id, supersededBy) {
    this._st.markSuperseded.run('superseded', supersededBy, id);
  }

  touchAccessed(id, at = Date.now()) {
    this._st.touchAccessed.run(at, id);
  }

  touchMentioned(id, at = Date.now()) {
    this._st.touchMentioned.run(at, id);
  }

  setLinks(id, links) {
    this._st.setLinks.run(JSON.stringify(links ?? []), id);
  }

  // ── event_type（v2.7）─────────────────────────────────────

  /**
   * 写 event_type。**调用方负责先用 normalizeEventType 校验**（本 repo 不校验
   * 格式——格式是应用层契约，DB 列开放取值，见方案 §3.1）。
   */
  setEventType(id, eventType) {
    this._st.setEventType.run(eventType ?? null, id);
  }

  /** 待标注行（event_type IS NULL；回填脚本靠它幂等——跑过一次就不再入选）。 */
  listEventTypePendingRaw() {
    return this._st.listEventTypePending.all();
  }

  // ── 每日维护（§8.2）────────────────────────────────────────

  /** 衰减池：active/consolidated 全量原始行（应用层算 λ 衰减，≤200 行）。 */
  decayPoolRaw(qq) {
    return this._st.decayPool.all(qq);
  }

  markFaded(id, atMs = Date.now()) {
    this._st.markFaded.run('faded', atMs, id);
  }

  archive(id) {
    this._st.archive.run('archived', id);
  }

  setPromoted(id, promotedTo) {
    this._st.setPromoted.run(promotedTo, id);
  }

  /**
   * 归因落账（§8.2 auditMentioned）：写 user_feedback_type（幂等标记——
   * 同一条不会二次归因）+ strength/baseline 同步（applyAttribution 不变式）。
   */
  applyAttribution(id, { feedbackType, summary = null, strength, baseline }) {
    this._st.applyAttribution.run(feedbackType, summary, strength, baseline, id);
  }

  listExpiredTimelyRaw(qq, nowMs) {
    return this._st.listExpiredTimely.all(qq, nowMs);
  }

  /** 待归因：非时效、被提及过、还没归因过的条目。 */
  listFeedbackPendingRaw(qq) {
    return this._st.listFeedbackPending.all(qq);
  }

  listFadedRaw(qq) {
    return this._st.listFaded.all(qq);
  }
}
