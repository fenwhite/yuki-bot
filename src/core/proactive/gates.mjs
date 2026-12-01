import { check as probeCheck } from './probe.mjs';
import { TOKEN_PATTERN } from '../../infra/stickers/stickers.mjs';

/**
 * 投递四道闸（B4）：decide 说 shouldSpeak 之后、sendMsg 之前的最后检查。
 * 任一闸拦截 → 不发；拦截不算失败（不累加 consecutiveFailures），只落 heartbeat。
 *
 *   ① 二次探针    decide 跑了 10-60s，期间可能跨过 23:00 / 触顶 daily / 熔断打开
 *   ② 用户回归    state.lastInteractionAt > decideStartedAt → 主人回来了，不发
 *                 （DSH 冷调用 19.5s，这段时间足够主人回来——防尬核心）
 *   ③ 消息净化    去首尾空白 / 去所有 @ 字符（at 段已带）/ 多行取第一行 /
 *                 压空白 / maxChars 截断；净化后为空 → 拦截
 *                 （v2：表情 token 不计入预算——先摘出、只给正文算 maxChars、
 *                   再拼回尾部，截断永不切坏 token）
 *   ④ 红线自检    ④a 确定性：问号数 > 上限（连环提问）/ 与近 3 条主动消息
 *                    字符重叠率 ≥ 阈值（复读群聊）
 *                 ④b kernel 自检：decision.redlineCheck.ok === false（L4 通道，
 *                    L3 恒 undefined 跳过——DecisionResult 冻结字段之外的预留）
 *
 * ④a 阈值默认 0.6 且进 config：L3 的念头来自 :: note= 采集，话题集中度高
 * （主人一周聊三次展会，念头就三条都是展会），字符重叠率天然偏高，
 * 0.6 可能误拦。B7 灰度盯 gate:redline_repeat 拦截率：>15% 放宽 0.7→0.75。
 */

/** 字符 bigram Dice 系数（中文短句的重复度比 Jaccard 稳）。 */
export function bigramDice(a, b) {
  const grams = (s) => {
    const set = new Map();
    const chars = Array.from(s);
    for (let i = 0; i < chars.length - 1; i++) {
      const g = chars[i] + chars[i + 1];
      set.set(g, (set.get(g) || 0) + 1);
    }
    return set;
  };
  const A = grams(a);
  const B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const [g, n] of A) {
    const m = B.get(g);
    if (m) inter += Math.min(n, m);
  }
  return (2 * inter) / (A.size + B.size);
}

/** 净化：取第一行、去 @、压空白、截断。空 → null。
 *  表情 token（[表情:NAME]）不计入 maxChars 预算：先摘出 → 只给正文
 *  算预算 → 拼回尾部。截断永不切坏 token（v2 拍板：表情不计入字数）。 */
export function sanitize(raw, maxChars) {
  const line = String(raw ?? '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)[0] || '';
  let text = line
    .replace(/[@＠]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;

  const tokens = text.match(TOKEN_PATTERN) || [];
  if (tokens.length > 0) {
    let plain = text.replace(TOKEN_PATTERN, '').replace(/\s+/g, ' ').trim();
    if (!plain) return null; // 整条只有表情：不算一句话
    if (plain.length > maxChars) plain = plain.slice(0, maxChars - 1) + '…';
    return plain + tokens.join(''); // 拼回尾部；位置可能从行首挪到行尾（观感可接受）
  }

  if (text.length > maxChars) text = text.slice(0, maxChars - 1) + '…';
  return text;
}

/**
 * @param {{st:object, feature:object, decision:object, decideStartedAt:number,
 *          now:number, probeOpts:object, maxChars:number,
 *          redlineMaxQuestions?:number, redlineRepeatThreshold?:number,
 *          recentProactiveTexts?:string[]}} input
 * @returns {{ok:true, text:string} | {ok:false, gate:string, reason:string}}
 */
export function check({
  st,
  feature,
  decision,
  decideStartedAt,
  now,
  probeOpts,
  maxChars,
  redlineMaxQuestions = 1,
  redlineRepeatThreshold = 0.6,
  recentProactiveTexts = [],
}) {
  // ① 二次探针：重跑一遍硬条件（DSH 思考期间世界可能变了）
  const re = probeCheck(st, feature, { now, ...probeOpts });
  if (!re.ok) return { ok: false, gate: 'reprobe', reason: re.reason };

  // ② 用户回归：decide 期间主人回来过 → 不发（尬场面防护）
  if (st.lastInteractionAt > decideStartedAt) {
    return { ok: false, gate: 'user-returned', reason: 'user_returned' };
  }

  // ③ 消息净化
  const text = sanitize(decision?.message, maxChars);
  if (!text) return { ok: false, gate: 'sanitize', reason: 'empty-after-sanitize' };

  // ④a 确定性红线
  const questions = (text.match(/[?？]/g) || []).length;
  if (questions > redlineMaxQuestions) {
    return { ok: false, gate: 'redline-questions', reason: `questions=${questions}` };
  }
  const history = (recentProactiveTexts || []).slice(-3);
  for (const prev of history) {
    if (bigramDice(text, prev) >= redlineRepeatThreshold) {
      return { ok: false, gate: 'redline-repeat', reason: `dice>=${redlineRepeatThreshold}` };
    }
  }

  // ④b kernel 自检（L4 通道；L3 decision.redlineCheck 恒 undefined → 跳过）
  if (decision?.redlineCheck && decision.redlineCheck.ok === false) {
    return { ok: false, gate: 'redline-selfcheck', reason: decision.redlineCheck.reason || 'kernel-redline' };
  }

  return { ok: true, text };
}
