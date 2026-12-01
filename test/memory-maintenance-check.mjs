/**
 * 每日维护测试（thought.md v2.4 步 7，§8.2）。
 * 覆盖：指数衰减 + faded/archived 换轨 / 时效过期 consumed(expired) /
 * LLM 归因（confirmed 同步 baseline + 归因评估行）/ LLM 失败跳过 /
 * 模式上升（同主题 ≥3 → consolidated）/ embedding 补算。
 * 运行：node test/memory-maintenance-check.mjs
 */
import { tmpSqlite, noop } from './helpers/tmp-sqlite.mjs';
import { ThoughtStore } from '../src/core/proactive/thoughts.mjs';
import { EvaluationStore } from '../src/core/proactive/evaluations.mjs';
import { ThoughtRepo } from '../src/memory/thought-repo.mjs';
import { MemoryMaintenance } from '../src/task/memory-maintenance.mjs';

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
const DAY = 24 * 3600e3;

function vecFor(text) {
  const v = new Array(1024).fill(0);
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  v[h % 1024] = 1;
  return v;
}

function mockEmbedFetch() {
  return async (url, init) => {
    const { input } = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ data: [{ embedding: vecFor(input) }] }) };
  };
}

/** mock host：Proactive 的最小切面（targets/thoughts/evaluations/runner/scheduler/log/now/cfg）。 */
function makeHost(t, { runner = null } = {}) {
  const store = new ThoughtStore({
    db: t.storage.db, qq: '111', log: noop, now: () => NOW,
    embed: { enabled: true, model: 'bge-m3', baseUrl: 'http://mock/v1', fetchImpl: mockEmbedFetch() },
  });
  const evals = new EvaluationStore({ db: t.storage.db, qq: '111', log: noop });
  return {
    targets: ['111'],
    _thoughtStore: () => store,
    _recentStore: () => ({ list: async () => [] }),
    _evalStore: () => evals,
    runner,
    scheduler: { scheduleRecurring: noop, stopAll: noop },
    log: noop,
    now: () => NOW,
    cfg: { memory: { maintenance: {}, promote: {} } },
    store,
    evals,
  };
}

async function settleStore(store) {
  for (let i = 0; i < 200 && (store._pending.size || store._backfilling); i++) {
    await new Promise((r) => setImmediate(r));
  }
}

// ============================================================
// 1. 衰减：90 天前 τ30 → strength 掉到地板 → faded
// ============================================================
{
  const t = tmpSqlite('mt1');
  const host = makeHost(t);
  const repo = new ThoughtRepo(t.storage.db);
  repo.insert({ id: 'old1', qq: '111', content: '很久以前的念头', source: 'chat', status: 'active', createdAt: NOW - 90 * DAY });
  const m = new MemoryMaintenance(host);
  const stats = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
  await m._decay('111', host.store, stats);
  const row = t.storage.db.prepare('SELECT status, strength, faded_at FROM thoughts WHERE id = ?').get('old1');
  assert('衰减后 strength 掉到地板（0.05）', Math.abs(row.strength - 0.05) < 1e-9, `strength=${row.strength}`);
  assert('低于 0.1×baseline → faded', row.status === 'faded');
  assert('faded_at 落点', row.faded_at === NOW);

  // faded 持续 max(30, τ)=30 天 → archived
  repo.markFaded('old1', NOW - 31 * DAY);
  await m._decay('111', host.store, stats);
  const row2 = t.storage.db.prepare('SELECT status FROM thoughts WHERE id = ?').get('old1');
  assert('faded 持续超期 → archived', row2.status === 'archived');
  t.cleanup();
}

// ============================================================
// 2. 时效过期 → consumed(expired)；未过期不动
// ============================================================
{
  const t = tmpSqlite('mt2');
  const host = makeHost(t);
  const repo = new ThoughtRepo(t.storage.db);
  repo.insert({ id: 'gone', qq: '111', content: '过期的时效', source: 'chat', status: 'active', createdAt: NOW - DAY, expiresAt: NOW - 3600e3 });
  repo.insert({ id: 'alive', qq: '111', content: '还没到期的时效', source: 'chat', status: 'active', createdAt: NOW - DAY, expiresAt: NOW + 3600e3 });
  const m = new MemoryMaintenance(host);
  const stats = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
  await m._audit('111', host.store, stats);
  assert('过期时效 → consumed/expired',
    t.storage.db.prepare('SELECT status, consumed_reason FROM thoughts WHERE id = ?').get('gone').consumed_reason === 'expired');
  assert('未过期时效不动', t.storage.db.prepare('SELECT status FROM thoughts WHERE id = ?').get('alive').status === 'active');
  t.cleanup();
}

