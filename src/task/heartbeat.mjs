import { randomBytes } from 'node:crypto';
import { resolveEventType } from '../memory/event-type.mjs';

/**
 * heartbeat tick：每天一次定时内省（reflect）——只攒念头不开口。
 *
 * 从 proactive.mjs 抽出的独立任务模块（src/task/ 下还会放其他任务）。
 * 宿主（Proactive）持有调度器、存储 Map、共享 firing 锁与观测设施；
 * 本模块只做「轮到之后做什么」，不碰「什么时候轮到它」（那是 middleware/scheduler）。
 *
 * 与 interaction tick 的关键区别：
 *   - 调度：recurring（cron + 抖动）vs 一次性（Date + 抖动）
 *   - 撞 firing 锁：跳过不重排（一天一次）vs 重排 120s（一次性机会丢了就真丢了）
 *   - 外发：不调 deliverer / 不碰 pendingProactive / 不动 proactiveToday / 不耗 dailyCap
 */

const DAY_KEY = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export class HeartbeatTick {
  /**
   * @param {object} host  Proactive 实例（共享 cfg/存储 Map/firing/_observe/scheduler 等）
   */
  constructor(host) {
    this.host = host;
  }

  /**
   * 注册 heartbeat tick：每用户一个 recurring 任务。
   * 每用户独立注册而不是全局一个 cron 遍历 targets：
   *   - 抖动对每个任务独立采样，天然错开触发时刻（防惊群）；
   *   - 复用 per-user 的 firing 锁，一个用户跑 reflect 不影响另一个。
   * jitterMs 是幅度（实际触发 = 基准点 + U(0, jitterMs)）；symmetric=true 改为 ±。
   */
  register() {
    const hb = this.host.cfg.heartbeat || {};
    if (hb.enabled === false) return;

    const cron = hb.cron || '0 9 * * *';
    const jitterMs = hb.jitterMs ?? 3 * 60 * 60 * 1000; // 幅度 0–3h → 实际 09:00–12:00
    const symmetric = hb.symmetric === true;

    this._validateWindow(cron, jitterMs, symmetric);

    for (const qq of this.host.targets) {
      this.host.scheduler.scheduleRecurring(
        `heartbeat:${qq}`,
        cron,
        jitterMs,
        () => this.tick(qq).catch((e) =>
          this.host.log(`***ERROR [proactive] heartbeat tick user=${qq}: ${e.stack || e.message}`)),
        { symmetric },
      );
    }
    this.host.log(
      `[proactive] heartbeat registered cron=${cron} jitterAmp=${Math.round(jitterMs / 60000)}min ` +
        `users=${this.host.targets.length} enabled=${this.host.enabled}`
    );
  }

  /**
   * 启动校验：cron 基准点 + 最大抖动应落在 activeHours 内。
   * 只给一行警告不阻断——tick 里的活跃时段检查是第二道保险。
   */
  _validateWindow(cron, jitterMs, symmetric = false) {
    const { start, end } = this.host.cfg.limits?.activeHours || { start: 7, end: 23 };
    if (start === end) return;
    const first = this.host.scheduler.nextRun(cron); // paused 探针，不在这里 import Croner
    if (!first) {
      this.host.log(`***WARN [proactive] heartbeat cron=${cron} has no next run`);
      return;
    }
    const worst = new Date(first.getTime() + jitterMs); // 单侧/对称的最晚都是 +J
    const latestHour = worst.getHours();
    const inWindow = start < end
      ? latestHour >= start && latestHour < end
      : latestHour >= start || latestHour < end;
    if (!inWindow) {
      this.host.log(
        `***WARN [proactive] heartbeat window: cron=${cron} + jitter=${Math.round(jitterMs / 60000)}min ` +
          `→ latest ${latestHour}:xx may exceed activeHours [${start}, ${end}); tick will be skipped`
      );
    }
  }

  /**
   * heartbeat tick：每天一次定时内省（reflect）。
   *
   * 只攒念头不开口——不调 deliverer / 不碰 pendingProactive / 不动
   * proactiveToday / 不消耗 dailyCap / 不受 dryRun 影响（本来就不外发）。
   *
   * 门禁全部 skip 不重排（明天再来）——heartbeat 是每天一次，错过今天
   * 不影响连续性；重排会让"一天一次"变成"一天可能两次"。这与 interaction
   * tick 撞锁时"重排 120s"相反（那是一次性机会，丢了就真丢了）。
   *
   * 幂等：lastReflectDay === today 时 skip（配置热改/重启可能同天多次触发）。
   * 失败不写 lastReflectDay——明天还会再试；同一天内 Croner 不会再触发。
   */
  async tick(userId) {
    const qq = String(userId);
    const h = this.host;

    // ── 门禁（顺序：零成本在前，可能触 runner 的额度放最后）──
    if (!h.enabled || h.state.disabled) {
      h._observe(qq, { phase: 'reflect', ok: false, reason: 'feature-disabled' });
      return;
    }
    if (h.circuitOpen()) {
      h._observe(qq, { phase: 'reflect', ok: false, reason: 'circuit-open' });
      return;
    }
    if (!h._inActiveHours()) {
      h._observe(qq, { phase: 'reflect', ok: false, reason: 'outside-active-hours' });
      return;
    }
    if (h.firing.has(qq)) {
      // 与 interaction tick 共享锁：跳过不重排（见方法注释）
      h.log(`[proactive] reflect skip user=${qq} reason=firing-busy`);
      h._observe(qq, { phase: 'reflect', ok: false, reason: 'firing-busy' });
      return;
    }
    const st = h._st(qq);
    const today = DAY_KEY();
    if (st.lastReflectDay === today) {
      h._observe(qq, { phase: 'reflect', ok: false, reason: 'already-reflected-today' });
      return;
    }
    if (h.isBusy()) {
      h._observe(qq, { phase: 'reflect', ok: false, reason: 'busy' });
      return;
    }

    h.firing.add(qq);
    try {
      if (h.cfg.heartbeat?.checkQuota !== false) {
        const quota = h.runner.checkQuota?.(qq, false);
        if (quota) {
          h._observe(qq, { phase: 'reflect', ok: false, reason: `quota-${quota}` });
          return;
        }
      }

      // 1. 装配 reflect prompt（素材段与 decide 完全复用；状态摘要只留时间）
      const um = await h._userModel(qq);
      const prompt = h.assembler.build({
        st,
        recent: (await h._recentStore(qq).list()),
        thoughts: h._thoughtStore(qq)?.list('logged') ?? [],
        userModel: um?.snapshot() ?? null,
        now: h.now(),
        displayName: h.displayName,
        channel: 'group', // reflect 不分渠道，占位（摘要在 reflect 模式不注入渠道措辞）
        mode: 'reflect',
      });

      // 2. 一次 DSH 内省
      const tickId = `reflect_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
      const r = await h.kernel.reflect({
        qq,
        prompt,
        meta: `active reflect user=${qq} tick=${tickId}`,
      });

      if (!r.ok) {
        h.log(`[proactive] reflect failed user=${qq}: ${r.code}`);
        h._observe(qq, {
          phase: 'reflect',
          ok: false,
          reason: r.code,
          raw: (r.raw || '').slice(0, 500),
        });
        return;
      }

      // 3. 念头入库（source:'reflect'，与 interaction decide 的 source:'heartbeat' 区分；
      //    v2.4 步 7 阶段 A：透传 reflect 的可选标注字段 + underlying_observation
      //    独立事实条目（意图-事实分离，§8.1））
      const tStore = h._thoughtStore(qq);
      const mainMeta = { tickId, trigger: 'timer' };
      // v2.7：event_type（reflect 源）。内核只取合法值，兜底值带来源语义
      // （src.reflect）由这里按 source 决定——内核不该知道念头从哪来。
      const { eventType, fallback } = resolveEventType(r.eventType, 'reflect');
      if (r.eventType != null && fallback) {
        h.log(`***WARN [thought] event_type fallback source=reflect raw=${JSON.stringify(r.eventType)}`);
      }
      const thought =
        tStore?.add({
          content: r.internalActivity,
          source: 'reflect',
          qq,
          baseMotivation: r.baseMotivation,
          eventType,
          metadata: mainMeta,
          importance: r.importance ?? undefined,
          decayTau: r.decayTau ?? undefined,
          expiresAt: r.expiresAt ?? undefined,
        }) ?? null;
      if (thought && r.observation) {
        const obs = tStore?.add({
          content: r.observation,
          source: 'reflect',
          qq,
          eventType, // 意图-事实配对条目复用同一 et（links 已关联，同一件事的两面）
          metadata: { tickId, trigger: 'timer', observationOf: thought.id },
          decayTau: r.decayTau ?? undefined, // 事实条目不带 expiresAt（方案 §8.1）
        }) ?? null;
        if (obs) {
          tStore?.linkThoughts?.(thought.id, obs.id); // links 互相关联
        }
      }

      // 4. 评估追加（dp 恒 1——reflect 不走时间因子，L4 再议）
      h._evalStore(qq)?.append({
        thoughtId: thought?.id ?? null,
        tickId,
        motivation: r.baseMotivation,
        dp: 1,
        finalScore: r.baseMotivation,
      });

      // 5. 状态翻篇（只有成功才写；失败明天再试）
      st.lastReflectDay = today;
      st.lastReflectAt = h.now();
      void h._saveUser(st);

      // 6. 观测双写（heartbeat.jsonl + journal）——await：
      //    一天一次不心疼，且 tick 返回即持久化（journal 追加即落库）
      await h._observe(qq, {
        phase: 'reflect',
        ok: true,
        reason: null,
        baseMotivation: r.baseMotivation,
        internalActivity: r.internalActivity,
        thoughtId: thought?.id ?? null,
      });

      h.log(
        `[proactive] reflect ok user=${qq} thoughtId=${thought?.id ?? '-'} ` +
          `motivation=${r.baseMotivation} activity=${JSON.stringify(r.internalActivity).slice(0, 120)}`
      );
    } finally {
      h.firing.delete(qq);
    }
  }
}
