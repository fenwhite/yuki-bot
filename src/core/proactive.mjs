import { join, isAbsolute, basename } from 'node:path';
import { randomBytes } from 'node:crypto';

import { sessionKey } from '../utils/keys.mjs';
import { Scheduler } from '../middleware/scheduler.mjs';
import { TOKEN_PATTERN } from '../infra/stickers/stickers.mjs';
import { resolveStickerQuery } from '../infra/stickers/sticker-query.mjs';
import { docHandle, logHandle } from '../store/ports.mjs';
import { createSqliteStorage } from '../store/drivers/sqlite.mjs';
import { reviveUser } from './proactive/state.mjs';
import { ThoughtStore } from './proactive/thoughts.mjs';
import { ThoughtRepo } from '../memory/thought-repo.mjs';
import { ensureMemorySchema } from '../memory/db.mjs';
import { retrieveForContext, formatSegment, isShortInput, FOLLOWUP_RE, resolvePreRank } from '../memory/retrieve.mjs';
import { resolveEventType } from '../memory/event-type.mjs';
import { RecentStore } from './proactive/recent.mjs';
import { UserModelStore } from './proactive/user-model.mjs';
import { JournalStore } from './proactive/journal.mjs';
import { check as probeCheck, probeOptsFromConfig } from './proactive/probe.mjs';
import { Assembler } from './proactive/assembler.mjs';
import { SimpleContextKernel, extractDecisionMessage } from './proactive/kernels.mjs';
import { EvaluationStore } from './proactive/evaluations.mjs';
import { check as gatesCheck } from './proactive/gates.mjs';
import { HeartbeatTick } from '../task/heartbeat.mjs';
import { MemoryMaintenance } from '../task/memory-maintenance.mjs';

/**
 * 主动会话：主人在群里安静 N 分钟后，bot 主动 @ 他开一句。
 *
 * 与被动链路的隔离：
 *   - 会话：active:<QQ号>，与群聊 <QQ号> 完全独立（agent 看不到被动历史）
 *   - 触发：被动回复成功后由 Router 回调 onInteraction 起定时器，不扫全表
 *   - 投递：群里 @ 目标用户（默认）或私聊（priorityUsers 名单内 + channels.private 开启），1 条
 *
 * v2 私聊渠道（单定时器）：每用户只有一个定时器（本就以 qq 为键），任何渠道
 * （群/私聊）的被动互动都更新同一个 lastInteractionAt；到点后按 priorityUsers
 * 定渠道——名单内私聊、名单外群聊。配额（dailyCap/minGap/退避/复读）双渠道
 * 共享，天然防连发。
 *
 * 为什么用定时器而不是"每小时扫一次"：
 *   扫描周期 60min、触发窗口 30-60min 时，相位不巧就会整轮错过（漏触发
 *   概率约 50%）。定时器在被动回复成功时按 threshold+jitter 精确定点，
 *   到点再复核活跃时段/额度/间隔，天然没有窗口错位问题。
 *
 * 数据层（B0 起）：per-user 逻辑名 proactive/users/<qq>/，实际落在
 * storage 端口（sqlite 主库）；旧单文件 proactive.json 启动时一次性迁移留档。
 * 各类数据的 name 约定见各 store 模块头注（journal 为 journal.jsonl 流水）。
 */

