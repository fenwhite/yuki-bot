/**
 * 记忆库测试（thought.md v2.4 步 1：主库内 typed 表 + ThoughtStore table 后端）。
 * 覆盖：DDL 幂等自举 / 行↔对象映射往返 / status 归一化 / 门面契约冻结 /
 * FIFO / maxAge / 跨实例持久化 / BLOB 偏移 / 去重语句排除时效条目 / qq 隔离。
 * 运行：node test/memory-db-check.mjs
 */
import { tmpSqlite, noop } from './helpers/tmp-sqlite.mjs';
import { ensureMemorySchema } from '../src/memory/db.mjs';
import { ThoughtRepo, rowToObj } from '../src/memory/thought-repo.mjs';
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

// ============================================================
// 1. DDL 幂等自举
// ============================================================
{
  const t = tmpSqlite('mem1');
  ensureMemorySchema(t.storage.db);
  ensureMemorySchema(t.storage.db); // 重复调用无害
  const tables = t.storage.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert('typed 表已建（thoughts/evaluations）', tables.includes('thoughts') && tables.includes('evaluations'));
  assert('端口三表共存（同库不同表）', tables.includes('docs') && tables.includes('logs') && tables.includes('log_seq'));
  const idx = t.storage.db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
    .all()
    .map((r) => r.name);
  assert('三个索引齐（pool/pending/mention）',
    idx.includes('idx_thoughts_pool') && idx.includes('idx_thoughts_pending') && idx.includes('idx_thoughts_mention'));

  // v2.7（docs/event-type-plan.md §3.1）：event_type 列 + 老库缺列补列
  const cols = t.storage.db.prepare('PRAGMA table_info(thoughts)').all().map((c) => c.name);
  assert('event_type 列存在', cols.includes('event_type'));
  assert('event_type 可空（NULL = 未标注）',
    t.storage.db.prepare('PRAGMA table_info(thoughts)').all().find((c) => c.name === 'event_type')?.notnull === 0);

  // 模拟老库：删掉列再 ensure 一次，应当补回（ADD COLUMN 无 IF NOT EXISTS，靠 pragma）
  const db2 = tmpSqlite('mem1-oldlib');
  ensureMemorySchema(db2.storage.db);
  db2.storage.db.exec('ALTER TABLE thoughts DROP COLUMN event_type');
  assert('老库缺列时确实没有 event_type',
    !db2.storage.db.prepare('PRAGMA table_info(thoughts)').all().map((c) => c.name).includes('event_type'));
  ensureMemorySchema(db2.storage.db);
  assert('缺列 ALTER 补回 event_type（幂等，pragma 检查）',
    db2.storage.db.prepare('PRAGMA table_info(thoughts)').all().map((c) => c.name).includes('event_type'));

  // 换库：确认新库 DDL 里没有 embed_header_version（header 路线已否决，方案 §3.4）
  assert('无 embed_header_version 列（header 路线不落地）',
    !cols.includes('embed_header_version'));

  t.cleanup();
  db2.cleanup();
}

// ============================================================
// 2. repo 行 ↔ 对象映射往返（snake_case ↔ camelCase，ISO ↔ ms，JSON 列）
// ============================================================
{
  const t = tmpSqlite('mem2');
  const repo = new ThoughtRepo(t.storage.db);
  const obj = {
    id: 't_x1', qq: '111', content: '内容', source: 'chat', status: 'logged',
    baseMotivation: 3, createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 3600e3).toISOString(),
    metadata: { fromSession: 'private:111', noteRaw: ':: note=内容' },
    mergedFrom: [{ id: 't_old', content: '旧表述' }],
    links: ['t_old'],
  };
  repo.insert(obj);
  const back = repo.get('t_x1');
  assert('id/qq/content/source 往返', back.id === 't_x1' && back.qq === '111' && back.content === '内容' && back.source === 'chat');
  assert('status 归一化：表 active → 对外 logged', back.status === 'logged');
  assert('baseMotivation 往返', back.baseMotivation === 3);
  assert('createdAt 是 ISO（表存 ms）', back.createdAt === new Date(NOW).toISOString());
  assert('expiresAt 往返（ISO）', back.expiresAt === new Date(NOW + 3600e3).toISOString());
  assert('metadata JSON 反序列化', back.metadata?.fromSession === 'private:111');
  assert('mergedFrom/links 反序列化', back.mergedFrom[0]?.id === 't_old' && back.links[0] === 't_old');
  assert('L4 默认值（strength 1.0 / importance 0.5 / decayTau 30）',
    back.strength === 1.0 && back.importance === 0.5 && back.decayTau === 30);
  assert('未设置的列为 null（consumedAt / supersededBy / embeddingModel）',
    back.consumedAt === null && back.supersededBy === null && back.embeddingModel === null);

  // 表内列名抽检（snake_case 落库）
  const raw = t.storage.db.prepare("SELECT base_motivation, created_at, expires_at, merged_from FROM thoughts WHERE id='t_x1'").get();
  assert('表列 snake_case + ms epoch', raw.base_motivation === 3 && raw.created_at === NOW && raw.expires_at === NOW + 3600e3);
  assert('merged_from 落库为 JSON 串', typeof raw.merged_from === 'string' && JSON.parse(raw.merged_from)[0].id === 't_old');

  // 重复 insert 同 id → 幂等不炸
  repo.insert(obj);
  assert('重复 insert 同 id 幂等（迁移脚本依赖）', repo.countByQq('111') === 1);
  t.cleanup();
}

