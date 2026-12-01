/**
 * 记忆每日维护（thought.md v2.4 步 7，§8：B 衰减 / C 审计 / D 模式上升）。
 *
 * 与 heartbeat.mjs 同构：宿主注入（Proactive），挂 src/middleware/scheduler
 * 的 recurring cron（错峰 heartbeat 的 09:00+jitter，默认凌晨 03:00）。
 *
 *   B batchDecay        指数衰减 strength = baseline·exp(-λ·age)，λ=1/(τ 天)；
 *                       相对判据 strength < 0.1·baseline（≈2.3τ）→ faded；
 *                       faded 持续 max(30, τ) 天 → archived（faded_at 落点）
 *   C auditMentioned    时效过期 → consumed(expired)（纯规则零 LLM）；
 *                       非时效被提及 → llmAttribute 归因
 *                       （confirmed +0.3 / corrected +0.2 / denied ×0.5 /
 *                       ignored 不动），strength 调整同步 baseline（不变式），
 *                       且追加一行归因评估（reason='attribution:…'）
 *   D promotePatterns   7 天内同主题（cosine ≥ 0.75）≥3 条 → consolidated +
 *                       promoted_to 回写（纯向量聚类，零 LLM）
 *   重算 embedding      idx_thoughts_pending：embedding IS NULL 的行补算
 *                       （迁移留空 / 回填失败的兜底，§2.3）
 *
 * 防阻塞：全部分片 + `setImmediate` 让路（§11-6，衰减要遍历全池，不能卡对话）。
 * LLM 失败降级：跳过本轮归因，明日再试（§3.2 表格）。
 *
 * 日志（便于 cron 跑后核对，`[proactive]` 信息 / `***WARN` 告警，宿主 `host.log`）：
 *   runDaily   起止各一行 + 每用户一行 stats JSON（始终打，零变动也确认跑过）；
 *              no-store 跳过告警。
 *   _audit     时效过期数 / 归因明细（breakdown 四态计数）；**LLM 归因失败显式 WARN**
 *              （原先静默 return null，无法区分「没待办」与「LLM 挂了」）。
 *   _llmAttribute  四种失败各打具体原因（no-runner / runner-not-ok / no-json /
 *              bad-feedback / catch error），供上面 WARN 定位。
 *   _promote   每发现一个巩固簇打一行（pattern 名 + ids）。
 *   _reembed   补算前后各一行（pending / done / fail；fail>0 额外告警）。
 */
import { sessionKey } from '../utils/keys.mjs';
import { ThoughtRepo } from '../memory/thought-repo.mjs';

const S_FLOOR = 0.05; // 非零地板（源码常量，§9）
const DAY_MS = 24 * 3600e3;

export class MemoryMaintenance {
  /** @param {object} host Proactive 实例（runner/thoughts/evaluations/scheduler/log/now） */
  constructor(host) {
    this.host = host;
  }

  register() {
    const cfg = this.host.memCfg?.maintenance || this.host.cfg?.memory?.maintenance || {};
    if (cfg.enabled === false) return;
    const cron = cfg.cron || '0 3 * * *';
    this.host.scheduler.scheduleRecurring(
      'memory-maintenance',
      cron,
      0, // 凌晨杂活不需要抖动
      () => this.runDaily().catch((e) =>
        this.host.log(`***ERROR [memory-maintenance]: ${e.stack || e.message}`)),
    );
    this.host.log(`[memory-maintenance] registered cron=${cron}`);
  }

  async runDaily() {
    const users = this.host.targets;
    this.host.log(`[memory-maintenance] run start users=${users.length}`);
    const totals = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
    for (const qq of users) {
      const store = this.host._thoughtStore(qq);
      if (!store) {
        this.host.log(`[memory-maintenance] skip user=${qq} reason=no-store`);
        continue;
      }
      const stats = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
      await this._decay(qq, store, stats);
      await this._audit(qq, store, stats);
      await this._promote(qq, store, stats);
      await this._reembed(store, stats);
      for (const k of Object.keys(totals)) totals[k] += stats[k];
      this.host.log(`[memory-maintenance] user=${qq}: ${JSON.stringify(stats)}`);
    }
    this.host.log(`[memory-maintenance] run done totals=${JSON.stringify(totals)}`);
  }

