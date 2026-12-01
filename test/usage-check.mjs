// 额度逻辑单测：不触碰生产 data 目录（sqlite 临时库）。
import { tmpSqlite } from './helpers/tmp-sqlite.mjs';
import { UsageStore } from '../src/utils/usage.mjs';

const t = tmpSqlite('usage');
const s = new UsageStore({ doc: t.doc, name: 'usage.json' });
await s.load();

const assert = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!cond) process.exitCode = 1;
};

assert(s.total === 0, 'initial total 0');
assert(s.check(1, 100, 50) === null, 'initial check null');

await s.add(1, 60);
assert(s.total === 60, 'total after 60', `total=${s.total}`);
assert(s.usedBy(1) === 60, 'user1 used 60');
assert(s.check(1, 100, 50) === 'user', 'user1 hits per-user cap');
assert(s.check(2, 100, 50) === null, 'user2 still ok');

await s.add(1, 50);
assert(s.total === 110, 'total after +50', `total=${s.total}`);
assert(s.check(2, 100, 50) === 'global', 'global cap hit');

// 重新加载应保留当天数据
await t.flush();
const s2 = new UsageStore({ doc: t.doc, name: 'usage.json' });
await s2.load();
assert(s2.total === 110, 'reload keeps total', `total=${s2.total}`);
assert(s2.usedBy(1) === 110, 'reload keeps user1');
t.cleanup();
