import { logHandle } from '../../store/ports.mjs';

/**
 * 成长日记（B5）：proactive/users/<qq>/journal.jsonl（LogPort 追加流）。
 *
 * 从 heartbeat 记录**纯派生**（只读 thoughts/heartbeat，不回写任何决策数据）：
 * 按本地天分段的"她今天想过什么"——decide 的 internalActivity、发送记录、
 * 被闸拦下的发言、跳过原因统计。
 *
 * 为什么值得有：L4 的"同一念头 2→3→4 越来越想说"只有开发者看 evaluations
 * 才看见；journal 是给主人看的形态——人能看到 bot 这两天老琢磨什么，
 * 信任不是来自"它多聪明"，而是"我知道它在想什么"。
 *
 * 无状态：**不留当天段落内存缓冲、也不由宿主缓存实例**——record 直接追加
 * 一行结构化流水，读的时候按天分组渲染 markdown（render）。所以：
 *   - 进程被杀不丢已记录的行（append 即落库，没有"未 flush 的当天段落"）；
 *   - 跨天/断点重启都不需要读回文件头做衔接（分组是渲染时算的）；
 *   - 跳过原因统计也改成渲染时聚合，不再维护 day 级计数器。
 */

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

const DAY_KEY = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const hhmm = (ts) => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/**
 * 一条 heartbeat rec → 一行日记流水。
 * 返回 `{ ts, day, dow, line }`（正文行）或 `{ ts, day, dow, skip }`（跳过原因）
 * 或 null（不产生日记行，如 probe-ok / 未知相位）。
 */
export function journalRow(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const ts = typeof rec.ts === 'number' ? rec.ts : Date.parse(rec.ts);
  if (!Number.isFinite(ts)) return null;
  const d = new Date(ts);
  const base = { ts, day: DAY_KEY(d), dow: d.getDay() };
  const at = hhmm(ts);

  if (rec.phase === 'probe' && rec.ok === false) {
    return { ...base, skip: rec.reason || 'unknown' };
  }
  if (rec.phase === 'decide' && rec.ok === false) {
    return { ...base, line: `- ${at} 没想明白（${rec.reason || 'unknown'}）` };
  }
  if (rec.phase === 'decide' && rec.ok === true) {
    const what = rec.internalActivity || '（说不上来）';
    return {
      ...base,
      line: rec.shouldSpeak
        ? `- ${at} 想开口：${what}（动机 ${rec.baseMotivation ?? '?'}）`
        : `- ${at} 想过但没说：${what}`,
    };
  }
  if (rec.phase === 'gate' && rec.ok === false) {
    return { ...base, line: `- ${at} 想说的被拦下了（${rec.gate || 'gate'}）` };
  }
  if (rec.phase === 'send' && rec.ok === true) {
    // 双态 + 渠道标记：正常 / 演练（dryRun，私聊没真发）
    const chan = rec.channel === 'private' ? '（私聊）' : '';
    return {
      ...base,
      line: rec.dryRun
        ? `- ${at} 演练开口（没真发）${chan}：「${rec.text || ''}」`
        : `- ${at} 说出口${chan}：「${rec.text || ''}」`,
    };
  }
  if (rec.phase === 'reflect' && rec.ok) {
    return { ...base, line: `- ${at} 她自己在想：${rec.internalActivity ?? ''}` };
  }
  if (rec.phase === 'reflect' && rec.ok === false) {
    // 失败也记一行——每天只有一次，不记的话主人会以为"今天她没想事"
    return { ...base, line: `- ${at} 想静一静（${rec.reason || 'unknown'}）` };
  }
  // probe-ok 等其他相位不产生日记行（观测流水看 heartbeat.jsonl）
  return null;
}

/**
 * 流水行 → markdown。按天分段（保持写入顺序），跳过原因按天聚合到尾行。
 * @param {Array<{day?:string, dow?:number, line?:string, skip?:string}>} rows
 * @param {{days?:number}} [opts] days = 只渲染最近 N 天（默认全部）
 * @returns {string}
 */
export function renderJournal(rows, { days } = {}) {
  const sections = [];
  let cur = null;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r?.day) continue;
    if (!cur || cur.day !== r.day) {
      cur = { day: r.day, dow: r.dow, lines: [], skips: new Map() };
      sections.push(cur);
    }
    if (r.skip) cur.skips.set(r.skip, (cur.skips.get(r.skip) ?? 0) + 1);
    if (r.line) cur.lines.push(r.line);
  }
  const keep = Number.isFinite(days) ? sections.slice(-days) : sections;
  if (keep.length === 0) return '';

  const out = ['# 成长日记', ''];
  for (const s of keep) {
    out.push('', `## ${s.day}（周${WEEKDAYS[s.dow] ?? '?'}）`);
    out.push(...s.lines);
    if (s.skips.size > 0) {
      out.push(`- 跳过统计：${[...s.skips.entries()].map(([r, n]) => `${r} ×${n}`).join('、')}`);
    }
  }
  return `${out.join('\n')}\n`;
}

/**
 * 日记流句柄：record 写一行、list 读回原始行、render 渲染 markdown。
 * 无实例级状态，宿主按需 new（不缓存实例）。
 */
export class JournalStore {
  /**
   * @param {{logPort:object, name?:string, defaultName?:string, log?:Function}} opts
   */
  constructor({ logPort, name, defaultName, log }) {
    this.log = typeof log === 'function' ? log : () => {};
    this.stream = logHandle({ logPort, name, defaultName, logFn: this.log });
  }

  /** 记一条 heartbeat 派生事件（追加即落库；不抛，失败只记日志）。 */
  async record(rec) {
    const row = journalRow(rec);
    if (!row) return null;
    try {
      await this.stream.appendLine(row);
      return row;
    } catch (e) {
      this.log(`[journal] append failed: ${e.message}`);
      return null;
    }
  }

  /** 读回全部流水行（时间升序，查询/测试用）。 */
  async list() {
    try {
      return await this.stream.readAll();
    } catch (e) {
      this.log(`[journal] read failed: ${e.message}`);
      return [];
    }
  }

  /** 渲染 markdown（days = 只取最近 N 天）。 */
  async render(opts) {
    return renderJournal(await this.list(), opts);
  }
}