  /** B 衰减：strength = baseline·exp(-λ·age)，单调不回升；faded/archived 换轨。 */
  async _decay(qq, store, stats) {
    const now = this.host.now();
    for (const row of store.repo.decayPoolRaw(qq)) {
      const tau = (row.decay_tau ?? 30) * DAY_MS;
      const lambda = 1 / tau;
      const age = Math.max(0, now - row.created_at);
      const target = Math.max(S_FLOOR, row.strength_baseline * Math.exp(-lambda * age));
      const patch = {};
      if (target < row.strength) patch.strength = target;
      if (patch.strength !== undefined) {
        store.repo.reinforce(row.id, {
          strength: patch.strength,
          strengthBaseline: row.strength_baseline,
          importance: row.importance,
          lastReinforcedAt: row.last_reinforced_at ?? now,
          mergedFrom: safeArr(row.merged_from),
        });
        stats.decayed++;
      }
      // faded：相对判据（≈2.3τ 衰完）
      const cur = patch.strength ?? row.strength;
      if (row.status === 'active' && cur < row.strength_baseline * 0.1) {
        store.repo.markFaded(row.id, now);
        stats.faded++;
      }
    }
    // archived：faded 持续 max(30, τ) 天
    for (const row of store.repo.listFadedRaw(qq)) {
      const wait = Math.max(30, row.decay_tau ?? 30) * DAY_MS;
      if (row.faded_at && now - row.faded_at >= wait) {
        store.repo.archive(row.id);
        stats.archived++;
      }
    }
    await yield_();
  }

  /** C 审计：时效过期（纯规则）+ 非时效归因（LLM，失败跳过）。 */
  async _audit(qq, store, stats) {
    const now = this.host.now();
    // ① 时效过期 → consumed(expired)
    for (const row of store.repo.listExpiredTimelyRaw(qq, now)) {
      store.repo.setStatus(row.id, 'consumed', { consumedAt: now, consumedReason: 'expired' });
      stats.expired++;
    }
    if (stats.expired > 0) {
      this.host.log(`[memory-maintenance] audit user=${qq} expired=${stats.expired}`);
    }
    // ② 非时效 + 被提及过 + 未归因 → LLM 归因
    const pending = store.repo.listFeedbackPendingRaw(qq);
    if (pending.length === 0) return;
    const recentText = (await this.host._recentStore(qq).list())
      .map((r) => `${r.name || r.userId}: ${r.text}`).join('\n');
    const fb = { confirmed: 0, corrected: 0, denied: 0, ignored: 0 };
    for (const row of pending) {
      const verdict = await this._llmAttribute(qq, row, recentText);
      if (!verdict) {
        // LLM 失败：跳过本轮剩余归因，明日再试（§3.2）—— 原静默返回，现显式告警
        this.host.log(
          `***WARN [memory-maintenance] attribute failed user=${qq} thought=${row.id} ` +
            `→ skip remaining ${pending.length - fb.confirmed - fb.corrected - fb.denied - fb.ignored} pending this round`
        );
        break;
      }
      const feedback = verdict.feedback;
      fb[feedback]++;
      let { strength, strength_baseline } = row;
      if (feedback === 'confirmed') strength = Math.min(2.0, strength + 0.3);
      else if (feedback === 'corrected') strength = Math.min(2.0, strength + 0.2);
      else if (feedback === 'denied') strength = Math.max(S_FLOOR, strength * 0.5);
      // ignored → 不动 strength，但仍记账（下次不再归因）
      store.repo.applyAttribution(row.id, {
        feedbackType: feedback,
        summary: verdict.summary,
        strength,
        baseline: strength_baseline,
      });
      // strength 调整同步 baseline（applyAttribution 不变式，§3.4）
      if (feedback === 'confirmed' || feedback === 'corrected') {
        store.repo.applyAttribution(row.id, {
          feedbackType: feedback,
          summary: verdict.summary,
          strength,
          baseline: strength,
        });
      }
      this.host._evalStore(qq)?.append({
        thoughtId: row.id,
        tickId: `attr_${row.id}`,
        motivation: row.base_motivation ?? null,
        dp: 1,
        finalScore: strength,
        reason: `attribution:${feedback}`,
      });
      stats.attributed++;
      await yield_();
    }
    if (stats.attributed > 0) {
      this.host.log(
        `[memory-maintenance] audit user=${qq} attributed=${stats.attributed} ` +
          `breakdown=${JSON.stringify(fb)}`
      );
    }
  }

