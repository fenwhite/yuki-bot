import { SeenStore, InboundGuard } from '../utils/guard.mjs';
import { SerialQueue } from '../middleware/queue.mjs';
import { MergeWindow } from '../middleware/merge-window.mjs';
import { Semaphore } from '../middleware/semaphore.mjs';
import { AgentRunner } from '../infra/agent-runner.mjs';
import { Deliverer } from './deliver.mjs';
import { ErrorMemory } from './error-memory.mjs';
import { summarizeEvent, resolveReplies, buildTaskText, visionLimits } from '../define/message.mjs';
import { normalizeAgentError, normalizeVisionError, buildErrorNotice } from '../define/error.mjs';
import { resolveStickerQuery } from '../infra/stickers/sticker-query.mjs';

/**
 * 给 agent 的「没看到几张图」上下文行。
 *
 * 计数来源有三类：图太大被段解析排掉 / 本轮超过 maxImages 被截 / 加载或推理失败。
 * 三者对 LLM 都**不可行动**（它不能压图、不能改上限、不能重拉），它只需要知道
 * 「还有 N 张没看到，别当成看见了」，所以合成一个计数、一行文案。
 *
 * 不进 config：单个 {N}、无按场景调优需求（同类 fallbackHint 有 {N} 且需按
 * errorPolicy 分流，故进 config）。这是规则「降级文案 SHOULD 进 config」的偏离，理由在此。
 */
const MISS_HINT = '（另有 {N} 张图片没看到）';

/**
 * 路由协调器。
 *
 * 这里只做"串起来"和"编排"，具体四件事都在各自模块里：
 *
 *   guard.mjs          准入判定 + 去重          （要不要回）
 *   message.mjs        纯解析                   （这条消息是什么）
 *   queue.mjs          合并窗口 / 串行 / 并发    （什么时候轮到它）
 *   agent-runner.mjs   调 DSH + 额度 + 熔断      （模型怎么跑）
 *   deliver.mjs        回复协议 / 分段 / 语音    （怎么发出去）
 *
 * 一次入站消息经过的路径：
 *   handleEvent → guard.check → seen.mark → resolveReplies → merge.push
 *     → [窗口结束] _onMerged → queue.run → _process
 *       → 额度/熔断/图片/视觉 → runner.run → deliver.deliver
 *
 * 保留的对外接口（测试与 index 依赖）：
 *   handleEvent(event)、shouldReply(event, selfId)、loadSeen()、seen、
 *   _deliver(hit, result)、isBusy()
 */
