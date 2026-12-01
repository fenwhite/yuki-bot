import { pathToFileURL } from 'node:url';
import { parseReply, buildMessages } from '../define/reply-protocol.mjs';
import { TOKEN_PATTERN } from '../infra/stickers/stickers.mjs';
import { normalizeVoiceError, normalizeStickerError, normalizeDeliverError, normalizeEmptyReplyError } from '../define/error.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 执行层（后半）：把模型输出的文本投递成 OneBot 消息。
 *
 * 从 router 抽出，因为投递策略（回复协议、分段、表情包、语音、重试、
 * 段间间隔）是一套独立的规则；router 只负责"什么时候发"。
 *
 * 两条投递路径：
 *   deliver(hit, text)         正常回复：解析控制行 → 拆段 → 表情包 → 多条发送 → 语音补发
 *   sendText(hit, text)        系统话术：一条纯文本（额度提示 / 空 @ 兜底 / 错误回复）
 *   deliverStructured(hit, …)  主动消息：正文已过四道闸净化，直接拆段/表情/at 合并 + 语音补发
 *                              （不走 parseReply——控制行解析与 errorReply 兜底对主动消息
 *                               都是错误的降级，主动链路永不发静态兜底文案）
 */
export class Deliverer {
  /**
   * 投递策略配置显式传入（不再持整个 app config）：
   *   replyProtocol      控制行解析（parseReply）
   *   errorReply         空正文/发送失败的兜底文案
   *   voiceErrorReply    语音合成失败的兜底文案（空 → '语音坏掉啦'）
   *   segmentDelayMinMs/MaxMs  段间间隔 [min, max] 毫秒（可配 0 = 连发）
   *   maxReplySegments   最多拆几段
   *   maxReplyChars      每段最多多少字
   * @param {{replyProtocol?:object, errorReply?:string, voiceErrorReply?:string,
   *          segmentDelayMinMs?:number, segmentDelayMaxMs?:number,
   *          maxReplySegments?:number, maxReplyChars?:number,
   *          sendMsg:Function, stickers?:object, voice?:object,
   *          outbox?:object, errorMemory?:object, log?:Function}} opts
   */
  constructor({
    replyProtocol,
    errorReply,
    voiceErrorReply,
    segmentDelayMinMs,
    segmentDelayMaxMs,
    maxReplySegments,
    maxReplyChars,
    sendMsg,
    stickers,
    voice,
    outbox,
    errorMemory,
    log,
  }) {
    this.replyProtocol = replyProtocol || {};
    this.errorReply = errorReply ?? '脑子卡住了，稍后再试。';
    this.voiceErrorReply = voiceErrorReply || '';
    this.segmentDelayMinMs = Number(segmentDelayMinMs) >= 0 ? Number(segmentDelayMinMs) : 600;
    this.segmentDelayMaxMs = Number(segmentDelayMaxMs) >= 0 ? Number(segmentDelayMaxMs) : 1200;
    this.maxReplySegments = Number(maxReplySegments) > 0 ? Number(maxReplySegments) : 3;
    this.maxReplyChars = Number(maxReplyChars) > 0 ? Number(maxReplyChars) : 1500;
    this.sendMsg = sendMsg;
    this.stickers = stickers || null;
    this.voice = voice || null;
    this.outbox = outbox || null;
    this.errorMemory = errorMemory || null;
    this.log = log || console.log;
  }

  /**
   * 发一条纯文本。失败只记日志——调用方都是收尾路径，没有更上层的兜底。
   * @param {object} hit
   * @param {string} text
   * @param {string} [label] 日志里的来源标记
   */
  async sendText(hit, text, label = 'reply') {
    try {
      await this.sendMsg(hit, [{ type: 'text', data: { text } }]);
    } catch (e) {
      this.log(`[Deliverer] ${label} send failed: ${e.message}`);
    }
  }