// ============================================================
// 3. LLM 归因：confirmed → +0.3 且 baseline 同步 + 归因评估行
// ============================================================
{
  const t = tmpSqlite('mt3');
  const runner = {
    isCircuitOpen: () => false,
    run: async () => ({ ok: true, text: '{"feedback":"confirmed","summary":"他确认了"}' }),
  };
  const host = makeHost(t, { runner });
  const repo = new ThoughtRepo(t.storage.db);
  repo.insert({
    id: 'm1', qq: '111', content: '问他展会有没有去', source: 'chat', status: 'active',
    createdAt: NOW - 2 * DAY, baseMotivation: 3,
  });
  repo.touchMentioned('m1', NOW - DAY); // 被提及过、未归因
  const m = new MemoryMaintenance(host);
  const stats = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
  await m._audit('111', host.store, stats);
  const row = t.storage.db.prepare('SELECT user_feedback_type, user_response_summary, strength, strength_baseline FROM thoughts WHERE id = ?').get('m1');
  assert('归因记账 user_feedback_type=confirmed', row.user_feedback_type === 'confirmed');
  assert('confirmed → strength +0.3', Math.abs(row.strength - 1.3) < 1e-9, `strength=${row.strength}`);
  assert('strength 调整同步 baseline（applyAttribution 不变式）', row.strength_baseline === row.strength);
  assert('归因评估追加一行', host.evals.readAll().some((x) => x.reason === 'attribution:confirmed' && x.thoughtId === 'm1'));

  // 二次维护不重复归因（user_feedback_type 幂等标记）
  const before = host.evals.count();
  await m._audit('111', host.store, stats);
  assert('已归因条目不重复归因', host.evals.count() === before);
  t.cleanup();
}

// ============================================================
// 4. LLM 失败 → 归因跳过不炸、不记账（明日再试）
// ============================================================
{
  const t = tmpSqlite('mt4');
  const runner = { isCircuitOpen: () => false, run: async () => ({ ok: false, code: 'circuit-open' }) };
  const host = makeHost(t, { runner });
  const logs = [];
  host.log = (line) => logs.push(line);
  const repo = new ThoughtRepo(t.storage.db);
  repo.insert({ id: 'm2', qq: '111', content: '未归因念头', source: 'chat', status: 'active', createdAt: NOW - DAY });
  repo.touchMentioned('m2', NOW - 3600e3);
  const m = new MemoryMaintenance(host);
  const stats = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
  await m._audit('111', host.store, stats);
  const row = t.storage.db.prepare('SELECT user_feedback_type FROM thoughts WHERE id = ?').get('m2');
  assert('LLM 失败 → 跳过本轮（未记账，明日再试）', row.user_feedback_type === null && stats.attributed === 0);
  assert('LLM 失败 → 显式告警已打出（不再静默）',
    logs.some((l) => l.includes('***WARN') && l.includes('attribute failed') && l.includes('m2')),
    logs.join(' | '));
  t.cleanup();
}

// ============================================================
// 5. 模式上升：7 天内同主题 3 条 → consolidated + promoted_to
// ============================================================
{
  const t = tmpSqlite('mt5');
  const host = makeHost(t);
  const repo = new ThoughtRepo(t.storage.db);
  for (const [i, content] of ['乌冬一', '乌冬一', '乌冬一', '别的话题'].entries()) {
    repo.insert({ id: `p${i}`, qq: '111', content, source: 'chat', status: 'active', createdAt: NOW - DAY });
    repo.setEmbedding(`p${i}`, new Float32Array(vecFor(content)), 'bge-m3', NOW);
  }
  const m = new MemoryMaintenance(host);
  const stats = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
  await m._promote('111', host.store, stats);
  const rows = t.storage.db.prepare("SELECT id, status, promoted_to FROM thoughts ORDER BY id").all();
  assert('同主题 3 条 → consolidated', rows.filter((r) => r.id !== 'p3').every((r) => r.status === 'consolidated'));
  assert('异主题不受牵连', rows.find((r) => r.id === 'p3').status === 'active');
  assert('promoted_to 回写', rows.find((r) => r.id === 'p0').promoted_to?.startsWith('pattern_'));
  t.cleanup();
}

// ============================================================
// 6. embedding 补算：NULL 行按索引重算（迁移留空的兜底）
// ============================================================
{
  const t = tmpSqlite('mt6');
  const host = makeHost(t);
  const repo = new ThoughtRepo(t.storage.db);
  repo.insert({ id: 'novec', qq: '111', content: '迁移留空的念头', source: 'chat', status: 'active', createdAt: NOW - DAY });
  const m = new MemoryMaintenance(host);
  const stats = { decayed: 0, faded: 0, archived: 0, expired: 0, attributed: 0, promoted: 0, reembedded: 0 };
  await m._reembed(host.store, stats);
  const row = t.storage.db.prepare('SELECT embedding, embedding_model FROM thoughts WHERE id = ?').get('novec');
  assert('NULL 行补算落库', row.embedding !== null && row.embedding_model === 'bge-m3');
  assert('统计计数', stats.reembedded === 1);
  t.cleanup();
}

// ============================================================
// 7. register：maintenance.enabled=false 不注册；默认注册
// ============================================================
{
  let registered = 0;
  const sched = { scheduleRecurring: () => registered++, stopAll: noop };
  const t = tmpSqlite('mt7');
  const host = makeHost(t);
  host.scheduler = sched;
  new MemoryMaintenance(host).register();
  assert('默认注册 cron 任务', registered === 1);
  host.cfg.memory.maintenance.enabled = false;
  new MemoryMaintenance(host).register();
  assert('enabled=false 不注册', registered === 1);
  t.cleanup();
}

console.log(fail === 0 ? `\nALL PASS (${pass})` : `\n${fail} FAILED / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
