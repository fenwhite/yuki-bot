import { sessionKey } from '../../utils/keys.mjs';
import { normalizeEventType } from '../../memory/event-type.mjs';

/**
 * 决策内核（B3）：SimpleContextKernel——装配器出 prompt，内核调一次 DSH，
 * 把输出收敛成 DecisionResult（JSON 决策协议）。
 *
 * 为什么必须是 JSON 协议而不是"模型文本直发"（被替换的旧行为）：
 * 模型直发会把元对话/寒暄/控制行原样漏进群里——主动消息没有"用户消息"
 * 这个天然边界，任何泄露都是事故。JSON 协议让"想说什么"和"决定说不说"
 * 分离：shouldSpeak=false 时一个字都不外发。
 *
 * 解析失败绝不外发原文：parse_failed → shouldSpeak 恒 false，
 * 只落 heartbeat（LLM 输出永不裸发，实施原则 5）。
 *
 * DecisionResult 字段集 B3 定稿即冻结（L4 换内核时只换实现不变字段）：
 *   ok / internalActivity / shouldSpeak / message / baseMotivation /
 *   userStateGuess / nextWakeHint / raw
 * v2 扩展（多媒体投递）：+ voice（情绪 key，仅类型检查；未知情绪由
 * proactive._pickVoice 预检静默跳过——主动消息 ≤3 条/天，不值得为
 * 一条坏语音再多发一句）。冻结断言同步：test-kernel.mjs / e2e 两处哨兵。
 * v2.4 扩展（记忆系统步 6）：+ usedThoughtIds（模型回报本轮依据的念头 id，
 * 字符串数组；缺失/非法 → 空数组——防重复只标真用上的，§7.3 v2.5）。
 * v2.7 扩展（念头 event_type）：+ eventType（internalActivity 念头的语用功能
 * 标签；宽松校验——有则取、无则 null，入库侧再兜底成 src.heartbeat，§3.2(b)）。
 */

/**
 * 从模型输出里抠出第一个完整 JSON 对象（括号配对 + 字符串感知）。
 * 围栏 / 前后废话都能容忍；字符串里的 } 不会误判结束。
 * @returns {string|null}
 */