export class Router {
  constructor({
    config,
    dataDir,
    storage,
    sessions,
    usage,
    perms,
    callDsh,
    sendMsg,
    getMsg,
    sanitize,
    vision,
    voice,
    outbox,
    stickers,
    log,
    runner,
    onPassiveReply,
    recentProactive,
    memorySegment,
    onNote,
    onRecent,
    memory,
    thoughtAudit,
  }) {
    this.config = config;
    this.log = log || console.log;
    this.sessions = sessions;
    this.usage = usage || null;
    this.perms = perms || null;
    this.getMsg = getMsg || null;
    this.sendMsg = sendMsg;
    this.vision = vision || null;
    this._voice = voice || null;
    this._stickers = stickers || null;
    this.outbox = outbox || null;

    // 主动会话的钩子（未配置时为 null，被动链路完全不受影响）
    this.onPassiveReply = onPassiveReply || null; // 成功回复后通知 proactive 记 lastInteractionAt
    this.recentProactive = recentProactive || null; // 被动回复时补一句"你刚主动说过什么"
    this.onNote = onNote || null; // note 指令 → 念头采集（B1；失败只 log 不挡回复）
    this.onRecent = onRecent || null; // 群聊原文 → recent 环形缓冲（B1）
    this.memorySegment = memorySegment || null; // 被动回复前检索记忆段（thought.md §7.4；失败/无命中返回 ''）

    // 记忆层（未配置 / enabled=false 时传 null，三个钩子全部短路）
    this.memory = memory || null;

    // thought 命中审计（被动输入命中语义记忆时，由 _deliver 拼 LLM 输出落盘）
    this.thoughtAudit = thoughtAudit || null;

    this.limits = visionLimits(config);

    this.seenStore = new SeenStore(
      { doc: storage.doc, name: 'seen.json' },
      { size: config.seenSize ?? 1000, log: this.log },
    );
    this.guard = new InboundGuard({
      config,
      perms: this.perms,
      sanitize: sanitize || null,
      seen: this.seenStore,
      log: this.log,
      limits: this.limits,
    });
    this.merge = new MergeWindow({
      config,
      sanitize: sanitize || null,
      log: this.log,
      onReady: (hit) => this._onMerged(hit),
    });
    this.queue = new SerialQueue({ log: this.log });
    this.sem = new Semaphore({ max: config.maxConcurrency ?? 2 });

    this.runner =
      runner ||
      new AgentRunner({ config, sessions, usage: this.usage, callDsh, log: this.log });
    this.errors = new ErrorMemory({ ...(config.errorMemory || {}), log: this.log });
    this.deliverer = new Deliverer({
      // 投递策略显式投影（Deliverer 不持整个 app config）
      replyProtocol: config.replyProtocol,
      errorReply: config.errorReply,
      voiceErrorReply: config.voice?.errorReply,
      segmentDelayMinMs: config.segmentDelayMinMs,
      segmentDelayMaxMs: config.segmentDelayMaxMs,
      maxReplySegments: config.maxReplySegments,
      maxReplyChars: config.maxReplyChars,
      sendMsg,
      stickers: this._stickers,
      voice: this._voice,
      outbox: this.outbox,
      errorMemory: this.errors,
      log: this.log,
    });
  }

  /** 启动时加载去重记录（文件缺失/损坏时静默降级为空），返回 this 便于链式调用。 */
  async loadSeen() {
    await this.seenStore.load();
    return this;
  }

  /** 已处理的 message_id 列表（只读用途，index 启动日志会打印条数）。 */
  get seen() {
    return this.seenStore.ids;
  }

  /**
   * 消息入口：入口日志 → 校验 → 去重 → 展开引用 → 进入合并窗口。
   * @param {object} event OneBot 11 消息事件
   */
  async handleEvent(event) {
    // 入口日志：消息一到就打，此时还没做任何判定
    this.log(`[router] inbound ${summarizeEvent(event)}`);

    const { hit, reason } = await this.shouldReply(event, event.self_id);

    if (!hit) {
      this.log(
        `[router] reject reason=${reason} ` +
          `mt=${event?.message_type ?? '-'} gid=${event?.group_id ?? '-'} ` +
          `uid=${event?.user_id ?? '-'} mid=${event?.message_id ?? '-'}`
      );
      return;
    }

    // 兜底：shouldReply 的 duplicate 已拦，这里防并发竞态（查+写同一个同步块）
    if (!this.seenStore.mark(hit.messageId)) return;

    // 展开 reply 段（accept 之后才调 API，避免对不回复的消息浪费请求）
    await resolveReplies(hit, { getMsg: this.getMsg, log: this.log, limits: this.limits });

    this.log(
      `[router] accept kind=${hit.kind} gid=${hit.groupId ?? '-'} uid=${hit.userId} ` +
        `mid=${hit.messageId} atSelf=${hit.atSelf} images=${hit.totalImages} ` +
        `rejected=${hit.rejectedImages} replied=${hit.replied?.length || 0} ` +
        `textLen=${(hit.text || '').length}`
    );

    // 表情包收集不在这里：v4 起它是与 Router 平级的第二个事件消费者
    // （挂 accept 之后会被 guard 的 not-at-self 砍掉绝大部分斗图，且同一条
    // @bot 带图消息会被喂两次、污染 prefilter 的复用计数）。接线见 index.mjs。
    this.merge.push(hit);
  }