// ============================================================
// 3. ThoughtStore table 后端：契约冻结 + list/markOldestActed
// ============================================================
{
  const t = tmpSqlite('mem3');
  const s = new ThoughtStore({ db: t.storage.db, qq: '111', log: noop, now: () => NOW });
  const a = s.add({ content: '第一条', source: 'chat', qq: '111', metadata: { fromSession: 'x' } });
  const b = s.add({ content: '第二条', source: 'heartbeat', qq: '111', baseMotivation: 4 });

  assert('add 返回 9 契约字段（B0 冻结，L4 列不外泄）',
    Object.keys(a).sort().join(',') === 'baseMotivation,content,createdAt,id,metadata,qq,source,status,supersededBy');
  assert('status 对外 logged', a.status === 'logged');
  assert('list(logged) 两条且升序', s.list('logged').length === 2 && s.list('logged')[0].id === a.id);
  assert('list(active) 等价 logged（归一化）', s.list('active').length === 2);

  const acted = s.markOldestActed();
  assert('markOldestActed 标 oldest', acted.id === a.id && acted.status === 'acted');
  assert('markOldestActed 带 consumedReason=mentioned', acted.consumedReason === 'mentioned');
  assert('list(logged) 只剩一条', s.list('logged').length === 1 && s.list('logged')[0].id === b.id);
  assert('list(acted) 可见', s.list('acted').length === 1);

  // 表里落的是 storage 值 + consumed_reason
  const raw = t.storage.db.prepare('SELECT status, consumed_reason FROM thoughts WHERE id = ?').get(a.id);
  assert('表值 consumed + reason=mentioned', raw.status === 'consumed' && raw.consumed_reason === 'mentioned');
  t.cleanup();
}

// ============================================================
// 4. FIFO + maxAge（table 后端，表是权威源）
// ============================================================
{
  const t = tmpSqlite('mem4');
  const s = new ThoughtStore({ db: t.storage.db, qq: '111', maxItems: 3, log: noop, now: () => NOW });
  for (let i = 1; i <= 5; i++) s.add({ content: `念头${i}`, source: 'chat', qq: '111' });
  assert('FIFO 丢最旧（剩 3 条）', s.list().length === 3);
  assert('留下最新 3 条', s.list().map((x) => x.content).join(',') === '念头3,念头4,念头5');
  assert('表里也只有 3 条（表镜像一致）',
    t.storage.db.prepare("SELECT COUNT(*) c FROM thoughts WHERE qq='111'").get().c === 3);

  const now2 = NOW + 8 * 24 * 3600 * 1000;
  const s2 = new ThoughtStore({ db: t.storage.db, qq: '111', maxItems: 3, maxAgeDays: 7, log: noop, now: () => now2 });
  s2.add({ content: '新鲜念头', source: 'chat', qq: '111' });
  await s2.load(); // load 触发 _cleanup：老于 7 天的全删
  const left = s2.list().map((x) => x.content);
  assert('maxAge 过期清掉（只剩新鲜的）', left.length === 1 && left[0] === '新鲜念头');
  assert('表同步删除', t.storage.db.prepare("SELECT COUNT(*) c FROM thoughts WHERE qq='111'").get().c === 1);
  t.cleanup();
}

// ============================================================
// 5. 跨实例持久化（typed 表天然落盘，无需手工 write）
// ============================================================
{
  const t = tmpSqlite('mem5');
  const s1 = new ThoughtStore({ db: t.storage.db, qq: '111', log: noop, now: () => NOW });
  s1.add({ content: '持久化念头', source: 'chat', qq: '111', baseMotivation: 4 });
  const s2 = new ThoughtStore({ db: t.storage.db, qq: '111', log: noop, now: () => NOW });
  await s2.load();
  assert('load 恢复条目', s2.list().length === 1);
  assert('load 恢复字段（含 baseMotivation）',
    s2.list()[0].content === '持久化念头' && s2.list()[0].baseMotivation === 4);
  t.cleanup();
}

