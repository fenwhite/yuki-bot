/**
 * 记忆迁移测试（thought.md v2.4 步 2/3）：scripts/migrate-memory.mjs 的主逻辑。
 * 覆盖：KV → 表灌入 / status 映射（acted→consumed+mentioned）/ qq 自带优先 /
 * 旧源改名留档（docs + logs + log_seq）/ 幂等跳过 / dry-run 不写 / 归档目录来源。
 * 运行：node test/memory-migrate-check.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tmpSqlite, noop } from './helpers/tmp-sqlite.mjs';
import { migrateMemory } from '../scripts/migrate-memory.mjs';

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

const NOW = '2026-10-27T12:00:00.000Z';
const QQ = '1001';
const THOUGHTS_NAME = `proactive/users/${QQ}/thoughts.json`;
const EVALS_NAME = `proactive/users/${QQ}/evaluations.jsonl`;

/** 造旧形态：docs 一行 thoughts.json（items 带 acted/logged/缺 qq 条目）+ logs 流 + state。 */
function seedLegacy(t) {
  const items = [
    { id: 't_a', content: '已说过的', source: 'chat', qq: QQ, createdAt: NOW, baseMotivation: null, status: 'acted', supersededBy: null, metadata: { noteRaw: 'x' } },
    { id: 't_b', content: '活跃的', source: 'heartbeat', createdAt: NOW, baseMotivation: 3, status: 'logged', supersededBy: null, metadata: null }, // 缺 qq → name 兜底
    { id: 't_bad', content: '坏时间', source: 'chat', qq: QQ, createdAt: 'not-a-date', status: 'logged', metadata: null },
  ];
  t.storage.db.prepare('INSERT INTO docs (name, json, updated_at) VALUES (?, ?, ?)')
    .run(THOUGHTS_NAME, JSON.stringify({ items }), new Date().toISOString());
  t.storage.db.prepare('INSERT INTO docs (name, json, updated_at) VALUES (?, ?, ?)')
    .run(`proactive/users/${QQ}/state.json`, JSON.stringify({ lastProactiveAt: 1793000000000 }), new Date().toISOString());
  const ins = t.storage.db.prepare('INSERT INTO logs (name, seq, json, at) VALUES (?, ?, ?, ?)');
  ins.run(EVALS_NAME, 1, JSON.stringify({ thoughtId: 't_a', tickId: 'k1', evaluatedAt: NOW, motivation: 4, reason: 'L3 simple kernel', dp: 1, finalScore: 4 }), NOW);
  ins.run(EVALS_NAME, 2, '{ broken', NOW); // 坏行 → 跳过不炸
  t.storage.db.prepare('INSERT INTO log_seq (name, next) VALUES (?, ?)').run(EVALS_NAME, 2);
}

// ============================================================
// 1. 灌表 + 映射 + 留档
// ============================================================
{
  const t = tmpSqlite('mig1');
  seedLegacy(t);
  const r = migrateMemory({ db: t.storage.db, ts: 'TS1', log: noop });

  assert('返回统计', r.thoughts === 2 && r.evals === 1 && r.renamed.length === 1, JSON.stringify(r));
  const rows = t.storage.db.prepare('SELECT * FROM thoughts ORDER BY id').all();
  assert('成功条目入库（坏 createdAt 跳过）', rows.length === 2);
  const a = rows.find((x) => x.id === 't_a');
  const b = rows.find((x) => x.id === 't_b');
  assert('acted → consumed + reason=mentioned', a.status === 'consumed' && a.consumed_reason === 'mentioned');
  assert('consumed_at ≈ state.lastProactiveAt', a.consumed_at === 1793000000000);
  assert('logged → active', b.status === 'active');
  assert('qq 自带优先 / 缺失时 name 兜底', a.qq === QQ && b.qq === QQ);
  assert('created_at 转 ms', b.created_at === Date.parse(NOW));
  assert('embedding 留 NULL（迁移不调 ollama）', a.embedding === null && b.embedding === null);

  const evals = t.storage.db.prepare('SELECT * FROM evaluations ORDER BY seq').all();
  assert('评估 1 行（坏 json 跳过）', evals.length === 1);
  assert('评估 json 原样留档', JSON.parse(evals[0].json).thoughtId === 't_a' && evals[0].thought_id === 't_a');

  assert('旧 thoughts 行已改名留档',
    t.storage.db.prepare('SELECT COUNT(*) c FROM docs WHERE name = ?').get(`${THOUGHTS_NAME}.migrated-TS1`).c === 1);
  assert('原 name 已无行（不出现两份）',
    t.storage.db.prepare('SELECT COUNT(*) c FROM docs WHERE name = ?').get(THOUGHTS_NAME).c === 0);
  assert('旧 evaluations 流已改名（logs + log_seq）',
    t.storage.db.prepare('SELECT COUNT(*) c FROM logs WHERE name = ?').get(`${EVALS_NAME}.migrated-TS1`).c === 2 &&
    t.storage.db.prepare('SELECT next FROM log_seq WHERE name = ?').get(`${EVALS_NAME}.migrated-TS1`)?.next === 2);

  // ThoughtStore 能读到迁移数据（门面接得上）
  const { ThoughtStore } = await import('../src/core/proactive/thoughts.mjs');
  const s = new ThoughtStore({ db: t.storage.db, qq: QQ, log: noop });
  await s.load();
  assert('ThoughtStore.list(logged) 只见活跃条目（acted 已流转）',
    s.list('logged').length === 1 && s.list('logged')[0].id === 't_b');
  assert('ThoughtStore.list(acted) 可见迁移的 consumed', s.list('acted').length === 1 && s.list('acted')[0].id === 't_a');
  t.cleanup();
}

