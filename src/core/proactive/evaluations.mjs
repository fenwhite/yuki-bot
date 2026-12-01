import { ensureMemorySchema } from '../../memory/db.mjs';

/**
 * 评估历史（B3 → thought.md v2.4：evaluations typed 表，append-only）。
 *
 * 每次 decide 成功（无论 shouldSpeak）**追加**一行，绝不覆盖：
 *   { thoughtId, tickId, evaluatedAt, motivation, reason, dp, finalScore }
 *
 * 为什么追加而不是覆盖 thoughts.baseMotivation：L4 的跨 tick 一致性
 * 要求看到念头的**评估历史**（同一念头三次评估 2→3→4 是"越来越想说"，
 * 覆盖后就只剩 4）。L3 每 tick 落一行，L4 上线时标定数据一条 SQL 导出。
 *
 * 单一 table 后端（主库内，qq 列 + thought_id 索引）：归因查
 * WHERE thought_id=?、L4 标定导出一条 SQL；**只 INSERT，不 UPDATE/DELETE**，
 * 「只追加绝不覆盖」不变式一字不改。旧的 kv/jsonl 逃生舱已随 file 驱动删除。
 *
 * L3 的 dp / finalScore 是恒等式（1.0 / motivation）——计算链路先搭好，
 * L4 换 ThoughtScoringKernel 时这里就是真实评分流水。
 */

export class EvaluationStore {
  /**
   * @param {{db:object, qq?:string, log?:Function}} opts
   *   db 必填（typed 表后端）。
   */
  constructor({ db, qq, log }) {
    if (!db) throw new Error('EvaluationStore requires {db} (kv backend removed)');
    this.log = typeof log === 'function' ? log : () => {};
    this.qq = String(qq);
    ensureMemorySchema(db); // 幂等；ThoughtStore 可能已建过
    this._st = {
      insert: db.prepare(
        'INSERT INTO evaluations (qq, thought_id, tick_id, motivation, dp, final_score, at, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ),
      all: db.prepare('SELECT json FROM evaluations WHERE qq = ? ORDER BY seq ASC'),
      count: db.prepare('SELECT COUNT(*) AS c FROM evaluations WHERE qq = ?'),
    };
  }

  /**
   * 追加一条评估记录。写失败只 log 不抛（端口层同款降级契约，不拦主链路）。
   * @param {{thoughtId:string|null, tickId:string, motivation:number,
   *          reason?:string, dp?:number, finalScore?:number}} rec
   * @returns {object} 落库的完整记录（含 evaluatedAt）
   */
  append({ thoughtId, tickId, motivation, reason = 'L3 simple kernel', dp = 1.0, finalScore }) {
    const rec = {
      thoughtId: thoughtId ?? null,
      tickId,
      evaluatedAt: new Date().toISOString(),
      motivation,
      reason,
      dp,
      finalScore: finalScore ?? motivation * dp,
    };
    try {
      this._st.insert.run(
        this.qq,
        rec.thoughtId,
        tickId,
        motivation,
        dp,
        rec.finalScore,
        Date.parse(rec.evaluatedAt),
        JSON.stringify(rec),
      );
    } catch (e) {
      this.log(`[memory] evaluations insert failed qq=${this.qq}: ${e.message}`);
    }
    return rec;
  }

  /** 全量读回（审计对账 / L4 标定素材），seq 升序。 */
  readAll() {
    return this._st.all.all(this.qq).map((r) => {
      try {
        return JSON.parse(r.json);
      } catch {
        return null; // 损坏行跳过
      }
    }).filter(Boolean);
  }

  count() {
    return this._st.count.get(this.qq)?.c ?? 0;
  }
}
