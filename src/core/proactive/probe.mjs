/**
 * 触发探针（B2）：把"此刻适不适合主动开口"的硬判定剥成纯函数。
 *
 * 不碰 IO、不改状态——调用方（proactive._fire）拿结论写 heartbeat。
 * busy 判定不进 probe（它需要重排而不是跳过，留在编排层）；
 * quota 检查需要 runner，同样留在编排层。
 *
 * reason 取值（9 种，与 heartbeat 的 skip 分布一一对应）：
 *   feature-disabled      全局熔断（连续失败 auto-disable）
 *   no-interaction        从没有过被动互动
 *   not-idle-yet          距上次互动 < minIdleMs
 *   too-stale             距上次互动 > minIdleMs + windowMs（人早不在了）
 *   outside-active-hours  本地时刻 ∉ [start, end)
 *   pending-no-reply      主动过对方没回，退避期内
 *   min-interval          距上次主动 < minGapMs
 *   daily-cap             当天主动次数 ≥ dailyCap
 *   circuit-open          模型调用熔断中（ext 注入）
 *
 * 论文侧参照：minIdleMs（30min）比 CHI'25 的 on_pause（10s）严得多——
 * 论文是 3 人小群实时聊，我们是几百人群 + 主人注意力稀缺场景，
 * 冷场判定必须放大尺度。
 *
 * 软信号（B5）：ok 返回带 softSignals.careMode 回声（由编排层从用户模型
 * 带入）——纯观测，不参与任何硬判定。
 */

const DAY_KEY = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/**
 * @param {object} st 用户主动状态（state.json，只读不改）
 * @param {object} feature 全局态 { disabled }
 * @param {{now:number, circuitOpen?:boolean, minIdleMs?:number, windowMs?:number,
 *          activeHours?:{start:number,end:number}, noReplyCooldownMs?:number,
 *          minGapMs?:number, dailyCap?:number}} opts
 * @returns {{ok:true, clearPending?:boolean, effectiveToday:number}
 *         | {ok:false, reason:string, idleMinutes:number, effectiveToday:number}}
 */
export function check(st, feature, opts) {
  const now = opts.now;
  const minIdleMs = opts.minIdleMs ?? 30 * MIN;
  const windowMs = opts.windowMs ?? 30 * MIN;
  const activeHours = opts.activeHours || { start: 7, end: 23 };
  const noReplyCooldownMs = opts.noReplyCooldownMs ?? 4 * HOUR;
  const minGapMs = opts.minGapMs ?? 2 * HOUR;
  const dailyCap = opts.dailyCap ?? 3;

  const idle = st.lastInteractionAt ? now - st.lastInteractionAt : 0;
  // 跨日判定不写状态：本地日期变了就当 0 次（纯函数，复位由编排层做）
  const effectiveToday = st.proactiveDay === DAY_KEY(new Date(now)) ? st.proactiveToday : 0;

  const fail = (reason) => ({ ok: false, reason, idleMinutes: idle / MIN, effectiveToday });

  if (feature?.disabled) return fail('feature-disabled');
  if (!st.lastInteractionAt) return fail('no-interaction');
  if (idle < minIdleMs) return fail('not-idle-yet');
  if (idle > minIdleMs + windowMs) return fail('too-stale');

  const hour = new Date(now).getHours();
  const { start, end } = activeHours;
  const inHours = start === end ? true : start < end ? hour >= start && hour < end : hour >= start || hour < end;
  if (!inHours) return fail('outside-active-hours');

  // 主动过但对方没回：退避期内不开口；期满了放行一次（pending 复位由编排层做）
  if (st.pendingProactive) {
    const sinceLast = now - (st.lastProactiveAt || 0);
    if (sinceLast < noReplyCooldownMs) return fail('pending-no-reply');
  }

  if (st.lastProactiveAt && now - st.lastProactiveAt < minGapMs) return fail('min-interval');
  if (effectiveToday >= dailyCap) return fail('daily-cap');
  if (opts.circuitOpen) return fail('circuit-open');

  return {
    ok: true,
    clearPending: st.pendingProactive === true, // 退避期满，让编排层清 pending
    effectiveToday,
    // softSignals（B5）：不参与判定的软信号回声，供 heartbeat 观测用。
    // careMode 由编排层从用户模型带入（negStreak≥阈值），探针本身不读画像
    softSignals: { careMode: opts.careMode === true },
  };
}

/** 探针读取的配置视图（新 probe 块缺省回退旧 idle/limits 块，B0-B2 新旧并存）。 */
export function probeOptsFromConfig(cfg, extra = {}) {
  return {
    minIdleMs: cfg.probe?.minIdleMs ?? cfg.idle?.thresholdMs ?? 30 * MIN,
    windowMs: cfg.probe?.windowMs ?? cfg.idle?.windowMs ?? 30 * MIN,
    activeHours: cfg.probe?.activeHours ?? cfg.limits?.activeHours ?? { start: 7, end: 23 },
    noReplyCooldownMs: cfg.probe?.noReplyCooldownMs ?? cfg.behavior?.noReplyCooldownMs ?? 4 * HOUR,
    minGapMs: cfg.probe?.minGapMs ?? cfg.limits?.minIntervalMs ?? 2 * HOUR,
    dailyCap: cfg.probe?.dailyCap ?? cfg.limits?.perUserDaily ?? 3,
    ...extra,
  };
}