// ============================================================
// 2. 幂等：thoughts 有数据 → 整体跳过
// ============================================================
{
  const t = tmpSqlite('mig2');
  seedLegacy(t);
  migrateMemory({ db: t.storage.db, ts: 'TS2', log: noop });
  const r2 = migrateMemory({ db: t.storage.db, ts: 'TS3', log: noop });
  assert('第二次跑跳过（幂等）', r2.thoughts === 0);
  assert('表内仍是 2 条', t.storage.db.prepare('SELECT COUNT(*) c FROM thoughts').get().c === 2);
  assert('不再重复改名', t.storage.db.prepare('SELECT COUNT(*) c FROM docs WHERE name LIKE ?').get(`%migrated-TS3%`).c === 0);
  t.cleanup();
}

// ============================================================
// 3. dry-run：只统计不写
// ============================================================
{
  const t = tmpSqlite('mig3');
  seedLegacy(t);
  const r = migrateMemory({ db: t.storage.db, dryRun: true, ts: 'TS4', log: noop });
  assert('dry-run 返回标记', r.dryRun === true);
  assert('未写 thoughts 表', t.storage.db.prepare('SELECT COUNT(*) c FROM thoughts').get().c === 0);
  assert('未写 evaluations 表', t.storage.db.prepare('SELECT COUNT(*) c FROM evaluations').get().c === 0);
  assert('旧源未改名', t.storage.db.prepare('SELECT COUNT(*) c FROM docs WHERE name = ?').get(THOUGHTS_NAME).c === 1);
  t.cleanup();
}

// ============================================================
// 4. --from 归档目录：读文件灌表，不动库内 docs/logs
// ============================================================
{
  const t = tmpSqlite('mig4');
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-mig-arch-'));
  const qqDir = join(dir, 'proactive', 'users', '2002');
  mkdirSync(qqDir, { recursive: true });
  writeFileSync(join(qqDir, 'thoughts.json'), JSON.stringify({
    items: [{ id: 't_arch', content: '归档念头', source: 'chat', qq: '2002', createdAt: NOW, status: 'logged', metadata: null }],
  }));
  writeFileSync(join(qqDir, 'evaluations.jsonl'), `${JSON.stringify({ thoughtId: 't_arch', tickId: 'k9', evaluatedAt: NOW, motivation: 2, dp: 1, finalScore: 2 })}\n`);

  const r = migrateMemory({ db: t.storage.db, fromDir: dir, ts: 'TS5', log: noop });
  assert('归档来源灌表成功', r.thoughts === 1 && r.evals === 1);
  assert('归档来源不改库内 docs/logs（没有旧源行可改）', r.renamed.length === 0);
  assert('表内容正确',
    t.storage.db.prepare("SELECT content FROM thoughts WHERE id='t_arch'").get()?.content === '归档念头');
  t.cleanup();
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail === 0 ? `\nALL PASS (${pass})` : `\n${fail} FAILED / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