  /**
   * 纯判定，不写状态（shouldReply 保持给测试用的语义）。
   * @returns {Promise<{hit: object|null, reason: string|null}>}
   */
  async shouldReply(event, selfId) {
    return this.guard.check(event, selfId);
  }

  /** 合并窗口结束：空消息兜底，否则进会话串行队列。 */
  _onMerged(merged) {
    if (!merged.text && merged.images?.length === 0 && merged.replied.length === 0) {
      // 全是纯 @ / 空消息（无文本、无图、无引用）
      // G4b：emptyAtReply 这个降级发送动作此前无 router 侧日志落点；不 note（无 agent 调用，LLM 无可改进）。
      this.log('[router] empty at-only message, sending emptyAtReply');
      this.deliverer.sendText(merged, this.config.emptyAtReply, 'emptyAtReply');
      return;
    }
    this.queue.run(merged.sessionKey, () => this._process(merged));
  }

  /** 额度豁免账号：拥有 exempt 权限（含 "*"）的用户。 */
  _isLimitExempt(userId) {
    return this.perms ? this.perms.has(userId, 'exempt') : false;
  }

  async _process(hit) {
    // 熔断期直接丢弃，不发任何东西
    if (this.runner.isCircuitOpen()) {
      this.log('***ERROR [router] circuit open, dropping task');
      return;
    }

    // token 额度检查：豁免账号跳过检查，也不累计统计
    const exempt = this._isLimitExempt(hit.userId);
    const limit = this.runner.checkQuota(hit.userId, exempt);
    if (limit) {
      const reply = limit === 'user' ? this.config.perUserLimitReply : this.config.limitReply;
      this.log(
        `[router] token limit hit (${limit}) user=${hit.userId} ` +
          `dayTotal=${this.usage.total} userUsed=${this.usage.usedBy(hit.userId)}`
      );
      await this.deliverer.sendText(hit, reply, 'limit reply');
      return;
    }

    // 所有图片都被大小预判拒绝：直接给提示，不进入视觉/模型
    // （只针对主消息；引用里的图是否超限由 resolveReplies 单独处理）
    if (hit.totalImages > 0 && hit.images.length === 0) {
      const text = this.config.vision?.tooLargeReply ?? '图太大了，压一下再发';
      this.log(`[router] rejected ${hit.totalImages} image(s) by size`);
      await this.deliverer.sendText(hit, text, 'too-large reply');
      return;
    }

    // 带图（含引用图片）+ 异步视觉：先回占位，再交给 outbox
    const quotedImages = (hit.replied || []).flatMap((r) => r.images || []);
    const hasAnyImage = hit.images.length > 0 || quotedImages.length > 0;
    if (this.vision?.enabled && this.vision.useAsync && hasAnyImage && this.outbox) {
      await this._enqueueVision(hit, exempt);
      return;
    }

    await this.sem.acquire();
    try {
      const result = await this._runAgent(hit, await this._taskText(hit), exempt);
      if (!result) return;
      if (result.ok) {
        await this._deliver(hit, result);
      } else {
        // 失败只记录、不重跑：把错误信息交给 ErrorMemory，下次 agent 调用时
        // 拼进输入让 LLM 感知；本次照发降级文案（错误码/详情已由 runner 打日志）。
        // handled=true：_runAgent 内二跳失败时返回，首轮已成功、正文已在手，
        // 失败的只是"补一次表情选择"，LLM 无可改进动作——不重复记。
        if (!result.handled) this.errors.note(hit.sessionKey, normalizeAgentError(result));
        const text = result.code === 'TIMEOUT' ? this.config.timeoutReply : this.config.errorReply;
        await this.deliverer.sendText(hit, text, result.code === 'TIMEOUT' ? 'timeoutReply' : 'errorReply');
      }
    } finally {
      this.sem.release();
    }
  }