const DAY_KEY = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export class Proactive {
  /**
   * @param {{config:object, dataDir:string, sessions:object,
   *          runner:object, sendMsg:Function, log?:Function, isBusy?:Function,
   *          circuitOpen?:Function, now?:()=>number, random?:()=>number,
   *          deliverer?:object, stickers?:object, scheduler?:object,
   *          storage?:object}} opts
   *   deliverer/stickers 可选：传入走多媒体投递（deliverStructured，语音/表情）；
   *   不传（测试/旧接线）走 _sendFallback 手搓 segments，行为退回 v1。
   *   scheduler 可选：调度层（middleware/scheduler.mjs），不传自建；测试注入 FakeScheduler。
   *   storage 可选（storage-plan）：createStorage() 的产物；不传则按 dataDir
   *   自建 file 驱动（旧签名兼容，测试零改动）。换数据库只换 storage，本类零改动。
   */
  constructor({ config, memory, dataDir, sessions, runner, sendMsg, log, isBusy, circuitOpen, now, random, deliverer, stickers, scheduler, storage }) {
    this.cfg = config || {};
    // 记忆系统配置（embed/retrieve/dedupThreshold/maintenance/promote/lookback…）
    // 在顶层 config.memory，与 config.proactive 平级；单独传入，避免从本模块 cfg 误读。
    // 兜底 this.cfg.memory 以兼容把 memory 塞进 config 字段的测试写法。
    this.memCfg = memory || this.cfg.memory || {};
    this.dataDir = dataDir;
    this.sessions = sessions;
    this.runner = runner;
    this.sendMsg = sendMsg; // (hit, segments) => Promise
    this.log = log || console.log;
    this.isBusy = isBusy || (() => false);
    this.circuitOpen = circuitOpen || (() => runner?.isCircuitOpen?.() ?? false);
    this.now = now || (() => Date.now());
    this.random = random || Math.random;

    // 调度层（middleware/scheduler.mjs）：定时器生命周期 + 抖动抽样统一在这里。
    // this.now 先赋值再 new（scheduleOnce 用它折算 Date）；测试可注入 FakeScheduler。
    this.scheduler = scheduler || new Scheduler({ log: this.log, now: this.now, random: this.random });

    // heartbeat tick 任务（src/task/）：每天一次定时内省，只攒念头不开口。
    // 传 this 作宿主——共享 cfg/存储 Map/firing 锁/观测设施，只搬业务逻辑。
    this.heartbeat = new HeartbeatTick(this);
    this.memoryMaintenance = new MemoryMaintenance(this);

    // 多媒体投递（v2）：Deliverer 实例 + Stickers 实例（均来自被动链路，复用同一套）
    this.deliverer = deliverer || null;
    this.stickers = stickers || null;

    // 持久层（storage-plan）：doc/logs 端口；name = dataDir 相对路径（含扩展名）
    // 未注入时自建 sqlite 库（默认 <dataDir>/bot.sqlite），不再是 file 驱动
    this.storage =
      storage || createSqliteStorage({ path: join(dataDir, 'bot.sqlite'), dataDir, log: this.log });
    // 全局禁用态（B0 数据层）：name 直接写端口层，无文件系统路径
    this._globalStore = docHandle({ doc: this.storage.doc, name: 'proactive/global.json', log: this.log });
    this._userStores = new Map();

    // 告警流水：默认 name=proactive-alerts.log；配了绝对路径时用 basename 作端口名
    const alertCfg = this.cfg.circuit?.alertLogPath || 'proactive-alerts.log';
    this.alerts = logHandle({
      logPort: this.storage.logs,
      name: isAbsolute(alertCfg) ? basename(alertCfg) : alertCfg,
    });

    this.state = { disabled: false, disabledAt: null, disabledReason: null, users: {} };
    this.firing = new Set(); // 业务层防重入（heartbeat / interaction 共享），与调度层无关
    // 记忆后端（thought.md v2.4）：typed 表（主库内，data/bot.sqlite）。
    // 不再持有 per-qq 的 thoughts/recent/heartbeats/evaluations Map——store 按需
    // 经 _thoughtStore/_recentStore/_evalStore/_heartbeatLog 构造，读库取数。
    this._memDb = this.storage.db ?? null;
    this._thoughtRepo = this._memDb ? new ThoughtRepo(this._memDb, { log: this.log }) : null;
    // recent 追加的串行链（qq → Promise）：read-modify-write 防并发覆盖（非数据缓存）
    this._recentInflight = new Map();
    // 用户模型（B5）：无实例缓存，经 _userModel(qq) 按需读库构造。
    // 更新走 _updateUserModel 串行链（read-modify-write 防并发覆盖，非数据缓存）。
    this._umChain = new Map();
    // 成长日记走 _journalStore(qq) 按需构造——流水行直接落库，不缓存实例。
    // 决策链路（B3）：装配器 + 内核 + 评估追加落表
    this.assembler = new Assembler({ cfg: this.cfg, log: this.log });
    this.kernel = new SimpleContextKernel({ runner: this.runner, cfg: this.cfg, log: this.log });
  }

  /**
   * 被动路径检索段（thought.md v2.4 步 8 / §5.1 v2.5 三档 + §5.2 v2.6 双判据）：
   *   - 短输入：一律**照检索**（1 次本机 embed，零 API 成本），词表只决定要不要
   *     多花一次 LLM 改写——命中追问信号 → 改写后走 normal 门控；未命中或**改写
   *     失败** → 原文走 short 门控（领先幅度判据，不再用绝对分硬判）；
   *   - 中长输入：原文 embed，走 normal 门控。
   * 失败一律返回 ''（检索是增强不是命脉，绝不阻塞主链路）。
   * @returns {Promise<string>} 「[相关历史思考]…」段或 ''
   */
  async memorySegmentForPassive(hit, text) {
    const qq = hit?.userId;
    const store = this._thoughtStore(qq);
    if (!store || !store._embedFn) return '';
    try {
      const body = String(text ?? '').replace(/\s+/g, '');
      if (!body) return '';
      let query = body;
      let mode = 'normal';
      let rewrittenText = null;
      if (isShortInput(body)) {
        mode = 'short';
        // 追问 → 改写成完整句再 normal 门控；改写失败则回落原文 short 门控（不白丢）
        if (FOLLOWUP_RE.test(body)) {
          const rewritten = await this._rewriteQuery(qq, body);
          if (rewritten) {
            query = rewritten;
            rewrittenText = rewritten;
            mode = 'normal';
          }
        } else if (query.includes('yuki')) {
            query = '[命名 雪] '.concat(query);
        }
        // v2.7：删掉了此处的 `query.includes('yuki') → '[命名 雪] '+query` 特例。
        //   它是 query 侧硬编码结构化前缀的早期实验，**实测没生效**（探针里
        //   `yuki` 仍 GATED：doc 侧没同构前缀，单边加反而错配）。留着只是对单个
        //   专名的过拟合。结构化区分信号的正确落点是 event_type 列 + 去重规则，
        //   不是往 query 里塞标签（docs/event-type-plan.md §2.5）。
      }
      const memCfg = this.memCfg || {};
      const r = await retrieveForContext(store.repo, store._embedFn, String(qq), query, {
        highThresh: memCfg.retrieve?.highThresh,
        lowThresh: memCfg.retrieve?.lowThresh,
        marginThresh: memCfg.retrieve?.marginThresh,
        tailDrop: memCfg.retrieve?.tailDrop,
        shortFloor: memCfg.retrieve?.shortFloor,
        shortMargin: memCfg.retrieve?.shortMargin,
        zFloor: memCfg.retrieve?.zFloor,
        limit: 3,
        mode,
        preRank: resolvePreRank(memCfg.retrieve, query),
      });
      // 可观测（§5.2 v2.6）：演练期靠这行调阈值（门控理由 + 三项判据全打）
      this.log(
        `[memory] passive user=${qq} mode=${mode} ${r.gated ? 'GATED ' : 'INJECT'} ` +
          `reason=${r.reason} top=${r.top.toFixed(3)} m=${r.margin.toFixed(3)} ` +
          `z=${r.z.toFixed(2)} n=${r.items.length}`
      );
      // 审计桥：把结构化召回细节挂到贯穿全程的 hit 上，待 _deliver 时拼 LLM 输出落盘。
      // hit 是 _onMerged → _process → _runAgent → _deliver 的同一引用，无需额外关联键。
      hit._thoughtRecall = {
        userInput: text,
        queryText: query,
        rewritten: rewrittenText != null,
        rewrittenText,
        mode,
        gated: r.gated,
        reason: r.reason,
        top: r.top,
        margin: r.margin,
        z: r.z,
        hits: r.items.map((h) => ({
          id: h.obj.id,
          content: h.obj.content,
          score: h.score,
          status: h.obj.status,
        })),
        hit: !r.gated && r.items.length > 0,
      };
      return formatSegment(r.items);
    } catch (e) {
      this.log(`[proactive] passive memory segment failed user=${qq}: ${e.message}`);
      return '';
    }
  }

  /** 追问短输入的 query 改写（§5.1；mem 会话，失败返回 '' → 不检索）。 */
  async _rewriteQuery(qq, shortText) {
    if (!this.runner?.run) return '';
    try {
      const r = await this.runner.run({
        sessionKey: sessionKey(qq, 'mem'),
        taskText:
          `把这句追问改写成一句完整、可独立理解的检索问题。只输出改写后的那句话，不要输出任何其他内容：\n${shortText}`,
        userId: qq,
        exempt: false,
        isMaster: true,
        meta: `memory rewrite user=${qq}`,
      });
      if (!r.ok) return '';
      const t = String(r.text ?? '').trim().split('\n')[0].trim();
      return t && t.length <= 100 ? t : '';
    } catch {
      return '';
    }
  }

  get enabled() {
    return this.cfg.enabled === true;
  }

  get targets() {
    return (this.cfg.targetUsers || []).map(String);
  }

  get groupId() {
    // 目标群唯一来源：cfg.targetGroupId（接线层负责把 allowedGroups[0] 兜底补进来）
    return Number(this.cfg.targetGroupId ?? 0);
  }

  get displayName() {
    return this.cfg.targetName || '主人';
  }

  // ── 按需 store 工厂（无 per-qq 缓存；每次调用读库）────────────

  /** 念头门面：无 items 镜像，注入单例 repo；无 db 句柄时返回 null（记忆禁用）。 */
  _thoughtStore(qq) {
    if (!this._memDb) return null;
    const tCfg = this.cfg.thoughts || {};
    return new ThoughtStore({
      db: this._memDb,
      repo: this._thoughtRepo,
      qq: String(qq),
      maxItems: tCfg.maxItems,
      maxAgeDays: tCfg.maxAgeDays,
      now: this.now,
      log: this.log,
      embed: {
        enabled: this.memCfg.embed?.enabled !== false,
        model: this.memCfg.embed?.model,
        baseUrl: this.memCfg.embed?.baseUrl,
        dedupThreshold: this.memCfg.dedupThreshold,
      },
    });
  }

  /** 近期群聊（无状态，数据在 docs 表）。 */
  _recentStore(qq) {
    return new RecentStore({
      doc: this.storage.doc,
      name: `proactive/users/${qq}/recent.json`,
      maxItems: (this.cfg.recent || {}).maxItems,
      log: this.log,
    });
  }

  /** 评估追加（纯 table，无 db 时返回 null）。 */
  _evalStore(qq) {
    if (!this._memDb) return null;
    return new EvaluationStore({ db: this._memDb, qq: String(qq), log: this.log });
  }

  /** heartbeat 流水句柄（无状态，按需构造）。 */
  _heartbeatLog(qq) {
    return logHandle({
      logPort: this.storage.logs,
      name: `proactive/users/${qq}/heartbeat.jsonl`,
      logFn: this.log,
    });
  }

  /** 成长日记流水（无状态，按需构造；读时按天渲染）。 */
  _journalStore(qq) {
    return new JournalStore({
      logPort: this.storage.logs,
      name: `proactive/users/${qq}/journal.jsonl`,
      log: this.log,
    });
  }

  /** 用户模型（规则画像）：无实例缓存，按需读库构造。 */
  _userModel(qq) {
    const key = String(qq);
    const umCfg = this.cfg.userModel || {};
    return new UserModelStore({
      qq: key, // 真实 qq 进画像（否则 data.qq 恒空）
      doc: this.storage.doc,
      name: `proactive/users/${key}/user-model.json`,
      careNegStreak: umCfg.careNegStreak,
      notesMax: umCfg.notesMax,
      maxTopics: umCfg.maxTopics,
      responsivenessSamples: umCfg.responsivenessSamples,
      posWords: umCfg.posWords,
      negWords: umCfg.negWords,
      now: this.now,
      log: this.log,
    }).load();
  }

  /**
   * 用户模型读-改-写（按 qq 串行）：`fn` 拿到已 load 的实例，同步改完由 store
   * 自己落盘。串行只为防同一 qq 并发读旧值互相覆盖（不是缓存数据）。
   */
  _updateUserModel(qq, fn) {
    const key = String(qq);
    const next = (this._umChain.get(key) || Promise.resolve())
      .then(async () => fn(await this._userModel(key)))
      .catch((e) =>
        this.log(`[proactive] user-model update failed user=${key} (ignored): ${e.message}`)
      )
      .finally(() => {
        if (this._umChain.get(key) === next) this._umChain.delete(key);
      });
    this._umChain.set(key, next);
    return next;
  }

  // ───────────────────────── 生命周期 ─────────────────────────

  async load() {
    const g = await this._globalStore.read();
    this.state = {
      disabled: g?.disabled === true,
      disabledAt: g?.disabledAt ?? null,
      disabledReason: g?.disabledReason ?? null,
      users: {},
    };

    // 记忆 schema 幂等自举一次（无 per-qq 装配；store 按需构造）
    if (this._memDb) ensureMemorySchema(this._memDb);

    // 逐用户读盘恢复（缺字段用默认值补，老数据不炸）
    for (const qq of this.targets) {
      const raw = await this._userStore(qq).read();
      this.state.users[qq] = reviveUser(raw, qq);

      // 采集/记忆 store 不再预装配（无 per-qq Map）：thoughts/recent/heartbeats/
      // evaluations 在用到时经 _thoughtStore/_recentStore/_heartbeatLog/_evalStore
      // 按需构造、读库取数。schema 由 ThoughtRepo / EvaluationStore 幂等自举。
      // 用户模型同样按需（_userModel），load 阶段只恢复 state。
      // 成长日记（B5）：heartbeat 纯派生，走 _journalStore(qq) 按需构造，load 不装配
    }

    if (this.state.disabled) {
      this.log(`[proactive] DISABLED: ${this.state.disabledReason || 'unknown'} （需人工恢复）`);
    } else if (!this.enabled) {
      this.log('[proactive] disabled by config (enabled=false)');
    } else {
      this.log(`[proactive] enabled targets=${this.targets.join(',')} group=${this.groupId}`);
    }
    return this;
  }

  /**
   * 启动调度：按 lastInteractionAt 重算所有目标用户的到期时间。
   * 已经过期但在窗口内的，尽快触发一次（不加抖动）；过窗太久的直接放弃（人早就不在原地了）。
   * heartbeat tick 独立于 enabled（内省攒数据，数据先行）；interaction 跟随 enabled。
   */
  start() {
    this.heartbeat.register();
    this.memoryMaintenance.register();
    if (!this.enabled || this.state.disabled) return;
    for (const qq of this.targets) {
      const st = this._st(qq);
      if (!st.lastInteractionAt) continue;
      const baseDue = this._dueAt(st);
      const end = st.lastInteractionAt + this._threshold() + this._window();
      const now = this.now();
      if (now > end) {
        this.log(`[proactive] skip user=${qq} reason=window-passed-on-start`);
        continue;
      }
      // 已过期：尽快触发（原语义"窗口内尽快"），不加抖动；未到点：正常带抖动
      const delay = Math.max(0, baseDue - now);
      this._arm(st, delay, delay === 0 ? { jitterMs: 0 } : {});
    }
  }

  stop() {
    this.scheduler.stopAll();
  }

  // ───────────────────────── 被动回调 ─────────────────────────

  /**
   * 被动回复成功后调用（Router.onPassiveReply）。
   * 只记录"主人刚说过话"，并重排定时器；不发任何消息。
   * v2：群聊与私聊互动都算（单定时器语义——"最近一次和 bot 说话"不分渠道）。
   * 私聊 hit 的权限门槛由 guard 的 no-private-perm 挡过（被动私聊能回的同款），
   * 这里只做 targets 收敛：只有 targetUsers 会被主动私聊。
   * @param {{kind:string, groupId?:number, userId:number|string, text:string}} hit
   */
  onInteraction(hit) {
    const qq = String(hit.userId);
    if (!this.targets.includes(qq)) return;
    if (hit.kind === 'group' && Number(hit.groupId) !== this.groupId) return;

    // B5：用户模型顺带更新（数据先行，不受 enabled 门槛——同 B1 采集原则：
    // 关闭主动期间也攒画像，B7 一开就有）
    void this._observeUser(qq, hit);

    if (!this.enabled || this.state.disabled) return;

    const st = this._st(qq);
    st.lastInteractionAt = this.now();
    st.lastTopicBrief = briefText(hit.text, this.cfg.prompt?.maxTopicBriefLen ?? 30);
    st.pendingProactive = false; // 人回来了，之前那次主动就算翻篇
    void this._saveUser(st);

    const delay = this._delayFor(st, st.lastInteractionAt);
    this._arm(st, delay);
    this.log(
      `[proactive] interaction user=${qq} kind=${hit.kind} idle-timer=${Math.round(delay / 1000)}s ` +
        `brief=${JSON.stringify(st.lastTopicBrief)}`
    );
  }

  /**
   * B5：一条被动互动 → 用户模型。情绪 streak / 话题 / 活跃时段每次互动都更；
   * 响应率只在"主人回应了主动消息"时更（pending 被这次互动翻篇）。
   * 异常不外抛——画像更新绝不能打挂回复链路。
   */
  async _observeUser(qq, hit) {
    try {
      const st = this.state.users[qq];
      const now = this.now();
      await this._updateUserModel(qq, (um) => {
        if (st?.pendingProactive && st.lastProactiveAt) {
          const replyMs = now - st.lastProactiveAt;
          if (replyMs > 0) um.observeReply(replyMs);
        }
        return um.observeChat({ text: hit.text, ts: now });
      });
    } catch (e) {
      this.log(`[proactive] _observeUser failed (ignored): ${e.message}`);
    }
  }

  /**
   * 给被动回复做记忆衔接：如果刚主动找过这个人，返回 {agoMinutes, text, channel}。
   * channel 来自上次主动的渠道（v2：修了"私聊主动后主人回群里接不上记忆"的老问题——
   * 按 lastProactiveChannel 措辞，与当前 hit 的渠道无关）。
   * 不注进 session（session 隔离是设计前提），只塞进本轮 prompt 前缀。
   */
  recentFor(userId) {
    const st = this.state.users[String(userId)];
    if (!st?.lastProactiveAt || !st.lastProactiveText) return null;
    const age = this.now() - st.lastProactiveAt;
    const windowMs = this.cfg.recentWindowMs ?? 10 * 60 * 1000;
    if (age < 0 || age > windowMs) return null;
    return {
      agoMinutes: age / 60000,
      text: st.lastProactiveText,
      channel: st.lastProactiveChannel === 'private' ? 'private' : 'group',
    };
  }

  /**
   * 念头采集（B1，Router.onNote）：被动回复里出现 `:: note=内容` 指令时
   * 转成念头队列一条。只有 targetUsers 的 note 算数（别人的念头没有
   * 主动开口的意义）。任何异常只 log——采集绝不能打挂回复链路。
   *
   * 群聊只收目标群（异群的社交上下文不相关）；私聊照收——念头池按 QQ
   * 归属，私聊里聊到的"周末问他展会"同样是主动开口的素材，且私聊渠道
   * 主动时装配器照样看得到。metadata.fromSession 按渠道记溯源。
   *
   * 注意不受 enabled 门槛约束：数据先行，关闭主动期间也照常采集，
   * B7 一开就有真实语料（实施原则 4）。
   * @param {object} hit 合并后的消息
   * @param {{directives:Array<{name:string,arg?:string}>}} plan deliver 返回的解析结果
   */
  async onNote(hit, plan) {
    try {
      // 群聊只收目标群；私聊照收（kind 缺省按群聊兜底）
      if (hit?.kind !== 'private' && Number(hit?.groupId) !== this.groupId) return;
      const qq = String(hit.userId);
      if (!this.targets.includes(qq)) return;
      const directive = (plan?.directives || []).find((d) => d.name === 'note');
      if (!directive?.arg) return;
      const store = this._thoughtStore(qq);
      if (!store) return;
      // v2.7：event_type（可选控制行 `:: et=`，与 note 配对）。缺失/非法 →
      // 来源兜底 `src.chat`，**失败留值不留 NULL**（去重与统计永远可比）。
      // 日志带 fallback 标记，便于统计模型标注失败率。
      const etDirective = (plan?.directives || []).find((d) => d.name === 'et');
      const { eventType, fallback } = resolveEventType(etDirective?.arg, 'chat');
      if (etDirective && fallback) {
        this.log(
          `***WARN [thought] event_type fallback source=chat raw=${JSON.stringify(etDirective.arg)}`
        );
      }
      const thought = store.add({
        content: directive.arg,
        source: 'chat',
        qq,
        eventType,
        metadata: {
          fromSession: sessionKey(qq, hit?.kind === 'private' ? 'private' : 'group'),
          noteRaw: `:: note=${directive.arg}`,
        },
      });
      // B5：note 内容同时进用户模型 notes（主人事实，装配器"你记着的关于他的事"段）
      await this._updateUserModel(qq, (um) => um.addNote(directive.arg));
      this.log(
        `[proactive] note user=${qq} id=${thought.id} event_type=${eventType}${fallback ? '(fallback)' : ''} ` +
          `content=${JSON.stringify(thought.content)}`
      );
    } catch (e) {
      this.log(`[proactive] onNote failed (ignored): ${e.message}`);
    }
  }

  /**
   * 近期群聊采集（B1，Router.onRecent）：目标用户的群消息原文进环形缓冲
   * （装配器"近期对话"段的数据源）。只记用户侧——bot 自己说过什么，
   * active session 自己知道。任何异常只 log。
   * store 缺失（load 漏装 / targetUsers 热改）→ 按需补建，不再静默丢弃。
   */
  onRecent(hit) {
    try {
      if (hit.kind === 'group' && Number(hit.groupId) !== this.groupId) return;
      const qq = String(hit.userId);
      if (!this.targets.includes(qq)) return;
      const entry = {
        ts: this.now(),
        userId: qq,
        name: hit.senderName || qq,
        text: hit.text || '',
      };
      this._pushRecent(qq, entry);
    } catch (e) {
      this.log(`[proactive] onRecent failed (ignored): ${e.message}`);
    }
  }

  /**
   * recent 追加串行链（read-modify-write 防并发覆盖）。
   * 不再持有 store 实例：同一 qq 的 push 串行执行，每次新建无状态 store 读库。
   */
  _pushRecent(qq, entry) {
    const next = (this._recentInflight.get(qq) || Promise.resolve())
      .then(() => this._recentStore(qq).push(entry))
      .catch((e) => this.log(`[proactive] recent push failed user=${qq} (ignored): ${e.message}`))
      .finally(() => {
        if (this._recentInflight.get(qq) === next) this._recentInflight.delete(qq);
      });
    this._recentInflight.set(qq, next);
    return next;
  }

  // ───────────────────────── 调度 ─────────────────────────

  _threshold() {
    return this.cfg.idle?.thresholdMs ?? 30 * 60 * 1000;
  }

  _window() {
    return this.cfg.idle?.windowMs ?? 30 * 60 * 1000;
  }

  /** 抖动幅度（ms）：实际触发时刻在 [baseDue, baseDue + _maxJitter()) 之间。抽样在 Scheduler 内。 */
  _maxJitter() {
    const ratio = this.cfg.idle?.jitterRatio ?? 0.5;
    return this._threshold() * ratio;
  }

  /** 基础到期时间：不含抖动（抖动由 Scheduler 的 jitterMs 幅度承接）。 */
  _dueAt(st) {
    return st.lastInteractionAt + this._threshold();
  }

  /** 基础延迟：不含抖动。 */
  _delayFor(st, base) {
    const due = base + this._threshold();
    return Math.max(0, due - this.now());
  }

  /**
   * 安排一次 interaction tick。
   * @param {object} st
   * @param {number} delayMs 基础延迟（不含抖动）
   * @param {{jitterMs?:number}} [opts]
   *   jitterMs 是**幅度**：缺省 = this._maxJitter()（保持"每次 arm 都抖一次"的原有分布）；
   *   busy 重排 / nextWakeHint / 过期补触发显式传 0——这些场景时间是精确决定的，不该再抖。
   */
  _arm(st, delayMs, { jitterMs } = {}) {
    const qq = st.qq;
    const amp = jitterMs === undefined ? this._maxJitter() : jitterMs;
    this.scheduler.scheduleOnce(
      `interaction:${qq}`,
      delayMs,
      amp,
      () => this._fire(qq).catch((e) => this.log(`***ERROR [proactive] fire error: ${e.stack || e.message}`)),
    );
    this.log(`[proactive] armed user=${qq} wait=${Math.round(delayMs / 1000 / 60)}min jitterAmp=${Math.round(amp / 1000)}s`);
  }

  /**
   * 到点定渠道（v2，纯函数）：priorityUsers 名单内 → 私聊（受 channels.private
   * 节制），名单外 → 群聊。判定只读 config，改配置下一点火生效。
   *   channels.private = false → 群聊（私聊渠道关闭，priorityUsers 降级不生效）
   *   其余任意值（缺省同）   → private（真实发送。旧配置里的 "gray" 字符串仍被
   *                           接受——灰度抑制已删，与 true 同路径）
   */
  _channelFor(qq) {
    const key = String(qq);
    const priority = (this.cfg.priorityUsers || []).map(String).includes(key);
    if (!priority) return 'group';
    const mode = this.cfg.channels?.private ?? 'gray';
    return mode === false ? 'group' : 'private';
  }

  // ───────────────────────── 触发判定 ─────────────────────────

  /**
   * 到点复核。探针（纯函数）判硬条件，任何一条不满足都只跳过，不重排
   * （等主人下次说话再起定时器）；所有 skip 落 heartbeat.jsonl。
   * 两个例外留在编排层：busy（重排 120s 后再看）/ quota（要 runner）。
   * v2：进函数先定渠道（_channelFor），全相位观测带 channel。
   */
  async _fire(userId) {
    const qq = String(userId);
    if (this.firing.has(qq)) {
      // 锁冲突（如 heartbeat tick 正在跑）：重排而不是丢弃——一次性 tick 不重排机会就永久丢了
      this.log(`[proactive] fire postponed user=${qq} reason=firing-busy (retry in 120s)`);
      this._arm(this._st(qq), 120000, { jitterMs: 0 });
      return;
    }
    this.firing.add(qq);
    try {
      const st = this._st(qq);
      const now = this.now();

      if (!this.enabled) return; // 配置关闭：静默（启动日志已说明）

      const channel = this._channelFor(qq); // 到点定渠道：名单内私聊、名单外群聊

      this.log(
        `[proactive] fire user=${qq} channel=${channel} ` +
          `idle=${Math.round((now - st.lastInteractionAt) / 60000)}m`
      );

      const um = await this._userModel(qq);
      const careMode = um?.careMode ?? false;
      const r = probeCheck(st, this.state, {
        now,
        circuitOpen: this.circuitOpen(),
        careMode, // B5 软信号：只回声不判定
        ...probeOptsFromConfig(this.cfg),
      });
      if (!r.ok) {
        this.log(`[proactive] skip user=${qq} channel=${channel} reason=${r.reason}`);
        this._observe(qq, {
          phase: 'probe',
          ok: false,
          reason: r.reason,
          channel,
          idleMinutes: Math.round(r.idleMinutes),
          proactiveToday: r.effectiveToday,
          activeHours: probeOptsFromConfig(this.cfg).activeHours,
          careMode,
        });
        return;
      }
      this.log(
        `[proactive] probe ok user=${qq} channel=${channel} ` +
          `idle=${Math.round((now - st.lastInteractionAt) / 60000)}m today=${r.effectiveToday} ` +
          `clearPending=${r.clearPending === true}`
      );

      // 探针只读不改：退避期满的 pending 复位由编排层做（纯函数的代价）
      if (r.clearPending) {
        st.pendingProactive = false;
        void this._saveUser(st);
      }
      this._rollDay(st);

      if (this.isBusy()) {
        // 被动回复正在跑：2 分钟后再看，别在同一群里上一秒回、下一秒 @
        this.log(`[proactive] skip user=${qq} channel=${channel} reason=busy (retry in 120s)`);
        this._observe(qq, { phase: 'probe', ok: false, reason: 'busy', channel, idleMinutes: Math.round((now - st.lastInteractionAt) / 60000), careMode });
        this._arm(st, 120000, { jitterMs: 0 });
        return;
      }

      const quota = this.runner.checkQuota?.(qq, false);
      if (quota) {
        this.log(`[proactive] skip user=${qq} channel=${channel} reason=quota-${quota}`);
        this._observe(qq, { phase: 'probe', ok: false, reason: `quota-${quota}`, channel, careMode });
        return;
      }

      const idle = now - st.lastInteractionAt;
      this._observe(qq, {
        phase: 'probe',
        ok: true,
        reason: null,
        channel,
        idleMinutes: Math.round(idle / 60000),
        proactiveToday: st.proactiveToday,
        careMode,
      });
      await this._send(st, idle, channel);
    } finally {
      this.firing.delete(qq);
    }
  }

  /**
   * heartbeat 追加一行（观测，写失败只 log 不打挂主链路）。
   * 必填字段 ts/qq/phase/ok/reason（验收 11）；phase 后续批次扩展
   * decide / gate / send。
   */
  _heartbeat(qq, rec) {
    const log = this._heartbeatLog(qq);
    if (!log) return;
    void log.appendLine({ ts: new Date(this.now()).toISOString(), qq, ...rec });
  }

  /**
   * 观测双写（B2 heartbeat + B5 journal）：journal 从 heartbeat 记录纯派生，
   * 同一份 rec 两个落点——只写一个就会出现"幽灵天"（heartbeat 有、日记无）。
   * 返回 Promise（journal 追加完成即持久化，无需再 flush）；内部不抛。
   */
  async _observe(qq, rec) {
    this._heartbeat(qq, rec);
    await this._journalStore(qq).record({ ts: new Date(this.now()).toISOString(), qq, ...rec });
  }

  async _send(st, idleMs, channel = 'group') {
    const qq = st.qq;
    const um = await this._userModel(qq);
    const memCfg = this.memCfg || {};
    const tStore = this._thoughtStore(qq);

    // 1. 上下文装配（B3：assembler 取代 _buildPrompt 的 A/B 策略二选一；
    //    B5：userModel 快照进 prompt——topics/活跃时段/notes/careMode；
    //    v2：channel 决定状态摘要"没在群里/私聊里说话"的措辞；
    //    v2.4 步 5：素材段从「全量 logged」换成「选题 ∪ 语义检索」（§7.1），
    //    附回看段（§6，最近说过的别重复））
    const recentItems = await this._recentStore(qq).list();
    const recentText = recentItems.map((r) => r.text).join('\n');
    const thoughts = await tStore?.materialForProactive(recentText, {
      suppressTimelyMs: memCfg.mentionSuppressTimelyMs,
      suppressMs: memCfg.mentionSuppressMs,
      highThresh: memCfg.retrieve?.highThresh,
      lowThresh: memCfg.retrieve?.lowThresh,
      limit: 6,
      preRank: resolvePreRank(memCfg.retrieve, recentText),
    }) ?? [];
    const lookback = tStore?.lookback({
      hours: memCfg.lookback?.hours ?? 24,
      limit: memCfg.lookback?.limit ?? 10,
    }) ?? [];
    const prompt = this.assembler.build({
      st,
      recent: recentItems,
      thoughts,
      lookback,
      userModel: um?.snapshot() ?? null,
      now: this.now(),
      displayName: this.displayName,
      channel,
    });
    this.log(
      `[proactive] firing user=${qq} channel=${channel} idle=${Math.round(idleMs / 60000)}m ` +
        `promptLen=${prompt.user.length} careMode=${um?.careMode ?? false}`
    );

    // 2. JSON 决策（parse_failed → 不外发，只落 heartbeat；
    //    模型侧失败不算"投递失败"，不触发连续失败告警）
    const tickId = `tick_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const decideStartedAt = this.now(); // ② 用户回归检查的时间锚点
    const r = await this.kernel.decide({
      qq,
      prompt,
      meta: `active user=${qq} idle=${Math.round(idleMs / 60000)}m`,
    });
    if (!r.ok) {
      this.log(`[proactive] decide failed user=${qq}: ${r.code}`);
      this._observe(qq, {
        phase: 'decide',
        ok: false,
        reason: r.code,
        raw: (r.raw || '').slice(0, 500),
      });
      return;
    }

    // v2.7：event_type 走 resolveEventType——内核只负责"取出合法值"，兜底值
    // 带来源语义（src.heartbeat），由入库侧按 source 决定。
    const { eventType: hbEventType, fallback: hbFallback } = resolveEventType(r.eventType, 'heartbeat');
    if (r.eventType != null && hbFallback) {
      this.log(`***WARN [thought] event_type fallback source=heartbeat raw=${JSON.stringify(r.eventType)}`);
    }

    this.log(
      `[proactive] decide ok user=${qq} shouldSpeak=${r.shouldSpeak} ` +
        `motivation=${r.baseMotivation} event_type=${hbEventType}${hbFallback ? '(fallback)' : ''} ` +
        `activity=${JSON.stringify(r.internalActivity)}`
    );

    // 3. 念头流转 ①：internalActivity 作为新念头入库（heartbeat 源，带粗评分）
    const thought = tStore?.add({
      content: r.internalActivity,
      source: 'heartbeat',
      qq,
      baseMotivation: r.baseMotivation,
      eventType: hbEventType,
      metadata: { tickId },
    }) ?? null;

    // 4. 评估追加落表（补强 2：每次 decide 一行，绝不覆盖——
    //    L4 要看的"同一念头 2→3→4 越来越想说"的历史，覆盖式写法给不了）
    const dp = this._timeFactor(thought?.createdAt ?? new Date(this.now()).toISOString(), this.now());
    const finalScore = r.baseMotivation * dp;
    this._evalStore(qq)?.append({
      thoughtId: thought?.id ?? null,
      tickId,
      motivation: r.baseMotivation,
      dp,
      finalScore,
    });

    this._observe(qq, {
      phase: 'decide',
      ok: true,
      reason: null,
      channel,
      shouldSpeak: r.shouldSpeak,
      baseMotivation: r.baseMotivation,
      internalActivity: r.internalActivity,
      userStateGuess: r.userStateGuess, // 仅记录不外发
      message: r.message, // 仅记录不外发（journal 的"想开口"行用）
      voice: r.voice, // 仅记录不外发（v2：情绪名，投递前经 _pickVoice 预检）
      careMode: um?.careMode ?? false,
      thoughtId: thought?.id ?? null,
    });

    if (!r.shouldSpeak) {
      this.log(
        `[proactive] chose silence user=${qq} motivation=${r.baseMotivation} ` +
          `activity=${JSON.stringify(r.internalActivity)}`
      );
      return;
    }

    // 5. nextWakeHint（补强 3：L3 恒 null，此分支永假；L4 启用动态心跳时
    //    内核直接表达"再想想"，调度层零改动）
    if (typeof r.nextWakeHint === 'number' && r.nextWakeHint > 0) {
      this.log(`[proactive] nextWakeHint user=${qq} in=${r.nextWakeHint}ms`);
      this._arm(st, r.nextWakeHint, { jitterMs: 0 });
      return;
    }

    // 5.5 表情占位解析（二次注入，设计见 docs/proactive-media-private.md §2.6）：
    //     decide 之后、四道闸之前——二跳的 ~20s 天然落进四道闸②「用户回归」的
    //     decideStartedAt 窗口，主人二跳期间回来照样拦截（更保守）。
    //     二跳直接打 runner.run（active session），exempt:false——额度/熔断天然
    //     计入；机制本体与被动链路同一套（infra/sticker-query.mjs）。
    const inj = await resolveStickerQuery({
      stickers: this.stickers,
      runner: this.runner,
      sessionKey: sessionKey(qq, 'active'),
      userId: qq,
      isMaster: true,
      exempt: false,
      text: r.message,
      extract: extractDecisionMessage, // 二跳原文取 JSON.message；容忍纯文本；取不到 → null 按 failed
      formatHint: '（这次也只输出 JSON，把 message 换成选好表情的那句。）',
      meta: `active sticker-query user=${qq}`,
      log: (m) => this.log(m),
    });
    if (inj.status === 'injected') r.message = inj.text;
    // failed / stripped / 仍写 ?：残留占位由第 7 步 _pruneStickerTokens 剥掉。
    // heartbeat decide 段记的是原始 message（可带 ?，便于回放），send 段记最终文本。

    // 6. 四道闸（B4）：二次探针 / 用户回归 / 净化 / 红线自检。
    //    拦截不算失败（不累加 consecutiveFailures），只落 heartbeat
    const gatesCfg = this.cfg.gates || {};
    const g = gatesCheck({
      st,
      feature: this.state,
      decision: r,
      decideStartedAt,
      now: this.now(),
      probeOpts: probeOptsFromConfig(this.cfg, { circuitOpen: this.circuitOpen() }),
      maxChars: this.cfg.kernel?.maxChars ?? this.cfg.limits?.maxChars ?? 60,
      redlineMaxQuestions: gatesCfg.redlineMaxQuestions ?? 1,
      redlineRepeatThreshold: gatesCfg.redlineRepeatThreshold ?? 0.6,
      recentProactiveTexts: st.recentProactiveTexts || [],
    });
    if (!g.ok) {
      this.log(`[proactive] gate blocked user=${qq} channel=${channel} gate=${g.gate} reason=${g.reason}`);
      this._observe(qq, { phase: 'gate', ok: false, gate: g.gate, reason: g.reason, channel });
      return;
    }
    this.log(`[proactive] gate ok user=${qq} channel=${channel} text=${JSON.stringify(g.text)}`);

    // 7. 投递（文本此时 = JSON message 过四道闸净化后的结果）
    const text = g.text;
    // v2：渠道化 hit（private 无 at 段、targetId 是 QQ；带 sessionKey 供 errorMemory 落键）
    const hit = {
      kind: channel === 'private' ? 'private' : 'group',
      scope: channel === 'private' ? 'private' : 'group',
      groupId: channel === 'private' ? null : this.groupId,
      targetId: channel === 'private' ? qq : this.groupId,
      userId: qq,
      messageId: null,
      senderName: this.displayName,
      isMaster: true,
      sessionKey: sessionKey(qq, 'active'),
    };

    // 7a. dryRun（B7）：全链路照常（装配/决策/四道闸/落表），只不外发。
    //     状态不翻篇——演练不算真说过，pending/计数都留给真实发送；语音也不发
    if (this.cfg.dryRun?.enabled === true) {
      this.log(`[proactive] dryRun user=${qq} channel=${channel} would-send=${JSON.stringify(text)}`);
      await this._observe(qq, { phase: 'send', ok: true, reason: null, text, channel, dryRun: true });
      return;
    }


    // 7c. 真发：剥未命中表情 token + 语音情绪预检 → Deliverer 多媒体投递
    //     （不传 deliverer 时走 _sendFallback 手搓 segments，测试/旧接线兜底）
    const body = this._pruneStickerTokens(text);
    const voice = this._pickVoice(r.voice);
    const result = this.deliverer
      ? await this.deliverer.deliverStructured(hit, { at: channel === 'group', body, voice })
      : await this._sendFallback(hit, channel, body);
    if (!result.ok) {
      await this._onSendFailure(st, channel, result.reason);
      return;
    }

    st.lastProactiveAt = this.now();
    st.lastProactiveText = text;
    st.lastProactiveChannel = channel;
    st.recentProactiveTexts = [...(st.recentProactiveTexts || []), text].slice(-3); // 近 3 条（④a 比对用）
    st.proactiveToday += 1;
    st.pendingProactive = true;
    st.consecutiveFailures = 0;
    void this._saveUser(st);
    // 观测双写：send 段（heartbeat + journal"说出口"行）；append 即落库
    await this._observe(qq, { phase: 'send', ok: true, reason: null, text, channel });
    // 念头流转 ②（v2.4 步 6 / §7.3 v2.5）：只标 decide 回报的真用上的条目——
    // 不批量标素材段（没说的条目不该被压 24h）；未回报 → 一个不标（宁可漏抑制）。
    const markedThoughts = tStore?.markMentioned(r.usedThoughtIds) ?? [];
    this.log(
      `[proactive] sent user=${qq} channel=${channel} today=${st.proactiveToday} len=${text.length} ` +
        `mentioned=${JSON.stringify(markedThoughts)} text=${JSON.stringify(text)}`
    );
  }

  /**
   * 兜底投递（测试/旧接线：不传 deliverer 时）。手搓 segments：
   * group → [at, ' text']（v1 形状，既有 e2e 断言不动）；private → 纯 text 段
   * （OneBot 里 at 段在私聊非法）。
   */
  async _sendFallback(hit, channel, body) {
    const segments =
      channel === 'private'
        ? [{ type: 'text', data: { text: body } }]
        : [
            { type: 'at', data: { qq: hit.userId } },
            { type: 'text', data: { text: ` ${body}` } },
          ];
    try {
      await this.sendMsg(hit, segments);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  /**
   * 语音情绪预检（v2）：全局 voice.enabled + 情绪名在 voice.emotions 里
   * → 用；否则返回 null + 一行日志（未知情绪静默跳过——与被动"发一条语音
   * 坏掉啦"的差异是有意的：主动消息 ≤3 条/天，不值得为一条坏语音再多发一句）。
   * voice 实例取自被动链路的 deliverer（同一实例，emotions 表同源，不会分叉）；
   * deliverer 缺失（测试/旧接线）→ 无语音，天然安全。
   */
  _pickVoice(raw) {
    const voice = this.deliverer?.voice;
    if (!voice?.enabled) return null;
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) return null;
    const emotions = voice.emotions || {};
    if (!Object.prototype.hasOwnProperty.call(emotions, name)) {
      this.log(`[proactive] voice skipped: unknown emotion=${JSON.stringify(name)} (silent)`);
      return null;
    }
    return name;
  }

  /**
   * 剥掉未命中的表情 token + 截到 stickers.maxPerMessage（v2）。
   * 主动消息与被动 miss 的差异是有意的：被动留字面 + 记 errorMemory（有下一轮
   * agent 调用来感知）；主动没有感知回路且每条都精心措辞，字面 [表情:?]
   * 是明显的故障观感——直接剥掉，每个 miss 记一行日志。
   * 与 resolveStickerQuery 分工：它处理"没选名字"的 [表情:?] 占位符（二跳
   * 重挑），这里处理"挑的名字索引里没有"的 miss，以及二跳 failed/stripped
   * 后的残留占位符——两件事互补（接入设计见 docs/proactive-media-private.md §2.6）。
   */
  _pruneStickerTokens(text) {
    const raw = String(text ?? '');
    const stickers = this.stickers;
    if (!stickers?.map || stickers.map.size === 0) return raw;

    let kept = 0;
    const out = raw.replace(new RegExp(TOKEN_PATTERN.source, 'g'), (token) => {
      const name = token.slice(4, -1); // [表情:X] → X
      if (kept < stickers.maxPerMessage && stickers.map.has(name)) {
        kept++;
        return token;
      }
      this.log(`[stickers] miss token=${name} (pruned)`);
      return '';
    });
    return out
      .replace(/[ \t]+\n/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  /**
   * L4 时间因子（补强 4：显式拍板选 A——L3 恒 1.0，不生效）。
   * 计算链路在 B3 就存在，只是 createdAt 传本轮 tick 时间、因子恒 1；
   * L4 切换只改两处：createdAt 改读 thoughts.createdAt、
   * lambda.age 设 1.10（收在 config kernel._l4_reserved.ageActive）。
   * 限幅 ≤3：压 3 天的念头不许无条件盖过一切（照搬论文会踩的坑）。
   */
  _timeFactor(createdAtIso, nowMs) {
    const lambda = this.cfg.kernel?.lambda || {};
    const age = lambda.age ?? 1.0; // L3 恒 1.0
    const hours = Math.max(0, (nowMs - Date.parse(createdAtIso)) / 3600000);
    const raw = Math.pow(age, hours);
    return Math.round(Math.min(raw, 3) * 100) / 100;
  }

  // ───────────────────────── 失败与告警 ─────────────────────────

  async _onSendFailure(st, channel, reason) {
    const qq = st.qq;
    st.consecutiveFailures += 1;
    const threshold = this.cfg.circuit?.alertThreshold ?? 3;
    // 渠道化文案（v2）：不再写死 send_group_msg / group X
    const action = channel === 'private' ? 'send_private_msg' : 'send_group_msg';
    const target = channel === 'private' ? `user ${qq}` : `group ${this.groupId}`;
    this.log(
      `***ERROR [proactive] ${action} failed for ${target} ` +
        `reason=${reason} failures=${st.consecutiveFailures}`
    );

    if (st.consecutiveFailures >= threshold) {
      const record = {
        ts: new Date().toISOString(),
        gid: this.groupId,
        qq,
        channel: channel === 'private' ? 'private' : 'group',
        reason,
        failuresSoFar: st.consecutiveFailures,
        action: 'auto-disabled',
      };
      try {
        await this.alerts.appendLine(record);
      } catch (e) {
        this.log(`***ERROR [proactive] alert log write failed: ${e.message}`);
      }
      this.state.disabled = true;
      this.state.disabledAt = record.ts;
      this.state.disabledReason = `${st.consecutiveFailures} consecutive send failures (user ${qq})`;
      this.stop();
      this.log(
        `[ALERT] proactive: ${st.consecutiveFailures} consecutive failures for user ${qq}, ` +
          `feature auto-disabled (需人工把 data/proactive/global.json 的 disabled 改回 false)`
      );
    }
    await this._saveUser(st);
    if (this.state.disabled) await this._saveGlobal();
  }

  // ───────────────────────── 状态与工具 ─────────────────────────

  _st(qq) {
    const key = String(qq);
    if (!this.state.users[key]) this.state.users[key] = reviveUser(null, key);
    return this.state.users[key];
  }

  /** 某用户的 DocHandle（惰性创建，写 state.json）。 */
  _userStore(qq) {
    const key = String(qq);
    let store = this._userStores.get(key);
    if (!store) {
      store = docHandle({ doc: this.storage.doc, name: `proactive/users/${key}/state.json`, log: this.log });
      this._userStores.set(key, store);
    }
    return store;
  }

  /** 保存单个用户状态（串行链在 JsonStore 内，并发安全）。 */
  _saveUser(st) {
    return this._userStore(st.qq).write(st);
  }

  /** 保存全局禁用态（global.json）。 */
  _saveGlobal() {
    const { disabled, disabledAt, disabledReason } = this.state;
    return this._globalStore.write({ disabled, disabledAt, disabledReason });
  }

  _rollDay(st) {
    const today = DAY_KEY();
    if (st.proactiveDay !== today) {
      st.proactiveDay = today;
      st.proactiveToday = 0;
    }
  }

  _inActiveHours() {
    const { start, end } = this.cfg.limits?.activeHours || { start: 7, end: 23 };
    // 走注入时钟（this.now），别用真实时钟——否则测试/演练无法定住时段
    const hour = new Date(this.now()).getHours();
    if (start === end) return true;
    return start < end ? hour >= start && hour < end : hour >= start || hour < end;
  }
}

/**
 * 把一条被动消息压成 30 字以内的话题引子：去换行、压空白、按字符截断。
 * 截断不加省略号——引子里出现"…"反而像系统拼的。
 */
export function briefText(text, max = 30) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return Array.from(flat).slice(0, max).join('');
}
