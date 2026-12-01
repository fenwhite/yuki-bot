/**
 * 统一错误类型定义（纯函数 + 常量，无 I/O、无状态）。
 *
 * 五个感知点各有一套原始错误码，互不相通：
 *   agent     dsh.mjs / agent-runner   SPAWN_ERROR / TURN_ERROR / EXIT_NONZERO /
 *                                      NO_FINAL / MISSING_CREDENTIAL /
 *                                      SESSION_MISSING / TIMEOUT
 *   vision    vision.mjs               timeout / download-failed / too-large / empty
 *   tts       voice.mjs                tts-failed / timeout / write-failed /
 *                                      too-long / unsupported-emotion / empty
 *   sticker   stickers.mjs             无错误码——token 未命中 / 超出每条上限时
 *                                      静默把 `[表情:X]` 留成文本
 *   deliver   deliver.mjs             整条回复所有段全部发送失败（消息整体丢失）
 *
 * 这里收敛成一套 canonical 错误记录：
 *   { source: 'agent'|'vision'|'tts'|'sticker'|'deliver', code: string, message: string }
 * 供 ErrorMemory 暂存、notice 拼接与日志检索使用。原始码 → canonical 的映射
 * 集中在 *_CODE_MAP 里：上游新增错误码只改映射表，下游（暂存 / 拼接 / 展示）
 * 一律不用动。
 *
 * 记录由 normalize*() 产出（只做映射 + 截断，不打时间戳——时间戳由
 * ErrorMemory 落笔时补，保持本模块无状态）。
 */

/** 错误来源。 */
export const ErrorSource = {
  AGENT: 'agent', // DSH agent 调用（router._runAgent）
  VISION: 'vision', // 外部多模态小模型（qwen3-vl，vision.describe）
  TTS: 'tts', // 外部 TTS（GPT-SoVITS，voice.synth）
  STICKER: 'sticker', // 表情包索引 / 文件（stickers.render）
  DELIVER: 'deliver', // 投递发送（deliverer._sendTextMessages 整条全败）
};

/**
 * canonical 错误码。跨源通用的放前面，源专属的按源分组。
 * 业务拒绝（TOO_LARGE / TOO_LONG）不是故障，由调用方决定是否记录。
 */
export const ErrorCode = {
  // —— 跨源通用 ——
  TIMEOUT: 'TIMEOUT', // 等待外部响应超时
  EMPTY: 'EMPTY', // 拿到空响应 / 空输入
  EXTERNAL: 'EXTERNAL', // 外部服务返回错误（TTS 非 200 / 响应异常等）
  UNKNOWN: 'UNKNOWN', // 未分类（上游冒出映射表外的新码）

  // —— agent（dsh）——
  SPAWN: 'SPAWN', // 进程拉不起来
  TURN: 'TURN', // 模型回合内报错（turn_end reason=error）
  EXIT: 'EXIT', // 非零退出且无 final
  NO_FINAL: 'NO_FINAL', // 没等到 final 事件
  CREDENTIALS: 'CREDENTIALS', // 缺凭据
  SESSION_MISSING: 'SESSION_MISSING', // 会话不存在（runner 已自动重建过一次）

  // —— vision ——
  DOWNLOAD: 'DOWNLOAD', // 图片下载失败
  TOO_LARGE: 'TOO_LARGE', // 图超限（业务拒绝，非故障）

  // —— tts ——
  WRITE_FAILED: 'WRITE_FAILED', // 缓存写盘失败
  TOO_LONG: 'TOO_LONG', // 文本超过 voice.maxChars（业务拒绝）
  UNSUPPORTED_EMOTION: 'UNSUPPORTED_EMOTION', // 情绪不可用（配置缺失 / 参考音频不在）

  // —— sticker ——
  MISSING_TOKEN: 'MISSING_TOKEN', // token 无对应图片，或超出 maxPerMessage

  // —— deliver ——
  SEND_FAILED: 'SEND_FAILED', // 整条回复所有段都发送失败（消息整体丢失）
};

/** message 字段的统一截断长度：上游错误文案可能回显用户文本，防注入 / 防撑爆输入。 */
export const MAX_MESSAGE_LEN = 200;

const SOURCE_LABELS = {
  [ErrorSource.AGENT]: '模型调用',
  [ErrorSource.VISION]: '识图',
  [ErrorSource.TTS]: '语音',
  [ErrorSource.STICKER]: '表情包',
  [ErrorSource.DELIVER]: '投递',
};

const CODE_LABELS = {
  [ErrorCode.TIMEOUT]: '超时',
  [ErrorCode.EMPTY]: '空响应',
  [ErrorCode.EXTERNAL]: '外部服务报错',
  [ErrorCode.UNKNOWN]: '未知错误',
  [ErrorCode.SPAWN]: '进程启动失败',
  [ErrorCode.TURN]: '模型回合错误',
  [ErrorCode.EXIT]: '异常退出',
  [ErrorCode.NO_FINAL]: '未收到结果',
  [ErrorCode.CREDENTIALS]: '缺少凭据',
  [ErrorCode.SESSION_MISSING]: '会话丢失',
  [ErrorCode.DOWNLOAD]: '下载失败',
  [ErrorCode.TOO_LARGE]: '文件超限',
  [ErrorCode.WRITE_FAILED]: '写盘失败',
  [ErrorCode.TOO_LONG]: '文本超长',
  [ErrorCode.UNSUPPORTED_EMOTION]: '情绪不可用',
  [ErrorCode.MISSING_TOKEN]: '表情包缺失',
  [ErrorCode.SEND_FAILED]: '发送失败',
};

