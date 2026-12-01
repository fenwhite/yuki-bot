/**
 * 权限模块：QQ 号 → 权限集合。
 *
 * 当前权限位：
 *   private  允许私聊
 *   exempt   token 额度豁免，不受日限、也不计入统计
 *   *        全部权限（含以后新增的）
 *
 * config.permissions 结构：
 *   {
 *     "_help": ["说明文字，会被忽略"],
 *     "2320131959": ["*"]
 *   }
 *
 * 以 "_" 开头的 key 视为说明字段，不参与权限解析。
 */

export const PERM = Object.freeze({
  PRIVATE: 'private',
  EXEMPT: 'exempt',
});

const WILDCARD = '*';
const KNOWN = new Set(Object.values(PERM));

export class PermissionStore {
  constructor(map = {}, log = console.log) {
    this.log = log;
    this.map = new Map();

    for (const [key, value] of Object.entries(map || {})) {
      if (key.startsWith('_')) continue; // 说明字段
      const list = Array.isArray(value) ? value.map(String) : [];
      for (const perm of list) {
        if (perm !== WILDCARD && !KNOWN.has(perm)) {
          log(`[perm] WARN: unknown permission "${perm}" for user ${key}`);
        }
      }
      this.map.set(String(key), new Set(list));
    }
  }

  /** 判断某用户是否拥有某个权限；拥有 "*" 视为拥有全部。 */
  has(userId, permission) {
    const set = this.map.get(String(userId));
    if (!set) return false;
    return set.has(WILDCARD) || set.has(permission);
  }

  /**
   * 返回所有拥有通配符 "*"（最高权限）的 QQ 号列表。
   * 用于启动期自检：masters().length > 1 时阻断启动。
   * 顺序与 config.permissions 中出现顺序一致（JS 对象键保序）。
   */
  masters() {
    const out = [];
    for (const [id, set] of this.map) {
      if (set.has(WILDCARD)) out.push(id);
    }
    return out;
  }

  /** 返回该用户配置的权限数组（原样，不含展开）。 */
  list(userId) {
    return [...(this.map.get(String(userId)) || [])];
  }

  /** 启动日志用的可读摘要。 */
  dump() {
    if (this.map.size === 0) return '[perm] no user permissions configured';
    const rows = [...this.map.entries()].map(([id, set]) => `${id}=[${[...set].join(',')}]`);
    return `[perm] users: ${rows.join(' ')}`;
  }
}