export function extractJsonObject(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 二跳原文 → decision.message（表情占位注入专用提取器，§2.6 步骤 3）。
 *
 * 二跳提示要求模型"把 message 换成选好表情的那句"，但它可能照旧输出
 * JSON、也可能直接重说一句纯文本。提取规则：
 *   写了 JSON  → 取 obj.message（取不到 → null，不把 JSON 原文当正文）
 *   没写 JSON  → 容忍纯文本，取第一行非空
 *   全空       → null
 * 返回 null 时调用方按 failed 处理：残留占位由 _pruneStickerTokens 剥掉。
 * @returns {string|null}
 */
export function extractDecisionMessage(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const jsonText = extractJsonObject(text);
  if (!jsonText) {
    return text.split('\n').map((s) => s.trim()).filter(Boolean)[0] || null;
  }
  try {
    const obj = JSON.parse(jsonText);
    if (obj && typeof obj.message === 'string' && obj.message.trim()) {
      return obj.message.trim();
    }
  } catch {
    /* 残缺 JSON：落空 */
  }
  return null;
}

export class SimpleContextKernel {
  /**
   * @param {{runner:object, cfg:object, log?:Function}} opts
   */
  constructor({ runner, cfg, log }) {
    this.runner = runner;
    this.cfg = cfg || {};
    this.log = log || (() => {});
  }

  /**
   * 跑一次决策。
   * @param {{qq:string, prompt:{system:string,user:string}, maxChars?:number,
   *          meta?:string}} input
   * @returns {Promise<DecisionResult>}
   */
  async decide({ qq, prompt, meta = '' }) {
    const taskText = `${prompt.system}\n\n${prompt.user}`;
    const r = await this.runner.run({
      sessionKey: sessionKey(qq, 'active'),
      taskText,
      userId: qq,
      exempt: false,
      isMaster: true,
      meta: meta || `active user=${qq}`,
    });

    if (!r.ok) {
      // 模型侧失败（超时/熔断/额度）：不是 parse 问题，但同样不外发。
      // 失败结果不带 message 字段（与 shouldSpeak 的 message 语义分开）
      return { ok: false, code: r.code || 'agent-failed', raw: '' };
    }

    const raw = String(r.text ?? '');
    const jsonText = extractJsonObject(raw);
    if (!jsonText) {
      return { ok: false, code: 'parse_failed', raw };
    }

    let obj;
    try {
      obj = JSON.parse(jsonText);
    } catch {
      return { ok: false, code: 'parse_failed', raw };
    }

    // 字段校验：宁缺勿错（baseMotivation 越界/非数字按 parse_failed——
    // L4 要拿它当标定数据；shouldSpeak 必须严格布尔，缺了就是没决定）
    if (typeof obj.shouldSpeak !== 'boolean') return { ok: false, code: 'parse_failed', raw };
    const shouldSpeak = obj.shouldSpeak === true;
    const message = typeof obj.message === 'string' ? obj.message.trim() : '';
    if (shouldSpeak && !message) return { ok: false, code: 'parse_failed', raw };
    if (typeof obj.baseMotivation !== 'number'
      || !Number.isInteger(obj.baseMotivation)
      || obj.baseMotivation < 1 || obj.baseMotivation > 5) {
      return { ok: false, code: 'parse_failed', raw };
    }

    // voice（v2 扩展）：只做类型检查（非空字符串 trim 收下），不做情绪名
    // 合法性校验——未知情绪在 proactive 侧预检静默跳过（静默策略见 _pickVoice）
    const voice = typeof obj.voice === 'string' && obj.voice.trim() ? obj.voice.trim() : null;

    // usedThoughtIds（v2.4 步 6，冻结契约的合规加字段）：模型回报本轮实际依据
    // 的念头 id。只收字符串数组（去掉 # 前缀容错），非法/缺失 → 空数组——
    // 投递成功后只对这些条目写 lastMentionedAt，空 = 不标（宁可漏抑制，
    // 不可误抑制，§7.3 v2.5）。
    const usedThoughtIds = Array.isArray(obj.usedThoughtIds)
      ? obj.usedThoughtIds
          .filter((x) => typeof x === 'string' && x.trim())
          .map((x) => x.trim().replace(/^#/, ''))
          .slice(0, 10)
      : [];

    // eventType（v2.7）：标注是增强不是命脉——校验从宽，非法/缺失 → null，
    // 由入库侧 resolveEventType 兜底。**不在内核里兜底**：兜底值带来源语义
    // （src.heartbeat），内核不该知道念头的 source（那是入库方的事）。
    const eventType = normalizeEventType(obj.event_type);

    return {
      ok: true,
      internalActivity: typeof obj.internalActivity === 'string' ? obj.internalActivity : '',
      eventType,
      shouldSpeak,
      message: shouldSpeak ? message : null,
      voice: shouldSpeak ? voice : null,
      baseMotivation: obj.baseMotivation,
      userStateGuess: typeof obj.userStateGuess === 'string' ? obj.userStateGuess : null,
      usedThoughtIds,
      nextWakeHint: null, // L3 恒 null；L4 动态心跳靠它（调度层零改动）
      raw,
    };
  }

  /**
   * 定时内省（heartbeat tick）：只要求 internalActivity + baseMotivation。
   *
   * 字段集故意与 DecisionResult 分开——DecisionResult 已冻结（B3 定稿），
   * 不能被 reflect 污染。校验严格度与 decide 一致：internalActivity 为空
   * → parse_failed；baseMotivation 非 1-5 整数 → parse_failed（L4 要拿它
   * 当标定数据）。reflect 本来就不外发，parse_failed 只落 heartbeat。
   *
   * @param {{qq:string, prompt:{system:string,user:string}, meta?:string}} input
   * @returns {Promise<{ok:true, internalActivity:string, baseMotivation:number, raw:string}
   *                  |{ok:false, code:string, raw:string}>}
   */
  async reflect({ qq, prompt, meta = '' }) {
    const taskText = `${prompt.system}\n\n${prompt.user}`;
    const r = await this.runner.run({
      sessionKey: sessionKey(qq, 'active'),
      taskText,
      userId: qq,
      exempt: false,
      isMaster: true,
      meta: meta || `active reflect user=${qq}`,
    });

    if (!r.ok) return { ok: false, code: r.code || 'agent-failed', raw: '' };

    const raw = String(r.text ?? '');
    const jsonText = extractJsonObject(raw);
    if (!jsonText) return { ok: false, code: 'parse_failed', raw };

    let obj;
    try {
      obj = JSON.parse(jsonText);
    } catch {
      return { ok: false, code: 'parse_failed', raw };
    }

    const activity = typeof obj.internalActivity === 'string' ? obj.internalActivity.trim() : '';
    if (!activity) return { ok: false, code: 'parse_failed', raw };

    const m = obj.baseMotivation;
    if (typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > 5) {
      return { ok: false, code: 'parse_failed', raw };
    }

    // v2.4 步 7（阶段 A 增强）：可选标注字段——有则取、无则 null（旧 prompt
    // 不改也能跑，渐进切换；§8.1）。校验从宽：标注是增强不是命脉，坏值退默认。
    const importance =
      typeof obj.importance === 'number' && obj.importance >= 0 && obj.importance <= 1
        ? obj.importance
        : null;
    const decayTau = [5, 30, 90].includes(obj.decayTau) ? obj.decayTau : null;
    const expiresAt =
      typeof obj.expiresAt === 'string' && Number.isFinite(Date.parse(obj.expiresAt))
        ? obj.expiresAt
        : null;
    const observation =
      typeof obj.underlying_observation === 'string' && obj.underlying_observation.trim()
        ? obj.underlying_observation.trim()
        : null;

    // eventType（v2.7）：与 decide 同口径（有则取、无则 null；入库侧兜底。
    // observation 事实条目**复用主念头的 et**——它们是意图-事实配对（links 关联），
    // 语义上是同一件事的两面，不值得为它再加一个 prompt 字段。
    const eventType = normalizeEventType(obj.event_type);

    return { ok: true, internalActivity: activity, baseMotivation: m, importance, decayTau, expiresAt, observation, eventType, raw };
  }
}
