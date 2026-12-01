/**
 * 记忆回填管线测试（thought.md v2.4 步 4 / v2.5 修正）。
 * 覆盖：单飞（连续 add 只跑一个回填循环）/ 去重强化方案 B（content 不动、
 * mergedFrom 留档、superseded 退出活跃池）/ 时效条目双侧排除 / 无向量模式 /
 * embed 失败容错 / 低分不合并。
 * 运行：node test/memory-write-check.mjs
 */
import { tmpSqlite, noop } from './helpers/tmp-sqlite.mjs';
import { ThoughtStore } from '../src/core/proactive/thoughts.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function assert(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`[PASS] ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const NOW = 1700000000000;

/** 确定性向量：同内容同向量（cosine=1.0），不同内容近似正交（cosine≈0）。 */
function vecFor(text) {
  const v = new Array(1024).fill(0);
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  v[h % 1024] = 1;
  return v;
}

/** mock /v1/embeddings：记录调用、返回 content 决定的向量。 */
function mockFetch(calls) {
  return async (url, init) => {
    const { input } = JSON.parse(init.body);
    calls.push(input);
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [{ embedding: vecFor(input) }] }),
    };
  };
}

/** 等回填排空（单飞循环结束 + pending 清空）。 */
async function settle(s) {
  for (let i = 0; i < 200 && (s._pending.size || s._backfilling); i++) {
    await new Promise((r) => setImmediate(r));
  }
}

const embedCfg = (fetchImpl, over = {}) => ({
  enabled: true,
  model: 'bge-m3',
  baseUrl: 'http://mock/v1',
  dedupThreshold: 0.85,
  fetchImpl,
  ...over,
});

// ============================================================
// 1. 单飞：连写三条只跑一个回填循环，无重复 embed
// ============================================================
{
  const t = tmpSqlite('wf1');
  const calls = [];
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch(calls)),
  });
  s.add({ content: '甲', source: 'chat', qq: '111' });
  s.add({ content: '乙', source: 'chat', qq: '111' });
  s.add({ content: '丙', source: 'chat', qq: '111' });
  assert('单飞：只有第一个 add 启动了循环（_backfilling=true）', s._backfilling === true);
  await settle(s);
  assert('embed 恰好 3 次（每条一次，不重复）', calls.length === 3, `calls=${calls.length}`);
  assert('三条向量都落库',
    t.storage.db.prepare("SELECT COUNT(*) c FROM thoughts WHERE embedding IS NOT NULL").get().c === 3);
  assert('回填结束标记复位', s._backfilling === false && s._pending.size === 0);
  t.cleanup();
}

// ============================================================
// 2. 去重强化（方案 B）：cosine ≥ 0.85 → candidate superseded，best 强化留档
// ============================================================
{
  const t = tmpSqlite('wf2');
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch([])),
  });
  const first = s.add({ content: '他讨厌被催', source: 'chat', qq: '111' });
  await settle(s);
  const dup = s.add({ content: '他讨厌被催', source: 'heartbeat', qq: '111', baseMotivation: 3 });
  await settle(s);

  const rawFirst = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(first.id);
  const rawDup = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(dup.id);
  assert('重复条目标 superseded（不 DELETE，id 不悬空）', rawDup.status === 'superseded' && rawDup.superseded_by === first.id);
  assert('best.content 不动（B0 冻结）', rawFirst.content === '他讨厌被催');
  assert('best 强化：strength +0.2', rawFirst.strength === 1.2 && rawFirst.strength_baseline === 1.2);
  assert('best.importance 取 max', rawFirst.importance === 0.5);
  assert('candidate 原文进 merged_from 留档',
    JSON.parse(rawFirst.merged_from).some((m) => m.id === dup.id && m.content === '他讨厌被催'));
  assert('superseded 行退出活跃池（list 不含）', s.list('logged').length === 1 && s.list('logged')[0].id === first.id);
  assert('superseded 行库内状态', s.repo.get(dup.id).status === 'superseded');
  t.cleanup();
}

