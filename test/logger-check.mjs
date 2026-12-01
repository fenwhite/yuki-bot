// 日志模块单测（docs/log-plan.md §5）：不触碰生产 data 目录，全部走 os.tmpdir() 临时目录
import { mkdtemp, rm, writeFile, readFile, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLogger, formatTs, dateKey, parseOffsetHours } from '../src/utils/logger.mjs';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`[PASS] ${name}`);
  } else {
    fail += 1;
    console.log(`[FAIL] ${name}${detail ? '  ' + detail : ''}`);
  }
};

const mkTmp = () => mkdtemp(join(tmpdir(), 'logcheck-'));
// 固定时钟：UTC 14:08:36.703 = 东八区 22:08:36.703（对照主人真实日志）
const FIXED = new Date('2026-10-25T14:08:36.703Z');
const noFile = { enabled: false };

// ── 1. 时间戳：东八区 + 格式 ──
check('formatTs 东八区', formatTs(FIXED) === '2026-10-25 22:08:36.703', formatTs(FIXED));
check('dateKey 东八区（轮转文件名同源）', dateKey(FIXED) === '2026-10-25', dateKey(FIXED));
check('parseOffsetHours +08:00', parseOffsetHours('+08:00') === 8);
check('parseOffsetHours IANA 名回退东八区', parseOffsetHours('Asia/Shanghai') === 8);

{
  const lines = [];
  const log = createLogger({ level: 'info', now: () => FIXED, out: (l) => lines.push(l), file: noFile });
  log('hello');
  check(
    '单行格式 [ts] [LEVEL] msg',
    lines[0] === '[2026-10-25 22:08:36.703] [INFO] hello',
    JSON.stringify(lines[0])
  );
}

// ── 2. 等级过滤 ──
{
  const lines = [];
  const log = createLogger({ level: 'info', now: () => FIXED, out: (l) => lines.push(l), file: noFile });
  log.debug('d');
  log.trace('t');
  log.info('i');
  log.warn('w');
  log.error('e');
  check('info 级：debug/trace 静默', lines.length === 3, `lines=${lines.length}`);
  check(
    'info 级：info/warn/error 都出',
    lines.some((l) => l.includes('[INFO] i')) &&
      lines.some((l) => l.includes('[WARN] w')) &&
      lines.some((l) => l.includes('[ERROR] e'))
  );
}
{
  const lines = [];
  const log = createLogger({ level: 'warn', now: () => FIXED, out: (l) => lines.push(l), file: noFile });
  log.info('i');
  log.warn('w');
  log.error('e');
  check('warn 级：info 静默', lines.length === 2 && !lines.some((l) => l.includes('[INFO]')), `lines=${lines.length}`);
}
{
  const lines = [];
  const log = createLogger({ level: 'bad-level', now: () => FIXED, out: (l) => lines.push(l), file: noFile });
  check('非法 level 回退 info', log.level === 'info', log.level);
}

// ── 3. 可调用契约（全项目零改动接入的根本） ──
{
  const a = [];
  const b = [];
  const l1 = createLogger({ level: 'info', now: () => FIXED, out: (l) => a.push(l), file: noFile });
  const l2 = createLogger({ level: 'info', now: () => FIXED, out: (l) => b.push(l), file: noFile });
  l1('msg');
  l2.info('msg');
  check('log(...) === log.info(...)', a[0] === b[0] && a[0].includes('[INFO] msg'), `${a[0]} vs ${b[0]}`);
  check('logger 本身是函数（兼容 typeof log === "function" 防御）', typeof l1 === 'function');
}

// ── 4. 文件落盘 + flush ──
{
  const dir = await mkTmp();
  const lines = [];
  const log = createLogger({
    level: 'info',
    now: () => FIXED,
    out: (l) => lines.push(l),
    file: { enabled: true, dir, retentionDays: 14 },
  });
  log('a');
  log('b');
  log('c');
  await log.flush();
  const path = join(dir, 'bot-2026-10-25.log');
  check('落盘文件名按东八区日期', existsSync(path));
  const rows = (await readFile(path, 'utf8')).trim().split('\n');
  check('flush 后文件立即可见（3 行）', rows.length === 3, `rows=${rows.length}`);
  check('文件内容与 stdout 一致', rows[0] === lines[0] && rows[2].includes('c'), rows[0]);
  await rm(dir, { recursive: true, force: true });
}

// ── 5. 日轮转：日期归属按东八区算 ──
{
  const dir = await mkTmp();
  let t = new Date('2026-10-25T15:30:00.000Z'); // 东八区当天 23:30
  const log = createLogger({
    level: 'info',
    now: () => t,
    out: () => {},
    file: { enabled: true, dir, retentionDays: 14 },
  });
  log('before midnight');
  await log.flush();
  t = new Date('2026-10-25T16:30:00.000Z'); // 东八区次日 00:30
  log('after midnight');
  await log.flush();
  check('东八区 23:30 → 当天文件', existsSync(join(dir, 'bot-2026-10-25.log')));
  check('东八区次日 00:30 → 次日文件', existsSync(join(dir, 'bot-2026-10-26.log')));
  await rm(dir, { recursive: true, force: true });
}

// ── 6. 保留期清理 ──
{
  const dir = await mkTmp();
  const oldPath = join(dir, 'bot-2026-09-01.log');
  const newPath = join(dir, `bot-${dateKey(new Date())}.log`);
  await writeFile(oldPath, 'old\n');
  const old = new Date(Date.now() - 20 * 86400000);
  await utimes(oldPath, old, old); // mtime 设为 20 天前
  await writeFile(newPath, 'new\n');
  const log = createLogger({
    level: 'info',
    now: () => new Date(),
    out: () => {},
    file: { enabled: true, dir, retentionDays: 7 },
  });
  await log.flush(); // _prepare（含 cleanup）已随 flush 完成
  check('保留期清理：删掉超期文件', !existsSync(oldPath));
  check('保留期清理：保留期内文件不动', existsSync(newPath));
  await rm(dir, { recursive: true, force: true });
}

// ── 7. 写失败隔离：绝不炸主流程 ──
{
  const dir = await mkTmp();
  const blocker = join(dir, 'not-a-dir');
  await writeFile(blocker, 'x'); // 拿文件当目录 → mkdir 失败
  const errs = [];
  const origErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => {
    errs.push(String(s));
    return true;
  };
  let threw = false;
  const out = [];
  try {
    const log = createLogger({
      level: 'info',
      now: () => FIXED,
      out: (l) => out.push(l),
      file: { enabled: true, dir: blocker },
    });
    log('still works');
    await log.flush();
  } catch {
    threw = true;
  } finally {
    process.stderr.write = origErr;
  }
  check('写失败不抛异常', !threw);
  check('写失败时 stdout 照常输出', out.length === 1, `out=${out.length}`);
  check('写失败有 stderr 告警', errs.some((s) => s.includes('[logger]')), errs.join(''));
  await rm(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