/** 原始码 → canonical。查不到的落 UNKNOWN（上游加新码不会让下游崩）。 */
const AGENT_CODE_MAP = {
  TIMEOUT: ErrorCode.TIMEOUT,
  SPAWN_ERROR: ErrorCode.SPAWN,
  TURN_ERROR: ErrorCode.TURN,
  EXIT_NONZERO: ErrorCode.EXIT,
  NO_FINAL: ErrorCode.NO_FINAL,
  MISSING_CREDENTIAL: ErrorCode.CREDENTIALS,
  SESSION_MISSING: ErrorCode.SESSION_MISSING,
};

const VISION_CODE_MAP = {
  timeout: ErrorCode.TIMEOUT,
  'download-failed': ErrorCode.DOWNLOAD,
  'http-error': ErrorCode.EXTERNAL, // Ollama 非 200：状态与正文已进日志，别再压成 empty
  'too-large': ErrorCode.TOO_LARGE,
  empty: ErrorCode.EMPTY,
};

const VOICE_CODE_MAP = {
  'tts-failed': ErrorCode.EXTERNAL,
  timeout: ErrorCode.TIMEOUT,
  'write-failed': ErrorCode.WRITE_FAILED,
  'too-long': ErrorCode.TOO_LONG,
  'unsupported-emotion': ErrorCode.UNSUPPORTED_EMOTION,
  empty: ErrorCode.EMPTY,
};

function truncate(text) {
  const s = String(text ?? '').trim();
  return s.length > MAX_MESSAGE_LEN ? s.slice(0, MAX_MESSAGE_LEN) + '…' : s;
}

/**
 * agent 失败结果 → canonical 记录。
 * @param {{code?:string, message?:string}} result runner.run 的 !ok 返回
 * @returns {{source:string, code:string, message:string}}
 */
export function normalizeAgentError(result) {
  return {
    source: ErrorSource.AGENT,
    code: AGENT_CODE_MAP[result?.code] ?? ErrorCode.UNKNOWN,
    message: truncate(result?.message),
  };
}

/**
 * vision.describe 的 !ok 结果 → canonical 记录。
 * @param {string} reason describe 返回的 reason（timeout / download-failed / ...）
 */
export function normalizeVisionError(reason) {
  return {
    source: ErrorSource.VISION,
    code: VISION_CODE_MAP[reason] ?? ErrorCode.UNKNOWN,
    message: truncate(reason),
  };
}

/**
 * voice.synth 的 !ok 结果 → canonical 记录。
 * @param {string} reason synth 返回的 reason（tts-failed / timeout / ...）
 */
export function normalizeVoiceError(reason) {
  return {
    source: ErrorSource.TTS,
    code: VOICE_CODE_MAP[reason] ?? ErrorCode.UNKNOWN,
    message: truncate(reason),
  };
}

/**
 * stickers 未命中的 token → canonical 记录（message 即 token 名）。
 * @param {string} token 未命中 / 超上限的 `[表情:X]` 里的 X
 */
export function normalizeStickerError(token) {
  return {
    source: ErrorSource.STICKER,
    code: ErrorCode.MISSING_TOKEN,
    message: truncate(token),
  };
}

/**
 * 整条回复所有段都发送失败 → canonical 记录。
 * 仅当 _sendTextMessages 里 messages.length > 0 且失败段数 == 总段数时调用。
 * @param {string} detail 最后一次失败的错误信息（用于回告 LLM "上轮没送达"）
 */
export function normalizeDeliverError(detail) {
  return {
    source: ErrorSource.DELIVER,
    code: ErrorCode.SEND_FAILED,
    message: truncate(detail),
  };
}

/**
 * 回复只有控制行 / 空正文 → canonical 记录（source=agent, code=EMPTY）。
 * 让下轮 LLM 感知"你上一轮回了个空的"——能改进（吐点正文）。
 */
export function normalizeEmptyReplyError() {
  return {
    source: ErrorSource.AGENT,
    code: ErrorCode.EMPTY,
    message: truncate('empty body after reply protocol'),
  };
}

/**
 * 单条记录 → 一行中文描述（日志 / notice 共用）。
 * @param {{source?:string, code?:string, message?:string}} entry
 * @returns {string} 形如 `语音：写盘失败（write-failed）`
 */
export function describeError(entry) {
  const source = SOURCE_LABELS[entry?.source] ?? String(entry?.source ?? '?');
  const code = CODE_LABELS[entry?.code] ?? String(entry?.code ?? '?');
  const msg = typeof entry?.message === 'string' ? entry.message.trim() : '';
  return msg ? `${source}：${code}（${msg}）` : `${source}：${code}`;
}

/**
 * 多条记录 → 拼在 agent 输入头部的系统备注（空数组返回空串，调用方无需判空）。
 *
 * 措辞两层用意：① 告知"对方只看到兜底文案，不知情"——避免 LLM 以为用户
 * 已经知道而重复道歉；② 约束"没提起就不用刻意解释、不要复述细节"——防止
 * 错误码 / stderr 片段泄露进群消息。
 *
 * @param {Array<{source?:string, code?:string, message?:string}>} entries
 * @returns {string}
 */
export function buildErrorNotice(entries) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (list.length === 0) return '';
  const lines = list.map((e) => `- ${describeError(e)}`);
  return (
    '（系统备注：以下是你前几次处理时发生的异常，对方只看到了兜底文案，并不知情。\n' +
    '对方提起就自然回应；没提起就不用刻意解释，也不要复述上面的错误码和细节。）\n' +
    lines.join('\n')
  );
}
