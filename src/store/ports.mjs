/**
 * 存储端口契约（storage-plan §3.2）。
 *
 * 业务代码只依赖三个鸭子接口，不再 import node:fs——换数据库 = 换驱动：
 *
 *   DocPort  整文档读-改-写（save = 原子整替）
 *   LogPort  追加流（只增流水，强杀最多丢半行）
 *   BlobPort 二进制（P1/P2 范围外：贴纸图/语音缓存留文件系统，DB 只存元数据）
 *
 * 硬性语义（SqliteDriver 必须满足，storage-conformance 测试逐条断言）：
 *   1. 原子性：save 中途崩溃后 load 不得读到半截（file: tmp+rename；sqlite: 事务）
 *   2. 串行写：同一 name 并发 save/append 不互踩（file: 实例级串行链——Windows EPERM 教训）
 *   3. fire-and-forget：save/append 返回的 Promise 可 void；flush() 排空内部队列
 *   4. 失败降级：写失败 log 后 resolve，不 reject 进主链路
 *   5. load 容错：不存在/损坏 → null（调用方按默认值重建）
 *
 * name 约定：dataDir 下的相对路径（含扩展名），如 `sessions.json`、
 * `proactive/users/<qq>/state.json`、`stickers/_labels.jsonl`。file 驱动
 * 直接 join(root, name) 落盘（data/ 布局零变化），sqlite 驱动把它当主键。
 */

/**
 * name 合法性校验（两驱动统一）：必须是 root 下的相对路径，禁止跳出。
 * `..` / 绝对路径 / 盘符一律拒绝。
 */
export function ensureName(name) {
  if (typeof name !== 'string' || !name) throw new TypeError('storage name required');
  if (name.includes('..') || name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)) {
    throw new TypeError(`storage name must be relative under root: ${name}`);
  }
  return name;
}

/** DocPort 缺方法自检（构造时调一次，防"接口长一样、方法各不同"）。 */
export function assertDocPort(doc) {
  for (const m of ['load', 'save', 'remove']) {
    if (typeof doc?.[m] !== 'function') throw new TypeError(`DocPort missing method: ${m}`);
  }
  return doc;
}

/** LogPort 缺方法自检。 */
export function assertLogPort(port) {
  for (const m of ['append', 'readAll']) {
    if (typeof port?.[m] !== 'function') throw new TypeError(`LogPort missing method: ${m}`);
  }
  return port;
}

/**
 * DocHandle：把 (doc, name) 绑成单文件句柄，暴露 JsonStore 兼容面
 * （read / write / flush）。域 Store 持有它而不是裸 fs 路径——
 * 测试里 `store.write()` / `store.flush()` 的既有调用点零改动。
 */
export class DocHandle {
  /**
   * @param {object} doc DocPort
   * @param {string} name 逻辑名（dataDir 相对路径，含扩展名）
   */
  constructor(doc, name) {
    this.doc = assertDocPort(doc);
    this.name = name;
  }

  /** @returns {Promise<object|null>} */
  read() {
    return this.doc.load(this.name);
  }

  /** 原子整替；fire-and-forget 友好。 */
  write(obj) {
    return this.doc.save(this.name, obj);
  }

  remove() {
    return this.doc.remove(this.name);
  }

  /** 排空底层串行链（测试用，代替 sleep）。 */
  flush() {
    return typeof this.doc.flush === 'function' ? this.doc.flush() : Promise.resolve();
  }
}

/**
 * LogHandle：把 (logPort, name) 绑成单流句柄（appendLine / readAll / flush）。
 * 与旧 JsonStore.appendLine 调用面一致。
 */
export class LogHandle {
  /**
   * @param {object} port LogPort
   * @param {string} name 逻辑名
   */
  constructor(port, name) {
    this.port = assertLogPort(port);
    this.name = name;
  }

  appendLine(obj) {
    return this.port.append(this.name, obj);
  }

  readAll() {
    return this.port.readAll(this.name);
  }

  flush() {
    return typeof this.port.flush === 'function' ? this.port.flush() : Promise.resolve();
  }
}

/**
 * 工厂：解析 `{ doc, name }` → DocHandle。
 * file 驱动已移除（storage-plan v0.5），不再接受 `{ path }`/`{ dataDir }` 旧签名——
 * 缺 `doc` 直接抛 TypeError（兼容层 compat.mjs 已并入此处）。
 * @param {{doc:object, name?:string, defaultName?:string, [k:string]:any}} opts
 * @returns {DocHandle}
 */
export function docHandle(opts = {}) {
  const { doc, name, defaultName } = opts;
  if (!doc) throw new TypeError('storage: require doc (DocPort)');
  const n = name ?? defaultName;
  if (!n) throw new TypeError('storage: require name');
  return new DocHandle(assertDocPort(doc), n);
}

/**
 * 工厂：解析 `{ logPort, name }` → LogHandle。
 * @param {{logPort:object, name?:string, defaultName?:string, [k:string]:any}} opts
 *   `logPort` 是 LogPort；`logFn` 等其它键被忽略（历史签名残留，不影响构造）。
 * @returns {LogHandle}
 */
export function logHandle(opts = {}) {
  const { logPort, name, defaultName } = opts;
  if (!logPort) throw new TypeError('storage: require logPort (LogPort)');
  const n = name ?? defaultName;
  if (!n) throw new TypeError('storage: require name');
  return new LogHandle(assertLogPort(logPort), n);
}