  /**
   * 正常回复投递。
   * @param {object} hit
   * @param {string} text 模型输出的原文（含控制行）
   * @returns {Promise<{directives:Array<{name:string,arg?:string}>, body:string, unknown:string[]}>}
   *   解析结果（plan）——调用方（router）拿它做 note 采集等后处理
   */
  async deliver(hit, text) {
    const plan = parseReply(text, this.replyProtocol || {});
    if (plan.unknown.length > 0) {
      this.log(`[Deliverer] unknown reply directive(s): ${plan.unknown.join(',')}`);
    }
    if (!plan.body) {
      this.log('[Deliverer] empty body after parsing reply protocol');
      // G4a：模型只吐了控制行 / 空正文——能改进（吐点正文），记一条让下轮感知（error-handling §4.2"能改进"支）
      this.errorMemory?.note(hit.sessionKey, normalizeEmptyReplyError());
      await this.sendText(hit, this.errorReply, 'errorReply');
      return plan;
    }

    this.log(
      `[Deliverer] delivering kind=${hit.kind} user=${hit.userId} merged=${hit.count || 1} ` +
        `bodyLen=${plan.body.length}`
    );

    // 1. 文字先发（分段 + 表情包替换 + 控制行拼装）
    await this._sendTextMessages(hit, plan);

    // 2. 语音异步补发（失败静默，文字已经发出去了）
    this._submitVoice(hit, plan);

    return plan;
  }

  /**
   * 主动消息投递（proactive）：调用方已备好正文与语音情绪，
   * 不再解析控制行——直接复用被动的拆段/表情/at 合并/双 attempt 重试。
   * @param {object} hit 主动 hit（kind: 'group' | 'private'，带 sessionKey）
   * @param {{at?:boolean, body:string, voice?:string|null}} opts
   * @returns {Promise<{ok:boolean, reason?:string}>} ok=false 时 proactive 记连续失败
   */
  async deliverStructured(hit, { at = false, body, voice = null }) {
    const text = String(body ?? '').trim();
    if (!text) {
      this.log('[Deliverer] deliverStructured: empty body, nothing sent');
      return { ok: false, reason: 'empty-body' };
    }

    const plan = { directives: at ? [{ name: 'at' }] : [], body: text };
    this.log(
      `[Deliverer] delivering structured kind=${hit.kind} user=${hit.userId} ` +
        `at=${at} bodyLen=${text.length} voice=${voice || '-'}`
    );

    // 1. 文字（与被动同一套：拆段 → stickers 渲染 → buildMessages 合 at 段 → 双 attempt）
    const r = await this._sendTextMessages(hit, plan);

    // 2. 语音异步补发（文字已发出；失败静默）
    if (voice) this._submitVoiceTask(hit, text, voice);

    return r;
  }