// ============================================================
// 6. qq 隔离 + load 兼容旧数据列
// ============================================================
{
  const t = tmpSqlite('mem6');
  const sA = new ThoughtStore({ db: t.storage.db, qq: 'A', log: noop, now: () => NOW });
  const sB = new ThoughtStore({ db: t.storage.db, qq: 'B', log: noop, now: () => NOW });
  sA.add({ content: 'A 的念头', source: 'chat', qq: 'A' });
  sB.add({ content: 'B 的念头', source: 'chat', qq: 'B' });
  assert('qq 隔离：A 看不到 B', sA.list().length === 1 && sA.list()[0].content === 'A 的念头');
  assert('qq 隔离：B 看不到 A', sB.list().length === 1 && sB.list()[0].content === 'B 的念头');

  // add 时 entry 未带 qq → 用构造的 qq（per-user 门面不再依赖调用方传）
  const sC = new ThoughtStore({ db: t.storage.db, qq: 'C', log: noop, now: () => NOW });
  const c = sC.add({ content: 'C 默认 qq', source: 'chat' });
  assert('entry 缺 qq 时用构造 qq', c.qq === 'C');
  t.cleanup();
}

// ============================================================
// 7. BLOB 偏移坑：vecToBlob/blobToVec 往返（Float32Array 精度 + byteOffset）
// ============================================================
{
  const t = tmpSqlite('mem7');
  const repo = new ThoughtRepo(t.storage.db);
  // 非零 byteOffset 的 buffer（模拟 Node 内存池共享场景）
  const pool = new Float32Array(2048);
  for (let i = 0; i < 1024; i++) pool[512 + i] = i / 1024 - 0.5;
  const vec = pool.subarray(512, 512 + 1024);
  repo.insert({ id: 'v1', qq: '111', content: 'x', source: 'chat', status: 'logged', createdAt: NOW });
  repo.setEmbedding('v1', vec, 'bge-m3', NOW);
  const raw = t.storage.db.prepare('SELECT embedding, embedding_model, embedding_at FROM thoughts WHERE id = ?').get('v1');
  assert('BLOB 落库字节数 = 1024×4', raw.embedding.length === 4096);
  assert('embedding_model 记录（混模校验判据）', raw.embedding_model === 'bge-m3');
  const back = ThoughtRepo.blobToVec(raw.embedding);
  assert('往返后长度 1024', back.length === 1024);
  let ok = true;
  for (let i = 0; i < 1024; i++) if (back[i] !== vec[i]) { ok = false; break; }
  assert('逐元素相等（含非零 byteOffset 源）', ok);
  t.cleanup();
}

// ============================================================
// 8. 去重语句（v2.5）：任何时效条目都不进，无论过没过期
// ============================================================
{
  const t = tmpSqlite('mem8');
  const repo = new ThoughtRepo(t.storage.db);
  const mk = (id, expiresAt, withVec = true) => {
    repo.insert({
      id, qq: '111', content: `c-${id}`, source: 'chat', status: 'logged',
      createdAt: NOW, expiresAt,
    });
    if (withVec) repo.setEmbedding(id, new Float32Array(1024), 'bge-m3', NOW);
  };
  mk('plain', null);                                   // 普通条目 → 应进
  mk('future', NOW + 3600e3);                          // 未过期时效 → 排除
  mk('past', NOW - 3600e3);                            // 已过期时效 → 也排除（v2.5 关键差异）
  mk('novector', null, false);                         // 无向量 → 排除
  mk('consolidated', null);                            // consolidated → 应进
  t.storage.db.prepare("UPDATE thoughts SET status='consolidated' WHERE id='consolidated'").run();

  const ids = repo.dedupCandidatesRaw('111', 'self').map((r) => r.id).sort();
  assert('去重候选只含无时效 + 有向量', ids.join(',') === 'consolidated,plain');
  assert('excludeId 生效', repo.dedupCandidatesRaw('111', 'plain').map((r) => r.id).join(',') === 'consolidated');
  t.cleanup();
}

// ============================================================
// 9. （已移除）旧的 KV 逃生舱并存测试：kv 后端已删，统一走 typed 表。
// ============================================================

console.log(fail === 0 ? `\nALL PASS (${pass})` : `\n${fail} FAILED / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
