/**
 * 表情包不定项注入（[表情:?] 二次询问）——被动/主动链路共用。
 *
 * 模型在回复里写 [表情:?]，意思是"想用表情包但不知道有啥"：刷新索引、
 * 把当前全部可用 NAME 注入同一 session 二次询问，让模型重新挑一个。
 * 最多一跳，不递归（二次调用直接打 runner.run，额度/熔断天然计入）。
 *
 * 状态机（与 master 逐条对齐）：
 *   none      无占位符 / stickers 未接——零 LLM 调用，text 原样返回
 *   stripped  refresh 后索引为空（环境问题，根本没有可选表情）——
 *             剥掉占位符只发正文。不记 errorMemory：LLM 改不了
 *   injected  二跳成功，text = extract ? extract(二跳原文) : 二跳原文
 *   failed    二跳失败——text 原样交回调用方（占位符由调用方处置：
 *             router 发降级文案且不重复记 errorMemory；proactive 交给
 *             _pruneStickerTokens 剥掉），code 带错误码
 *
 * 为什么抽公共模块：被动（router._runAgent）与主动（proactive._send）
 * 两条链路都要这套机制，散在两处迟早写歪。行为差异全部由参数表达：
 *   extract     二跳原文 → 最终文本（proactive 要 JSON.message，容忍纯文本；
 *               取不到 → null 按 failed）；router 传 null = 原样透传
 *   formatHint  追加在系统提示后的格式要求（proactive 传 JSON 约束）
 */

import { stripStickerTokens } from './stickers.mjs';

/**
 * @param {{stickers?:object, runner:object, sessionKey:string, userId:string|number,
 *          isMaster?:boolean, exempt?:boolean, text:string,
 *          extract?:((raw:string)=>(string|null))|null, formatHint?:string,
 *          meta?:string, log?:Function}} opts
 * @returns {Promise<{text:string, status:'none'|'injected'|'stripped'|'failed', code?:string}>}
 */
export async function resolveStickerQuery({
  stickers,
  runner,
  sessionKey,
  userId,
  isMaster = false,
  exempt = false,
  text,
  extract = null,
  formatHint = '',
  meta = '',
  log = () => {},
}) {
  // none：没写占位符，或 stickers 未接——零 LLM 调用
  if (typeof stickers?.hasQuery !== 'function' || !stickers.hasQuery(text)) {
    return { text, status: 'none' };
  }

  await stickers.refresh(); // 运行中增删表情不用重启，永远拿到当前最新
  const list = stickers.listAvailable();
  if (!list) {
    // 索引为空：环境问题（根本没有可选表情），剥掉占位符只发正文。不记——LLM 改不了。
    return { text: stripStickerTokens(text), status: 'stripped' };
  }

  log(`[stickers] query placeholder hit, injecting ${stickers.size} name(s)`);
  const retry = await runner.run({
    sessionKey,
    taskText:
      `（系统：你想发表情包但没选名字。当前可用：${list}。` +
      `请重新回复，想用哪个就写 [表情:NAME]，不想用就别写。）${formatHint}`,
    userId,
    isMaster,
    exempt,
    meta,
  });
  if (!retry?.ok) {
    // 二跳失败：原文交回调用方，code 供调用方决定是否记 errorMemory
    // （router 走 handled 语义跳过；proactive 静默剥占位符）
    return { text, status: 'failed', code: retry?.code };
  }

  // 二跳成功：router 原样透传；proactive 经 extract 取 JSON.message
  // （容忍纯文本；取不到 → null 按 failed，占位符由调用方兜底剥掉）
  const picked = extract ? extract(retry.text) : retry.text;
  if (picked == null) return { text, status: 'failed', code: 'parse_failed' };
  return { text: picked, status: 'injected' };
}