  /**
   * 文字发送：拆段 → 表情包替换 → 控制行合并 → 逐段发送（段间随机间隔）。
   * @returns {Promise<{ok:boolean, failed:number}>} 被动路径忽略返回值（行为零变化）；
   *   deliverStructured 拿它做 proactive 的失败计数（最终失败才 ok=false）
   */
  async _sendTextMessages(hit, plan) {
    // 分段发送：先拆段，再逐段替换表情包，最后合并控制行
    const segments = this._buildSegments(plan.body);
    const withStickers = this.stickers
      ? segments.map((segs) =>
          segs.flatMap((seg) => (seg.type === 'text' ? this.stickers.render(seg.data.text) : [seg]))
        )
      : segments;
    // 表情包未命中 / 超 maxPerMessage 会原样留 [表情:X] 文本：扫一遍记下来，
    // 让下次 agent 调用感知"你上次写的表情包没发出去"。无条件打日志（不依赖 errorMemory）。
    if (this.stickers) {
      for (const segs of withStickers) {
        for (const seg of segs) {
          if (seg.type !== 'text' || !seg.data?.text) continue;
          const matches = seg.data.text.match(TOKEN_PATTERN);
          if (!matches) continue;
          for (const raw of matches) {
            const name = raw.slice(4, -1); // [表情:X] → X
            this.log(`[stickers] miss token=${name}`);
            this.errorMemory?.note(hit.sessionKey, normalizeStickerError(name));
          }
        }
      }
    }
    const messages = buildMessages(hit, plan, withStickers);
    let lastError = null;
    let failed = 0;
    for (let i = 0; i < messages.length; i++) {
      let ok = false;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          await this.sendMsg(hit, messages[i]);
          ok = true;
        } catch (e) {
          lastError = e;
          this.log(`[Deliverer] message ${i} send failed (attempt ${attempt + 1}): ${e.message}`);
        }
      }
      if (!ok) failed += 1;
      if (i < messages.length - 1) {
        const lo = this.segmentDelayMinMs;
        const hi = this.segmentDelayMaxMs;
        const delay = lo + Math.floor(Math.random() * (hi - lo + 1));
        await sleep(delay);
      }
    }
    // G3：整条回复全败 → 用户什么都没看到，LLM 还以为回过了——记一条让下轮感知
    // （error-handling §3.1 三问；§4.2 决策树：服务异常 → 无专门文案 → LLM 能改进 → 记）。
    // 部分段失败不记：主体已送达，LLM 无明确改进动作（§4.2"否"支）；单段失败已有日志。
    if (messages.length > 0 && failed === messages.length) {
      this.log(`[Deliverer] reply fully undelivered: ${failed}/${messages.length} segment(s) failed`);
      this.errorMemory?.note(hit.sessionKey, normalizeDeliverError(lastError?.message ?? 'send failed'));
    }
    return { ok: failed === 0, failed };
  }

  /**
   * 语音任务入队（outbox 串行执行，不阻塞文字路径）。
   * voice 未启用 / 无 outbox / 队列满 → 只发文字。
   */
  _submitVoice(hit, plan) {
    const directive = plan.directives.find((d) => d.name === 'voice');
    if (!directive) return;
    this._submitVoiceTask(hit, plan.body, directive.arg);
  }

  /**
   * 语音任务入队的公共部分（被动控制行 / 主动结构化共用）。
   * 跳过控制行解析——调用方直接给正文与情绪。
   */
  _submitVoiceTask(hit, body, emotion) {
    if (!this.voice?.enabled) return;
    if (!this.outbox) {
      this.log('[voice] outbox not configured, voice skipped (text already sent)');
      return;
    }
    const submitted = this.outbox.submit({
      label: `voice:${hit.messageId ?? hit.userId}`,
      task: () => this._sendVoice(hit, body, emotion),
      onError: (e) => this.log(`[voice] job failed: ${e.message}`),
    });
    if (!submitted.ok) {
      this.log('[voice] outbox queue full, voice skipped (text already sent)');
    }
  }

  /**
   * 语音发送：限频检查 → 合成 → record 段发出。
   * 任何一步失败都只记日志——语音是增强，文字已经先发出了。
   */
  async _sendVoice(hit, body, emotion) {
    const scope = {
      kind: hit.kind === 'private' ? 'private' : 'group',
      id: hit.kind === 'private' ? hit.userId : hit.groupId,
    };

    const rate = this.voice.canSend(scope);
    if (!rate.ok) {
      this.log(`[voice] rate limit (${rate.reason}) scope=${scope.kind}:${scope.id}, text only`);
      return;
    }

    // 表情包 token 不朗读；否则 TTS 会把 "[表情:饿了]" 当正文念出来
    const spoken = String(body ?? '')
      .replace(/\[表情:[^\]]+\]/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .trim();

    // 正文纯表情 + voice 指令时，剥完 token 朗读文本为空：静默跳过。
    // 不能往下走——synth('') 返回 empty 会触发「语音坏掉啦」，而消息本身
    // 没有任何问题（图已经发出去了），再跟一条错误文案是误报。
    if (!spoken) {
      this.log('[voice] skip: empty text after stripping sticker tokens');
      return;
    }

    const r = await this.voice.synth(spoken, emotion);
    if (!r.ok) {
      this.log(`[voice] skip: ${r.reason}`);
      this.errorMemory?.note(hit.sessionKey, normalizeVoiceError(r.reason));
      const text = this.voiceErrorReply || '语音坏掉啦';
      await this.sendText(hit, text, 'voice error');
      return;
    }

    this.voice.noteSent(scope);
    try {
      await this.sendMsg(hit, [{ type: 'record', data: { file: pathToFileURL(r.file).href } }]);
    } catch (e) {
      this.log(`[voice] record send failed: ${e.message}`);
    }
  }

  /**
   * 把 final.text 切成多段发送。
   * final.text 里的 \n 是 agent 主动分条的标记（人格：分成几条短消息发）。
   */
  _buildSegments(text) {
    // 去掉 markdown 围栏 ```...```
    let t = text.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '');
    // 去掉行首 #
    t = t.replace(/^#+\s*/gm, '');
    // 按 \n 切，trim，过滤空段
    const parts = t.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
    if (parts.length === 0) {
      return [[{ type: 'text', data: { text: this.errorReply } }]];
    }
    const max = this.maxReplySegments;
    const out = parts.slice(0, max);
    // 超出段数：最后一段截断 + 省略号
    if (parts.length > max) {
      out[max - 1] = out[max - 1].slice(0, this.maxReplyChars - 1) + '…';
    }
    // 每段截断到 maxReplyChars
    const truncated = out.map((s) => s.slice(0, this.maxReplyChars));
    return truncated.map((s) => [{ type: 'text', data: { text: s } }]);
  }
}
