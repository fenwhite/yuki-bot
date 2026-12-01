// 分级日志（docs/log-plan.md v0.3）：五级日志 + stdout + 文件落盘（东八区日期轮转 + 保留期清理）
//
// 契约（这是全项目能零改动接入的根本）：
//   - logger 本身是**可调用**函数：`log(...args)` === `log.info(...args)`，既有 `this.log(...)` 调用点全部原样工作；
//   - 同时挂 `log.error/warn/info/debug/trace` 五个分级方法，P3 再把 `[WARN]` 文本前缀逐个重标过来；
//   - 写文件失败只降级告警，绝不 throw 给调用方——日志永远不能拖垮主流程。

import { appendFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { format } from 'node:util';

export const LEVELS = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 };

const DEFAULT_LEVEL = 'info';
const DEFAULT_OFFSET_HOURS = 8; // 东八区
const DEFAULT_RETENTION_DAYS = 14;
const QUEUE_CAP = 1000; // 队列积压上限：超出后丢低等级，保 warn/error
const MAX_CONSECUTIVE_FAILURES = 10; // 连续写失败达此数 → 关文件 sink（stdout 不受影响）

/**
 * 东八区墙钟：`2026-10-25 22:08:36.703`（毫秒保留、不带时区后缀）。
 * 时区由 offsetHours 钉死，不读操作系统时区——服务器设成 UTC 时「本地时间」会骗人。
 */
export function formatTs(d = new Date(), offsetHours = DEFAULT_OFFSET_HOURS) {
  return new Date(d.getTime() + offsetHours * 3600 * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace('Z', '');
}

/**
 * `'+08:00'` / `8` / `'-05:30'` → 偏移小时数；无法解析（含 IANA 名如 Asia/Shanghai）时回退东八区。
 * 本期只支持固定偏移，动态时区留给将来。
 */
export function parseOffsetHours(tz) {
  if (typeof tz === 'number' && Number.isFinite(tz)) return tz;
  if (typeof tz !== 'string') return DEFAULT_OFFSET_HOURS;
  const m = /^([+-]?\d+(?:\.\d+)?)(?::(\d{2}))?$/.exec(tz.trim());
  if (!m) return DEFAULT_OFFSET_HOURS;
  const h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const sign = h < 0 ? -1 : 1;
  return sign * (Math.abs(h) + min / 60);
}

/** 东八区日期键——轮转文件名与时间戳同源，否则东八区 22:00 会落进 UTC 日期的文件里 */
export function dateKey(d = new Date(), offsetHours = DEFAULT_OFFSET_HOURS) {
  return formatTs(d, offsetHours).slice(0, 10);
}

function normalizeLevel(level) {
  const name = String(level ?? '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LEVELS, name)) return name;
  if (level !== undefined && level !== null && level !== '') {
    process.stderr.write(`[logger] unknown level "${level}"; fallback to "${DEFAULT_LEVEL}"\n`);
  }
  return DEFAULT_LEVEL;
}

function warnStderr(msg) {
  process.stderr.write(`${msg}\n`);
}

/** 文件 sink：串行 appendFile + 按日轮转 + 保留期清理 + 失败隔离 */
class FileSink {
  constructor({ dir, retentionDays = DEFAULT_RETENTION_DAYS, now }) {
    this.dir = dir;
    this.retentionDays = retentionDays;
    this.now = now;
    this.enabled = true;
    this.queue = [];
    this.failures = 0;
    this.ready = this._prepare();
    // 写链先等目录就绪，避免启动瞬间 ENOENT（mkdir 未完成）
    this.chain = this.ready;
  }

  async _prepare() {
    try {
      await mkdir(this.dir, { recursive: true });
      await this._cleanup();
    } catch (e) {
      this.enabled = false;
      warnStderr(`[logger] log dir unavailable (${this.dir}): ${e.message}; file sink disabled`);
    }
  }

  _path() {
    return join(this.dir, `bot-${dateKey(this.now())}.log`);
  }

  enqueue(line, level) {
    if (!this.enabled) return;
    // 积压保护：满了只保 warn/error，debug/trace 直接丢（日志不能反压主流程）
    if (this.queue.length >= QUEUE_CAP && level > LEVELS.warn) return;
    this.queue.push(line);
    this.chain = this.chain.then(() => this._drain());
  }

  async _drain() {
    while (this.queue.length) {
      const batch = this.queue.splice(0, this.queue.length).join('');
      // 每次写都重算路径：跨日第一条自动落进新文件
      const path = this._path();
      try {
        await appendFile(path, batch, 'utf8');
        this.failures = 0;
      } catch (e) {
        this.failures += 1;
        warnStderr(`[logger] file write failed: ${e.message}`);
        if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
          this.enabled = false;
          this.queue.length = 0;
          warnStderr('[logger] too many write failures; file sink disabled (stdout unaffected)');
          return;
        }
      }
    }
  }

  async flush() {
    await this.ready;
    await this.chain;
    if (this.queue.length) {
      this.chain = this.chain.then(() => this._drain());
      await this.chain;
    }
  }

  /** 启动时清理超过保留期的 bot-*.log；单个文件失败不影响其余，也不阻断启动 */
  async _cleanup() {
    if (!(this.retentionDays > 0)) return;
    const cutoff = Date.now() - this.retentionDays * 86400000;
    let names;
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^bot-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
      try {
        const st = await stat(join(this.dir, name));
        if (st.mtimeMs < cutoff) await rm(join(this.dir, name), { force: true });
      } catch {
        /* 忽略：清理失败下次启动再来 */
      }
    }
  }
}

const noopSink = {
  enqueue() {},
  flush: async () => {},
};

/**
 * 创建 logger。
 * @param {object} [options]
 * @param {string} [options.level='info'] error/warn/info/debug/trace
 * @param {string} [options.timeZone='+08:00'] 固定偏移
 * @param {object} [options.file] { enabled, dir, retentionDays }
 * @param {() => Date} [options.now] 时钟注入（测试用）
 * @param {(line: string) => void} [options.out] 输出注入（测试用；默认 console.log）
 */
export function createLogger(options = {}) {
  const levelName = normalizeLevel(options.level);
  const threshold = LEVELS[levelName];
  const offsetHours = parseOffsetHours(options.timeZone);
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const out = typeof options.out === 'function' ? options.out : (line) => console.log(line);

  const fileOpt = options.file || {};
  const sink =
    fileOpt.enabled === false
      ? noopSink
      : new FileSink({
          dir: fileOpt.dir,
          retentionDays: fileOpt.retentionDays,
          now,
        });

  const emit = (level, args) => {
    const n = LEVELS[level];
    if (n > threshold) return;
    const line = `[${formatTs(now(), offsetHours)}] [${level.toUpperCase()}] ${format(...args)}`;
    out(line);
    sink.enqueue(`${line}\n`, n);
  };

  const log = (...args) => emit('info', args);
  log.error = (...args) => emit('error', args);
  log.warn = (...args) => emit('warn', args);
  log.info = (...args) => emit('info', args);
  log.debug = (...args) => emit('debug', args);
  log.trace = (...args) => emit('trace', args);
  log.level = levelName;
  log.flush = () => sink.flush();
  return log;
}

export default createLogger;