  /**
   * 拼给 agent 的输入文本：记忆段 + 正常内容 + （可选）刚才主动开口的衔接提示。
   *
   * 主动会话走独立 session，agent 在被动 session 里不知道它刚找过主人。
   * 主人对主动消息的回复会落到被动 session，不补这一句就会显得失忆。
   *
   * v2：按**上次主动的渠道**措辞（recentFor 带 channel）——修了老问题：
   * 私聊主动后主人回到群里回话，旧实现按当前 hit 渠道判定（仅 group 才补）
   * 接不上记忆；现在全渠道衔接正确，与当前 hit 是群是私无关。
   *
   * v3（thought.md §7.4）：头部拼记忆检索段（memorySegmentForPassive，
   * 内部三档分层：闲聊短输入短路 NONE / 追问改写 / 中长原文检索）。
   * 注入点在 recent 衔接提示之前——记忆是「我对他的了解」，衔接是
   * 「我刚说过什么」，两者独立；无命中 / 未启用 / 异常时为 ''，零改动。
   */
  async _taskText(hit) {
    const base = buildTaskText(hit);

    const memSeg = (await this.memorySegment?.(hit, hit.text)) || '';
    const memHead = memSeg ? `${memSeg}\n\n` : '';

    const recent = this.recentProactive?.(hit.userId);
    if (!recent?.text) return `${memHead}${base}`;
    const minutes = Math.max(0, Math.round(recent.agoMinutes));
    const where = recent.channel === 'private' ? '在私聊里主动找过他' : '在群里主动 @ 过他';
    return `${memHead}（你 ${minutes} 分钟前${where}："${recent.text}"）\n${base}`;
  }

  /**
   * 调一次 DSH（失败已由 runner 计熔断/额度，这里只返回结果）。
   *
   * 失败感知：调用前把该 session 积压的异常 notice 拼在输入头部，让 LLM
   * 知道"上次出过什么事"；调用成功后 drain 清除（失败则继续积压顺延）。
   *
 * 表情包不定项注入（成功后的对话延续，非失败重跑）：
 * 首次返回的文本若含 [表情:?]，说明模型"想用但不知道有啥"——刷新索引、
 * 把当前全部可用 NAME 注入到同一 session 二次询问，让模型重新挑一个。
 * 最多一跳，不递归（二次调用直接打 runner.run，额度/熔断天然计入）；
 * 二次失败时不 note（首轮已成功、正文已在手，失败的只是"补一次表情选择"，
 * LLM 无可改进动作），通过 handled 标记让调用方 else 分支跳过 note。
 * 机制本体在 infra/sticker-query.mjs（被动/主动共用），这里只做结果映射。
   *
   * @returns {Promise<{ok:boolean, code?:string, text?:string, handled?:boolean}>}
   */
  async _runAgent(hit, taskText, exempt) {
    const notice = buildErrorNotice(this.errors.peek(hit.sessionKey));
    const input = notice ? `${notice}\n\n${taskText}` : taskText;
    const result = await this.runner.run({
      sessionKey: hit.sessionKey,
      taskText: input,
      userId: hit.userId,
      exempt,
      isMaster: hit.isMaster,
      meta: `kind=${hit.kind} target=${hit.targetId} user=${hit.userId} merged=${hit.count || 1}`,
    });
    if (!result?.ok) return result; // 首次失败：原样返回，调用方既有兜底
    this.errors.drain(hit.sessionKey); // 首次成功即清（现有行为）

    // 不定项占位：模型写 [表情:?] → 刷新索引、二跳注入可用列表。
    // 被动/主动同一套机制（公共模块，proactive._send 也调它）
    const inj = await resolveStickerQuery({
      stickers: this._stickers,
      runner: this.runner,
      sessionKey: hit.sessionKey,
      userId: hit.userId,
      isMaster: hit.isMaster,
      exempt,
      text: result.text,
      meta: `sticker-query kind=${hit.kind} user=${hit.userId}`,
      log: (m) => this.log(m),
    });
    if (inj.status === 'failed') {
      // 二次失败：只把错误交回调用方照常发降级文案，不 note——首轮已成功、正文已在手，
      // 失败的只是"补一次表情选择"，LLM 无可改进动作（偏离 error-handling §7①）。
      // handled 标记让两个调用方的 else 分支跳过 note。
      return { ...result, ok: false, code: inj.code, handled: true };
    }
    if (inj.status === 'injected') this.errors.drain(hit.sessionKey); // 二次成功也清（池已空，显式语义）
    // none / stripped / injected：text 以注入结果为准（二跳仍写 ? 或不写：原样返回。
    // ? 会进 deliver 的 miss 路径——字面保留 + 简单记一次「表情包缺失（?）」，
    // 与写错名字的体验一致（Q2：不剥离、不放弃功能））
    return { ...result, text: inj.text };
  }