// ============================================================
// 2b. 去重 + event_type（v2.7，方案 §3.3）
//
// 规则：两侧都有**真实** et 且不同 → 不合并；未标注 / fallback 值 → 退回纯 cosine。
// 正反两侧都要测——这条规则是双刃剑：LLM 把本该同类的两条标成不同值，
// 本该合并的就不会合并了（当前全池唯一 >0.85 的那对是两条西红柿炒蛋）。
// 注意：mock 向量下同 content = cosine 1.0，远超 0.85 门槛，
// 所以"有没有合并"完全由 et 规则决定。
// ============================================================
{
  // ── 正向：不同 et → **不**合并（保护共享专名但功能不同的念头）──
  const t = tmpSqlite('wf2b');
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch([])),
  });
  const a = s.add({ content: '他给我起名叫 yuki', source: 'chat', qq: '111', eventType: 'naming' });
  await settle(s);
  const b = s.add({ content: '他给我起名叫 yuki', source: 'heartbeat', qq: '111', eventType: 'calling' });
  await settle(s);
  assert('et 不同 → 不合并（新行仍是 active）',
    t.storage.db.prepare('SELECT status FROM thoughts WHERE id=?').get(b.id).status === 'active');
  assert('et 不同 → 旧行不被强化（strength 保持 1.0）',
    t.storage.db.prepare('SELECT strength FROM thoughts WHERE id=?').get(a.id).strength === 1.0);
  assert('et 不同 → 两条都在活跃池', s.list('logged').length === 2);
  assert('et 落库（naming / calling）',
    t.storage.db.prepare('SELECT event_type FROM thoughts WHERE id=?').get(a.id).event_type === 'naming' &&
    t.storage.db.prepare('SELECT event_type FROM thoughts WHERE id=?').get(b.id).event_type === 'calling');
  t.cleanup();
}
{
  // ── 反向：相同 et → **照常**合并（防规则把去重整个废掉）──
  const t = tmpSqlite('wf2c');
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch([])),
  });
  const a = s.add({ content: '答应给他的西红柿炒蛋方子', source: 'chat', qq: '111', eventType: 'plan.promise' });
  await settle(s);
  const b = s.add({ content: '答应给他的西红柿炒蛋方子', source: 'heartbeat', qq: '111', eventType: 'plan.promise' });
  await settle(s);
  assert('et 相同 → 照常合并（新行 superseded）',
    t.storage.db.prepare('SELECT status FROM thoughts WHERE id=?').get(b.id).status === 'superseded');
  assert('et 相同 → 旧行强化 +0.2',
    t.storage.db.prepare('SELECT strength FROM thoughts WHERE id=?').get(a.id).strength === 1.2);
  // v2.7：merged_from 留档带上 eventType（否则类型信息随合并消失）
  assert('merged_from 留档含 eventType',
    JSON.parse(t.storage.db.prepare('SELECT merged_from FROM thoughts WHERE id=?').get(a.id).merged_from)
      .some((m) => m.id === b.id && m.eventType === 'plan.promise'));
  t.cleanup();
}
{
  // ── 边界：未标注 / fallback 值 → 退回纯 cosine，**不阻断**去重 ──
  const t = tmpSqlite('wf2d');
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch([])),
  });
  // ① 两侧都未标注（存量数据回填前的常态）→ 照旧合并
  const a = s.add({ content: '他昨天熬到三点', source: 'chat', qq: '111' });
  await settle(s);
  const b = s.add({ content: '他昨天熬到三点', source: 'chat', qq: '111' });
  await settle(s);
  assert('两侧都未标注 → 退回纯 cosine，照旧合并',
    t.storage.db.prepare('SELECT status FROM thoughts WHERE id=?').get(b.id).status === 'superseded');

  // ② 两个不同的 fallback 值（src.chat / src.heartbeat）不代表类型不同 → 仍合并
  const c = s.add({ content: '他想学做菜', source: 'chat', qq: '111', eventType: 'src.chat' });
  await settle(s);
  const d = s.add({ content: '他想学做菜', source: 'heartbeat', qq: '111', eventType: 'src.heartbeat' });
  await settle(s);
  assert('两个不同 fallback 值 → 视为都未标注，仍合并',
    t.storage.db.prepare('SELECT status FROM thoughts WHERE id=?').get(d.id).status === 'superseded');

  // ③ 一侧真实 et、一侧未标注 → 退回纯 cosine，仍合并
  const e = s.add({ content: '他在忙行程', source: 'chat', qq: '111', eventType: 'daily.plan' });
  await settle(s);
  const f = s.add({ content: '他在忙行程', source: 'chat', qq: '111' });
  await settle(s);
  assert('一侧标注一侧未标注 → 退回纯 cosine，仍合并',
    t.storage.db.prepare('SELECT status FROM thoughts WHERE id=?').get(f.id).status === 'superseded');
  t.cleanup();
}

