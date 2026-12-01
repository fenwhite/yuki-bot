/**
 * 存储契约测试（storage-plan §3.2 五条硬性语义）。
 * file 驱动已删除，只跑 SqliteDriver——防"接口长一样、语义各不同"。
 * 运行：node test/storage-conformance-check.mjs
 */
import { rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSqliteStorage } from '../src/store/drivers/sqlite.mjs';
import { assertDocPort, assertLogPort, DocHandle, LogHandle } from '../src/store/ports.mjs';
import { docHandle, logHandle } from '../src/store/ports.mjs';
import { SessionStore } from '../src/store/sessions.mjs';
import { UsageStore } from '../src/utils/usage.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tmpDir = join(__dirname, 'tmp-storage-conformance');

let pass = 0;
let fail = 0;
function assert(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`[PASS] ${name}`);
  } else {
    fail++;
    console.log(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
const noop = () => {};

rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(tmpDir, { recursive: true });

/** 单驱动跑一组用例（sqlite）。 */
async function forSqlite(label, fn) {
  const sqlitePath = join(tmpDir, 'sqlite', 'bot.sqlite');
  mkdirSync(join(tmpDir, 'sqlite'), { recursive: true });
  const storage = createSqliteStorage({ path: sqlitePath, dataDir: join(tmpDir, 'sqlite'), log: noop });
  try {
    await fn('sqlite', storage);
  } catch (e) {
    assert(`${label} [sqlite] 不抛异常`, false, e.message);
  }
  storage.close?.();
}

// ============================================================
// 0. 端口自检
// ============================================================
{
  const s = createSqliteStorage({ path: join(tmpDir, 'port-check', 'bot.sqlite'), dataDir: join(tmpDir, 'port-check'), log: noop });
  mkdirSync(join(tmpDir, 'port-check'), { recursive: true });
  assert('assertDocPort 过', assertDocPort(s.doc) === s.doc);
  assert('assertLogPort 过', assertLogPort(s.logs) === s.logs);
  let threw = false;
  try {
    assertDocPort({ load: () => {} });
  } catch {
    threw = true;
  }
  assert('assertDocPort 缺 save 抛错', threw);
  s.close?.();
}

// ============================================================
// 1. Doc：load/save/roundtrip + 不存在 → null + 坏数据 → null
// ============================================================
await forSqlite('doc roundtrip', async (kind, storage) => {
  const name = 'unit/doc-a.json';
  assert(`[${kind}] load 不存在 → null`, (await storage.doc.load(name)) === null);
  await storage.doc.save(name, { hello: 'world', n: 1, arr: [1, 2] });
  await storage.doc.flush();
  const back = await storage.doc.load(name);
  assert(
    `[${kind}] save → load 一致`,
    JSON.stringify(back) === JSON.stringify({ hello: 'world', n: 1, arr: [1, 2] })
  );
  await storage.doc.save(name, { replaced: true });
  await storage.doc.flush();
  const back2 = await storage.doc.load(name);
  assert(`[${kind}] save 整替`, back2?.replaced === true && back2.hello === undefined);
});

// ============================================================
// 2. 原子性：sqlite 事务（验证最终态干净）
// ============================================================
await forSqlite('atomic', async (kind, storage) => {
  const name = 'unit/atomic.json';
  for (let i = 0; i < 15; i++) storage.doc.save(name, { i });
  await storage.doc.flush();
  const back = await storage.doc.load(name);
  assert(`[${kind}] 并发 15 次 save 收敛`, back !== null && typeof back.i === 'number');
});

// ============================================================
// 3. 串行写：同 name 高并发 append 不丢不乱
// ============================================================
await forSqlite('serial append', async (kind, storage) => {
  const name = 'unit/log-a.jsonl';
  const N = 30;
  for (let i = 0; i < N; i++) storage.logs.append(name, { i });
  await storage.logs.flush();
  const rows = await storage.logs.readAll(name);
  assert(`[${kind}] append ${N} 条全收到`, rows.length === N, `got=${rows.length}`);
  assert(
    `[${kind}] append 顺序保持`,
    rows.every((r, idx) => r.i === idx),
    `rows=${JSON.stringify(rows.map((r) => r.i))}`
  );
});

// ============================================================
// 4. 失败降级 + load 容错：name 路径穿越拒绝
// ============================================================
await forSqlite('reject traversal', async (kind, storage) => {
  let threw = false;
  try {
    storage.doc.save('../escape.json', { x: 1 });
    await storage.doc.flush();
  } catch {
    threw = true;
  }
  assert(`[${kind}] name 路径穿越被拒（同步抛）`, threw);
  assert(`[${kind}] 穿越 name load → null`, (await storage.doc.load('../escape.json').catch(() => null)) === null);
});

// ============================================================
// 5. remove
// ============================================================
await forSqlite('remove', async (kind, storage) => {
  const name = 'unit/gone.json';
  await storage.doc.save(name, { x: 1 });
  await storage.doc.flush();
  await storage.doc.remove(name);
  await storage.doc.flush();
  assert(`[${kind}] remove 后 load → null`, (await storage.doc.load(name)) === null);
});

// ============================================================
// 6. DocHandle / LogHandle 兼容面（域 Store 持有的句柄）
// ============================================================
await forSqlite('handles', async (kind, storage) => {
  const d = new DocHandle(storage.doc, 'unit/handle.json');
  await d.write({ ok: 1 });
  await d.flush();
  assert(`[${kind}] DocHandle.read`, (await d.read())?.ok === 1);
  const l = new LogHandle(storage.logs, 'unit/handle.jsonl');
  await l.appendLine({ a: 1 });
  await l.appendLine({ a: 2 });
  await l.flush();
  const rows = await l.readAll();
  assert(`[${kind}] LogHandle.readAll`, rows.length === 2 && rows[1].a === 2);
});

// ============================================================
// 7. ports：doc+name 签名（file 驱动已移除，无 {path} 旧签名）
// ============================================================
await forSqlite('ports', async (kind, storage) => {
  const viaPort = docHandle({ doc: storage.doc, name: 'deep/x.json' });
  await viaPort.write({ p: 1 });
  await viaPort.flush();
  assert('ports: doc+name 写后读回', (await viaPort.read())?.p === 1);
  let threw = false;
  try {
    docHandle({ name: 'x.json' }); // 缺 doc → 抛 TypeError
  } catch {
    threw = true;
  }
  assert('ports: 缺 doc 抛错（path 不再支持）', threw);
});

// ============================================================
// 8. 域 Store：SessionStore / UsageStore 在 sqlite 上跑通
// ============================================================
{
  const sqlitePath = join(tmpDir, 'domain', 'bot.sqlite');
  mkdirSync(join(tmpDir, 'domain'), { recursive: true });
  const st = createSqliteStorage({ path: sqlitePath, dataDir: join(tmpDir, 'domain'), log: noop });

  const sessions = new SessionStore({ doc: st.doc, name: 'sessions.json', log: noop });
  await sessions.load();
  await sessions.set('111', 'sess-1');
  await sessions.set('tool:222', 'sess-2');
  const sessions2 = new SessionStore({ doc: st.doc, name: 'sessions.json', log: noop });
  await sessions2.load();
  assert('SessionStore@sqlite 往返', sessions2.get('111') === 'sess-1' && sessions2.get('tool:222') === 'sess-2');
  await sessions2.clear();
  const sessions3 = new SessionStore({ doc: st.doc, name: 'sessions.json', log: noop });
  await sessions3.load();
  assert('SessionStore.clear@sqlite', sessions3.map.size === 0);

  const usage = new UsageStore({ doc: st.doc, name: 'usage.json', log: noop });
  await usage.load();
  await usage.add('111', 50);
  await usage.add('111', 25);
  const usage2 = new UsageStore({ doc: st.doc, name: 'usage.json', log: noop });
  await usage2.load();
  assert('UsageStore@sqlite 往返', usage2.total === 75 && usage2.usedBy('111') === 75);

  st.close();
}

console.log(fail === 0 ? `\nALL PASS (${pass})` : `\n${fail} FAILED / ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
