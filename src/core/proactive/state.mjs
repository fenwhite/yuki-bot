/**
 * per-user 主动状态（data/proactive/users/<qq>/state.json）。
 *
 * 字段承袭旧版 proactive.json 的 users 表（B0 纯搬运，不增不减），
 * 全局 disabled 三件套在 global.json（旧单文件迁移已于 2026-10-29 随
 * file 驱动一并下线——存量迁移改由 scripts/migrate-to-sqlite.mjs 负责）。
 * v2 私聊渠道新增一个字段：lastProactiveChannel（记忆衔接按上次主动的
 * 渠道措辞）——reviveUser 对老数据自动补默认值，无缝兼容。
 */

export const emptyUser = (qq) => ({
  qq: String(qq),
  lastInteractionAt: 0, // 最近一次被动互动（群/私聊都算——单定时器语义）
  lastTopicBrief: '', // 最近一次被动消息纯文本（前 N 字）
  lastProactiveAt: 0, // 最近一次主动发送成功
  lastProactiveText: '', // 主动发送的正文（给被动会话做记忆衔接）
  lastProactiveChannel: '', // 最近一次主动走的渠道（'group' | 'private'，记忆衔接措辞）
  recentProactiveTexts: [], // 近 3 条主动正文（B4 红线④a 重叠率比对用）
  proactiveDay: '', // 主动次数所属本地日期
  proactiveToday: 0, // 当天主动次数
  pendingProactive: false, // 已主动但对方还没回
  consecutiveFailures: 0, // 连续发送失败次数（成功清零）
  lastReflectDay: null, // 最后成功内省的日期（DAY_KEY 格式；同天幂等去重）
  lastReflectAt: 0, // 最后成功内省时间戳（观测/调试用）
});

/** 读盘恢复：缺字段用默认值补（配置/代码升级后老数据不炸）。 */
export function reviveUser(raw, qq) {
  const base = emptyUser(qq);
  if (!raw || typeof raw !== 'object') return base;
  return { ...base, ...raw, qq: String(qq) };
}