// ============================================================
// 3. 时效条目排除（v2.5 双侧）：candidate 时效不合并；best 时效也不合并
// ============================================================
{
  const t = tmpSqlite('wf3');
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch([])),
  });
  // 3a. candidate 是时效条目（expiresAt 在未来）→ 不合并进普通条目
  const plain = s.add({ content: '晚饭吃什么', source: 'chat', qq: '111' });
  await settle(s);
  const timely = s.add({ content: '晚饭吃什么', source: 'heartbeat', qq: '111', expiresAt: NOW + 3600e3 });
  await settle(s);
  const rawPlain = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(plain.id);
  const rawTimely = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(timely.id);
  assert('时效 candidate 不合并（plain 不被强化）', rawPlain.strength === 1.0 && rawPlain.merged_from === '[]');
  assert('时效 candidate 本身不 superseded', rawTimely.status === 'active');

  // 3b. best 是时效条目 → 也不合并（dedupPoolStmt expires_at IS NULL，v2.5）
  const timely2 = s.add({ content: '周末去哪玩', source: 'chat', qq: '111', expiresAt: NOW + 86400e3 });
  await settle(s);
  const plain2 = s.add({ content: '周末去哪玩', source: 'chat', qq: '111' });
  await settle(s);
  const rawTimely2 = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(timely2.id);
  const rawPlain2 = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(plain2.id);
  assert('时效 best 不被强化（strength 仍 1.0）', rawTimely2.strength === 1.0 && rawTimely2.merged_from === '[]');
  assert('plain2 不 superseded（没有可合并对象）', rawPlain2.status === 'active');
  t.cleanup();
}

// ============================================================
// 4. 低分不合并：不同内容近似正交，各自独立
// ============================================================
{
  const t = tmpSqlite('wf4');
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch([])),
  });
  const a = s.add({ content: '他喜欢乌冬', source: 'chat', qq: '111' });
  const b = s.add({ content: '完全另一件事', source: 'chat', qq: '111' });
  await settle(s);
  const rawA = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(a.id);
  const rawB = t.storage.db.prepare('SELECT * FROM thoughts WHERE id = ?').get(b.id);
  assert('低分两条各自 active', rawA.status === 'active' && rawB.status === 'active');
  t.cleanup();
}

// ============================================================
// 5. 无向量模式：embed.enabled=false → 零调用、向量全 NULL
// ============================================================
{
  const t = tmpSqlite('wf5');
  const calls = [];
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(mockFetch(calls), { enabled: false }),
  });
  s.add({ content: '无向量', source: 'chat', qq: '111' });
  await settle(s);
  assert('零 embed 调用', calls.length === 0);
  assert('embedding 全 NULL（维护任务可后补重算）',
    t.storage.db.prepare('SELECT COUNT(*) c FROM thoughts WHERE embedding IS NOT NULL').get().c === 0);
  assert('add/list 正常（门面行为不变）', s.list().length === 1);
  t.cleanup();
}

// ============================================================
// 6. embed 失败容错：HTTP 500 → 留 NULL 不炸，后续照常
// ============================================================
{
  const t = tmpSqlite('wf6');
  let n = 0;
  const s = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: embedCfg(async () => ({ ok: false, status: 500, json: async () => ({}) })),
  });
  const a = s.add({ content: '第一条', source: 'chat', qq: '111' });
  await settle(s);
  assert('失败留 NULL、不抛', t.storage.db.prepare('SELECT embedding FROM thoughts WHERE id = ?').get(a.id).embedding === null);
  const b = s.add({ content: '第二条', source: 'chat', qq: '111' });
  await settle(s);
  assert('失败后回填循环复位（_backfilling=false）', s._backfilling === false);
  assert('后续条目照常入库', t.storage.db.prepare('SELECT COUNT(*) c FROM thoughts').get().c === 2);
  t.cleanup();
}

console.log(fail === 0 ? `\nALL PASS (${pass})` : `\n${fail} FAILED / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