  /** 解析回复协议并发送（保留旧方法名，测试与旧调用方依赖）。 */
  async _deliver(hit, result) {
    const plan = await this.deliverer.deliver(hit, result.text);
    this.onPassiveReply?.(hit);
    // 采集（B1）：note 指令转念头 / 群聊原文进环形缓冲。
    // 都包在 proactive 侧的 try/catch 里——采集是观测，绝不能打挂回复链路。
    this.onNote?.(hit, plan);
    this.onRecent?.(hit);

    // thought 命中审计：被动输入命中语义记忆时，单独写一条审计日志。
    // 召回细节在 memorySegmentForPassive 阶段算完、挂在 hit._thoughtRecall 上，
    // 这里拼上 LLM 输出（result.text）落盘。仅"实际命中"才记（rec.hit）。
    // 失败只 log 不挡回复——与记忆/采集同为观测项口径。
    const rec = hit._thoughtRecall;
    if (rec && rec.hit && this.thoughtAudit) {
      try {
        await this.thoughtAudit.appendLine({
          ts: new Date().toISOString(),
          qq: String(hit.userId),
          kind: hit.kind,
          userInput: rec.userInput,
          llmOutput: result.text,
          rewritten: rec.rewritten,
          rewrittenText: rec.rewrittenText,
          queryText: rec.queryText,
          mode: rec.mode,
          gate: { gated: rec.gated, reason: rec.reason, top: rec.top, margin: rec.margin, z: rec.z },
          hits: rec.hits,
        });
      } catch (e) {
        this.log(`[router] thought audit write failed: ${e.message}`);
      }
    }
  }

  /** 带图消息：先回占位，再交给 outbox。 */
  async _enqueueVision(hit, exempt) {
    const ack = this.config.vision?.ackText;
    if (ack) await this.deliverer.sendText(hit, ack, 'ack');

    const submitted = this.outbox.submit({
      label: `vision:${hit.messageId}`,
      task: () => this._processVisionAsync(hit, exempt),
      onError: async (err) => {
        this.log(`[router] vision job failed: ${err.message}`);
        // G2：视觉 job 超时 / 抛错（主要是 outbox 180s 超时）：该轮 agent 从未返回，
        // 用户只看到 errorReply。按 §7① 与 _process 的 agent TIMEOUT 对齐记一条，
        // 让 LLM 下轮知道"上轮带图处理死了"（否则它会以为回复已送达）。
        this.errors.note(hit.sessionKey, normalizeAgentError({ code: 'TIMEOUT', message: err.message }));
        await this.deliverer.sendText(hit, this.config.errorReply, 'vision errorReply');
      },
    });

    if (!submitted.ok) {
      const text = this.config.outbox?.queueFullReply ?? '排队排满了，等下再发图';
      await this.deliverer.sendText(hit, text, 'queue full reply');
    }
  }

  /**
   * 调 vision.describe，契约上不抛异常；这里包一层 try/catch 兜底——
   * 万一上游破坏契约抛了，也归一成 {ok:false,reason}，照常走提示 + 记录。
   */
  async _describeSafe(images) {
    try {
      return await this.vision.describe(images);
    } catch (e) {
      return { ok: false, reason: `describe threw: ${e.message}` };
    }
  }