  /**
   * 归因 LLM（§3.2 mem 会话）：给念头原文 + 提及后的近期消息，四选一。
   * 返回 {feedback, summary} 或 null（失败/解析失败都算失败，不炸主链路）。
   */
  async _llmAttribute(qq, row, recentText) {
    if (!this.host.runner?.run) {
      this.host.log(`***WARN [memory-maintenance] attribute skip user=${qq} thought=${row.id} reason=no-runner`);
      return null;
    }
    const prompt =
      `你之前对他说过：「${row.content}」。\n` +
      `之后他说：\n${recentText || '（最近没有新消息）'}\n\n` +
      `判断他对这句话的反应，只输出 JSON：\n` +
      `{"feedback":"confirmed|corrected|denied|ignored","summary":"一句话依据"}`;
    try {
      const r = await this.host.runner.run({
        sessionKey: sessionKey(qq, 'mem'),
        taskText: prompt,
        userId: qq,
        exempt: false,
        isMaster: true,
        meta: `memory attribute user=${qq} thought=${row.id}`,
      });
      if (!r.ok) {
        this.host.log(`***WARN [memory-maintenance] attribute failed user=${qq} thought=${row.id} reason=runner-not-ok code=${r.code ?? '?'}`);
        return null;
      }
      const m = /\{[\s\S]*\}/.exec(String(r.text ?? ''));
      if (!m) {
        this.host.log(`***WARN [memory-maintenance] attribute failed user=${qq} thought=${row.id} reason=no-json raw=${JSON.stringify((r.text ?? '').slice(0, 80))}`);
        return null;
      }
      const obj = JSON.parse(m[0]);
      if (!['confirmed', 'corrected', 'denied', 'ignored'].includes(obj.feedback)) {
        this.host.log(`***WARN [memory-maintenance] attribute failed user=${qq} thought=${row.id} reason=bad-feedback=${obj.feedback}`);
        return null;
      }
      return { feedback: obj.feedback, summary: typeof obj.summary === 'string' ? obj.summary : null };
    } catch (e) {
      this.host.log(`***WARN [memory-maintenance] attribute error user=${qq} thought=${row.id}: ${e.message}`);
      return null;
    }
  }

  /** D 模式上升：7 天内 cosine ≥ 0.75 的同主题 ≥3 条 → consolidated。 */
  async _promote(qq, store, stats) {
    const cfg = this.host.memCfg?.promote || this.host.cfg?.memory?.promote || {};
    const windowMs = (cfg.windowDays ?? 7) * DAY_MS;
    const minCount = cfg.minCount ?? 3;
    const threshold = cfg.threshold ?? 0.75;
    const now = this.host.now();
    // 候选行自带 embedding 列；按需解码、算完即弃（无持久向量索引）
    const candidates = store.repo
      .decayPoolRaw(qq)
      .filter((r) => r.status === 'active' && now - r.created_at <= windowMs);
    const used = new Set();
    for (let i = 0; i < candidates.length; i++) {
      if (used.has(candidates[i].id)) continue;
      const vi = candidates[i].embedding ? ThoughtRepo.blobToVec(candidates[i].embedding) : null;
      if (!vi) continue;
      const cluster = [candidates[i]];
      for (let j = i + 1; j < candidates.length; j++) {
        if (used.has(candidates[j].id)) continue;
        const vj = candidates[j].embedding ? ThoughtRepo.blobToVec(candidates[j].embedding) : null;
        if (!vj) continue;
        if (dot(vi, vj) >= threshold) {
          cluster.push(candidates[j]);
          used.add(candidates[j].id);
        }
      }
      if (cluster.length >= minCount) {
        const promotedTo = `pattern_${cluster.map((c) => c.id).sort().join('_').slice(0, 60)}`;
        for (const c of cluster) {
          store.repo.setStatus(c.id, 'consolidated', {});
          store.repo.setPromoted(c.id, promotedTo);
        }
        stats.promoted += cluster.length;
        this.host.log(
          `[memory-maintenance] promote user=${qq} pattern=${promotedTo} ` +
            `n=${cluster.length} ids=${cluster.map((c) => c.id).join(',')}`
        );
      }
    }
    await yield_();
  }

  /** 补算 embedding（idx_thoughts_pending：迁移留空 / 回填失败的兜底，§2.3）。 */
  async _reembed(store, stats) {
    if (!store._embedFn) return;
    const pending = store.repo.listPendingRaw(store.qq);
    if (pending.length === 0) return;
    let fail = 0;
    for (const row of pending) {
      const vec = await store._embedFn(row.content);
      if (vec) {
        store.repo.setEmbedding(row.id, vec, store._embedModel, this.host.now());
        stats.reembedded++;
      } else {
        fail++;
      }
      await yield_(); // 分片让路（§11-6）
    }
    this.host.log(
      `[memory-maintenance] reembed user=${store.qq} pending=${pending.length} ` +
        `done=${stats.reembedded} fail=${fail}`
    );
    if (fail > 0) {
      this.host.log(`***WARN [memory-maintenance] reembed user=${store.qq} ${fail} pending still NULL (embed returned null)`);
    }
  }
}

/** setImmediate 让路（防阻塞对话路径）。 */
function yield_() {
  return new Promise((r) => setImmediate(r));
}

function safeArr(json) {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// dot 从 vectors 引（点积与归一化语义同源）
import { dot } from '../memory/vectors.mjs';
