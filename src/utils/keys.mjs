/**
 * 会话键的唯一生成规则。
 *
 * 键格式（与 data/sessions.json 既有数据保持兼容，不要随意改）：
 *   group       →  "<QQ号>"            例：2320131959
 *   private     →  "private:<QQ号>"
 *   active      →  "active:<QQ号>"     主动开口用的独立会话（v1.2）
 *   mem         →  "mem:<QQ号>"        记忆系统辅助会话（标注/归因，thought.md §3.2）
 *
 * 为什么单独一个文件：message.mjs（纯解析）和 sessions.mjs（持久化）
 * 都要用同一套规则，散在两处迟早写歪。这里不引任何依赖。
 */

export const SCOPES = Object.freeze(['group', 'private', 'active', 'mem']);

/**
 * @param {number|string} userId QQ 号
 * @param {'group'|'private'|'active'|'mem'} [scope='group']
 * @returns {string} 会话键
 */
export function sessionKey(userId, scope = 'group') {
  const id = String(userId);
  return scope === 'group' ? id : `${scope}:${id}`;
}