  /** 视觉 → 拼 prompt → agent → 发送。主消息与引用图片一并交给 describe。 */
  async _processVisionAsync(hit, exempt) {
    await this.queue.run(hit.sessionKey, async () => {
      const cfg = this.config.vision || {};
      const maxImages = cfg.maxImages ?? 1;

      // 本轮图片合集：主消息（含合并窗口内所有消息）+ 引用。
      // v2: 数量截断只在这里做一次——maxImages 语义是「每轮最多看几张」，
      // 与"窗口内条数"解耦。放在段解析里的话，10 条消息 × 3 张 = 30 次串行
      // Ollama，必破 outbox 180s jobTimeout；而且一条消息自带的几张图还没
      // 进队列就被砍。顺序：主消息优先，其次引用。
      const quotedImages = (hit.replied || []).flatMap((r) => r.images || []);
      const allImages = [...hit.images, ...quotedImages];
      const overLimit = Math.max(0, allImages.length - maxImages);
      const seenImages = overLimit ? allImages.slice(0, maxImages) : allImages;
      // 本轮真实图片总数 = 送进视觉的 + 被体积排掉的 + 被数量截掉的
      const totalCount = seenImages.length + (hit.rejectedImages || 0) + overLimit;

      const desc = await this._describeSafe(seenImages);
      const userLine = buildTaskText(hit);

      if (!desc.ok && (cfg.errorPolicy ?? 'reply') === 'reply') {
        this.log(`[router] vision failed: ${desc.reason}`);
        // too-large 是用户图超限的业务拒绝（已有提示文案），不算服务异常，不记
        if (desc.reason !== 'too-large') {
          this.errors.note(hit.sessionKey, normalizeVisionError(desc.reason));
        }
        const text =
          desc.reason === 'too-large'
            ? cfg.tooLargeReply ?? '图太大了，压一下再发'
            : cfg.failedReply ?? '图没加载出来，重发一次？';
        await this.deliverer.sendText(hit, text, 'vision failure reply');
        return;
      }

      let taskText;
      if (desc.ok) {
        // 三类"没看到"合并计数：图太大 + 本轮超限 + 加载/推理失败。
        // 不记 note——LLM 已经知道有图没看到，且本轮它有内容可回；再记一条
        // 会让下一轮开头出现"图片处理失败"，与本轮正常回复的体感矛盾。
        const missed = totalCount - seenImages.length + (desc.failed || 0);
        taskText = `（对方发来 ${seenImages.length} 张图片，内容如下）\n${desc.text}`;
        if (missed > 0) taskText += `\n${MISS_HINT.replace('{N}', String(missed))}`;
        taskText += `\n\n${userLine}`;
      } else {
        // degrade 策略：视觉没结果，如实告诉 agent 消息里一共有几张图
        const hint = (cfg.fallbackHint ?? '（消息中含 {N} 张图片，你无法看到内容）').replace('{N}', String(totalCount));
        taskText = `${hint}\n\n${userLine}`;
      }

      const result = await this._runAgent(hit, taskText, exempt);
      if (result?.ok) await this._deliver(hit, result);
      else if (result) {
        // G1：与 _process 对齐——视觉路径的 agent 失败也记一条（error-handling §7①）。
        // handled=true（二跳失败）的不重复记——首轮已成功、正文已在手，_runAgent
        // 已自行判定无可改进动作，这里不该再记一条。
        if (!result.handled) this.errors.note(hit.sessionKey, normalizeAgentError(result));
        const text = result.code === 'TIMEOUT' ? this.config.timeoutReply : this.config.errorReply;
        await this.deliverer.sendText(hit, text, 'vision agent errorReply');
      }
    });
  }

  /** 是否有被动任务在跑（主动会话用它避让，避免同一群里上一秒回、下一秒又 @）。 */
  isBusy() {
    return this.sem.active > 0 || this.merge.size > 0 || this.queue.size > 0;
  }

  /** 停止合并窗口计时器（进程退出 / 测试收尾）。 */
  stop() {
    this.merge.stop();
    void this.seenStore.flush?.(); // 去重延迟写的兜底落盘（fire-and-forget）
  }
}