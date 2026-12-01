/**
 * 表情包自动收集自测（src/infra/sticker-collect.mjs）。
 *
 * 不依赖测试框架、不联网、不调 Ollama：
 *   - 纯函数（prefilter / parseLabel / parseStickerFlag / md5 / guessExt）直接验；
 *   - StickerIndex / PendingManifest 用 mkdtemp 的临时目录；
 *   - LabelQueue 注入假 index / 假 manifest，labelFn 全是 stub；
 *   - save() 全流程用 fetch 桩喂假图片字节，断言"该不下载时一次都不下载"。
 *
 * 覆盖点对应 docs/sticker-autocollect.md §13 测试要点 + 崩溃窗口对照表。
 */

import assert from 'node:assert';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  StickerIndex,
  PendingManifest,
  LabelQueue,
  StickerCollector,
  DailyQuota,
  prefilter,
  parseLabel,
  parseStickerFlag,
  shouldCollect,
  md5,
  guessExt,
} from '../src/infra/stickers/sticker-collect.mjs';
import { parseMessage } from '../src/define/message.mjs';
import { tmpSqlite } from './helpers/tmp-sqlite.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-sticker-collect-'));
let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等到队列里的任务全部结算完（pending 空、无在跑、无待处理）。 */
async function waitIdle(q, timeoutMs = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (q.pending.size === 0 && q.queue.length === 0 && q.running === 0) return;
    await sleep(5);
  }
  throw new Error(`waitIdle timeout (pending=${q.pending.size} queue=${q.queue.length} running=${q.running})`);
}

/** 安装 fetch 桩：返回假图片字节，并统计调用次数（用于断言"没下载"）。 */
let fetchCalls = 0;
let fetchStubBody = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  fetchCalls += 1;
  if (fetchStubBody === null) throw new Error('fetch stub: no body configured');
  return {
    ok: true,
    body: new ReadableStream({
      start(c) {
        c.enqueue(fetchStubBody);
        c.close();
      },
    }),
  };
};

// file 驱动移除后统一跑在 sqlite 临时库上
const DB = tmpSqlite('sticker-collect');
/** 直接塞一条文档（含坏 JSON）进库，替代旧版 writeFileSync。 */
const putRaw = (name, text) =>
  DB.storage.db.prepare('INSERT OR REPLACE INTO docs (name, json, updated_at) VALUES (?,?,?)')
    .run(name, text, new Date().toISOString());
const putDoc = (name, obj) => putRaw(name, JSON.stringify(obj));

/** 造一个 LogHandle 风格的 labels 审计句柄（LogPort 绑 name，替代旧版文件路径）。 */
const makeLabels = (name = 'labels-test.jsonl') => ({
  appendLine: (obj) => DB.logs.append(name, obj),
  readAll: () => DB.logs.readAll(name),
  flush: () => DB.flush(),
});

/** 造一个 StickerCollector（不联网、不调 Ollama）。 */
function makeCollector(cfg = {}, opts = {}) {
  const dir = opts.dir || path.join(root, `store-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const indexName = opts.indexName || `index-${Math.random().toString(36).slice(2)}.json`;
  const fakeStickers = {
    dir,
    indexName,
    map: new Map(opts.known || []),
  };
  const collector = new StickerCollector({
    stickers: fakeStickers,
    config: {
      stickers: { autoCollect: { enabled: true, ...cfg } },
      vision: {},
    },
    log: () => {},
    storage: DB.storage,
  });
  return collector;
}

/** 读索引文件；该文件可能从未被写过（未发生注册时合理地不存在）。 */
async function readIndex(collector) {
  await DB.flush();
  const doc = await DB.doc.load(collector.index.indexPath);
  return doc || { version: 1, stickers: [] };
}

try {
  // ─── 1. parseLabel / parseStickerFlag ────────────────────────────
  console.log('\n[1] 打标输出解析');

  check('parseLabel: 正常 sticker JSON', () => {
    const m = parseLabel('{"type":"sticker","token":"摸头开心","alias":["摸头笑"]}');
    assert.equal(m.type, 'sticker');
    assert.equal(m.token, '摸头开心');
  });

  check('parseLabel: token 前后空白被 trim', () => {
    assert.equal(parseLabel('{"type":"sticker","token":"  饿了  "}').token, '饿了');
  });

  check('parseLabel: 容忍 ```json 代码围栏', () => {
    const m = parseLabel('```json\n{"type":"sticker","token":"开心"}\n```');
    assert.equal(m.token, '开心');
  });

  check('parseLabel: 容忍前后废话（首个 {...}）', () => {
    const m = parseLabel('好的，分析结果如下：{"type":"sticker","token":"摆烂"}（仅供参考）');
    assert.equal(m.token, '摆烂');
  });

  check('parseLabel: 完全没有 JSON → 抛错', () => {
    assert.throws(() => parseLabel('这我判断不了'), /no json in label/);
  });

  check('parseLabel: 非法 JSON → 抛错', () => {
    assert.throws(() => parseLabel('{"type":"sticker",,}'), /no json in label/);
  });

  check('parseLabel: sticker 缺 token → 抛错', () => {
    assert.throws(() => parseLabel('{"type":"sticker","token":"  "}'), /sticker without token/);
  });

  check('parseLabel: token 含 [ ]（会破坏 [表情:X] 语法）→ 抛错', () => {
    assert.throws(() => parseLabel('{"type":"sticker","token":"[摸头]"}'), /bad token/);
  });

  check('parseLabel: token 超 10 字 → 抛错', () => {
    assert.throws(() => parseLabel('{"type":"sticker","token":"一二三四五六七八九十十一"}'), /bad token/);
  });

  check('parseLabel: type=other 放行（进 rejected 分支）', () => {
    assert.equal(parseLabel('{"type":"other"}').type, 'other');
  });

  check('parseStickerFlag: true / false', () => {
    assert.equal(parseStickerFlag('{"sticker": true}'), true);
    assert.equal(parseStickerFlag('{"sticker": false}'), false);
  });

  check('parseStickerFlag: 容忍围栏与废话', () => {
    assert.equal(parseStickerFlag('嗯，我看了一下```json\n{"sticker": true}\n```'), true);
  });

  check('parseStickerFlag: 非布尔 / 无 JSON → 抛错', () => {
    assert.throws(() => parseStickerFlag('{"sticker": "yes"}'), /bad sticker flag/);
    assert.throws(() => parseStickerFlag('不是表情包'), /bad sticker flag/);
  });

  // ─── 2. md5 / guessExt ───────────────────────────────────────────
  console.log('\n[2] 工具函数');

  check('md5: 16 位 hex、稳定、不同内容不同值', () => {
    const a = md5(Buffer.from('abc'));
    assert.match(a, /^[0-9a-f]{16}$/);
    assert.equal(a, md5(Buffer.from('abc')));
    assert.notEqual(a, md5(Buffer.from('abd')));
  });

  check('guessExt: 扩展名白名单', () => {
    assert.equal(guessExt('http://x/a.GIF', Buffer.alloc(0)), '.gif');
    assert.equal(guessExt('http://x/a.png', Buffer.alloc(0)), '.png');
    assert.equal(guessExt('http://x/a.webp', Buffer.alloc(0)), '.webp');
    assert.equal(guessExt('http://x/a.jpeg', Buffer.alloc(0)), '.jpeg');
  });

  check('guessExt: 剥离查询串', () => {
    assert.equal(guessExt('http://x/a.jpg?size=999&k=1', Buffer.alloc(0)), '.jpg');
  });

  check('guessExt: 无扩展名时魔数兜底（GIF/PNG）', () => {
    assert.equal(guessExt('http://x/download', Buffer.from([0x47, 0x49, 0x46, 0x38])), '.gif');
    assert.equal(guessExt('http://x/download', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0])), '.png');
  });

  check('guessExt: 认不出来回落 .jpg', () => {
    assert.equal(guessExt('http://x/download', Buffer.alloc(0)), '.jpg');
  });

  // ─── 3. prefilter（第 0 层零成本信号）────────────────────────────
  console.log('\n[3] prefilter 前置过滤');

  check('体积超过 maxPrefilterBytes → too_large_for_sticker', () => {
    const seen = new Map();
    assert.equal(
      prefilter({ fileSize: 3 * 1024 * 1024, textLen: 5, key: 'k' }, {}, seen),
      'too_large_for_sticker',
    );
    assert.equal(seen.size, 0, '被体积拦下时不该计入复用次数');
  });

  check('配文超过 maxTextLen → long_caption', () => {
    const seen = new Map();
    assert.equal(prefilter({ fileSize: 100, textLen: 40, key: 'k' }, {}, seen), 'long_caption');
  });

  check('同图第 1 次 first_seen、第 2 次放行，计数准确', () => {
    const seen = new Map();
    assert.equal(prefilter({ fileSize: 100, textLen: 5, key: 'k1' }, {}, seen), 'first_seen');
    assert.equal(prefilter({ fileSize: 100, textLen: 5, key: 'k1' }, {}, seen), null);
    assert.equal(seen.get('k1'), 2);
  });

  check('主人发的图第 1 次就放行', () => {
    const seen = new Map();
    assert.equal(prefilter({ fileSize: 100, textLen: 5, key: 'm', isMaster: true }, {}, seen), null);
    assert.equal(seen.get('m'), 1);
  });

  check('minSeenTimes=1 关闭复用闸', () => {
    const seen = new Map();
    assert.equal(prefilter({ fileSize: 100, textLen: 5, key: 'k' }, { minSeenTimes: 1 }, seen), null);
  });

  check('cfg 缺省时使用默认阈值（2MB / 30 字 / 2 次）', () => {
    const seen = new Map();
    assert.equal(prefilter({ fileSize: 2 * 1024 * 1024 + 1, textLen: 0, key: 'k' }, {}, seen), 'too_large_for_sticker');
    assert.equal(prefilter({ fileSize: 10, textLen: 30, key: 'k' }, {}, seen), 'long_caption');
    assert.equal(prefilter({ fileSize: 10, textLen: 0, key: 'k' }, {}, seen), 'first_seen');
  });

  check('无 key 时不计复用次数、直接放行', () => {
    const seen = new Map();
    assert.equal(prefilter({ fileSize: 0, textLen: 0 }, {}, seen), null);
    assert.equal(seen.size, 0);
  });

  // ─── 4. StickerIndex ─────────────────────────────────────────────
  console.log('\n[4] StickerIndex 索引注册');

  await checkAsync('追加成功 / token 撞名返回 false / alias 撞名被过滤', async () => {
    const p = 'idx1.json';
    const idx = new StickerIndex({ doc: DB.doc, name: p }, () => {});
    assert.equal(await idx.add({ token: 't1', alias: ['a1'], file: 'f1.gif' }), true);
    assert.equal(await idx.add({ token: 't1', alias: [], file: 'f2.gif' }), false, 'token 撞名应拒绝');
    assert.equal(await idx.add({ token: 't2', alias: ['a1', 'a2'], file: 'f3.gif' }), true);

    const doc = await DB.doc.load(p);
    assert.equal(doc.stickers.length, 2, '撞名那条不该落盘');
    assert.deepEqual(doc.stickers[1].alias, ['a2'], 'alias a1 已被 t1 占用，应被过滤');
  });

  await checkAsync('连续 add 不 await 也串行不丢（writeQueue）', async () => {
    const p = 'idx2.json';
    const idx = new StickerIndex({ doc: DB.doc, name: p }, () => {});
    await Promise.all([
      idx.add({ token: 'x1', alias: [], file: 'a' }),
      idx.add({ token: 'x2', alias: [], file: 'b' }),
      idx.add({ token: 'x3', alias: [], file: 'c' }),
    ]);
    const doc = await DB.doc.load(p);
    assert.equal(doc.stickers.length, 3, '并发 add 必须全部落盘');
  });

  await checkAsync('索引文件不存在 → 重建空文档', async () => {
    const idx = new StickerIndex({ doc: DB.doc, name: 'nope.json' }, () => {});
    const doc = await idx._read();
    assert.equal(doc.version, 1);
    assert.deepEqual(doc.stickers, []);
  });

  await checkAsync('索引文件损坏 → 重建空文档，不抛异常', async () => {
    const p = 'broken.json';
    putRaw(p, 'this is not json');
    const idx = new StickerIndex({ doc: DB.doc, name: p }, () => {});
    assert.deepEqual((await idx._read()).stickers, []);
  });

  // ─── 5. PendingManifest ──────────────────────────────────────────
  console.log('\n[5] PendingManifest 崩溃覆盖清单');

  await checkAsync('add / remove / clear / load 与文件内容一致', async () => {
    const p = 'pending1.json';
    const m = new PendingManifest({ doc: DB.doc, name: p });
    await m.add({ id: 'a', ext: '.gif' });
    await m.add({ id: 'b', ext: '.gif' });
    await m.remove('a');
    assert.deepEqual((await DB.doc.load(p)).items, [{ id: 'b', ext: '.gif' }]);
    await m.load();
    assert.equal(m.items.length, 1);
    await m.clear();
    assert.deepEqual(m.items, []);
    assert.deepEqual((await DB.doc.load(p)).items, []);
  });

  await checkAsync('并发 add 不丢更新（串行写链）', async () => {
    const p = 'pending2.json';
    const m = new PendingManifest({ doc: DB.doc, name: p });
    await Promise.all([
      m.add({ id: 'i1', ext: '.gif' }),
      m.add({ id: 'i2', ext: '.gif' }),
      m.add({ id: 'i3', ext: '.gif' }),
    ]);
    assert.equal(m.items.length, 3);
    assert.equal((await DB.doc.load(p)).items.length, 3);
  });

  await checkAsync('清单文件损坏 → load 当空处理', async () => {
    const p = 'pending-broken.json';
    putRaw(p, '{oops');
    const m = new PendingManifest({ doc: DB.doc, name: p });
    assert.deepEqual(await m.load(), []);
  });

  // ─── 6. LabelQueue 容量与三出口 ──────────────────────────────────
  console.log('\n[6] LabelQueue 容量与出口');

  await checkAsync('maxPending 上限：超出 enqueue 返回 false', async () => {
    const dir = path.join(root, 'q-cap');
    mkdirSync(dir, { recursive: true });
    const q = new LabelQueue({
      index: { async add() { return true; } },
      manifest: { async remove() {} },
      labels: makeLabels(),
      storeDir: dir,
      labelFn: async () => ({ type: 'sticker', token: 't', alias: [] }),
      knownIds: new Set(),
      rejectedIds: new Set(),
      opts: { concurrency: 1, maxPending: 2 },
      log: () => {},
    });
    assert.equal(q.enqueue({ id: 'a', filePath: 'x', ext: '.gif' }), true);
    assert.equal(q.enqueue({ id: 'b', filePath: 'x', ext: '.gif' }), true);
    assert.equal(q.enqueue({ id: 'c', filePath: 'x', ext: '.gif' }), false, '超过 maxPending 应拒绝');
    await waitIdle(q);
  });

  await checkAsync('重复 id 入队返回 false', async () => {
    const dir = path.join(root, 'q-dup');
    mkdirSync(dir, { recursive: true });
    const q = new LabelQueue({
      index: { async add() { return true; } },
      manifest: { async remove() {} },
      labels: makeLabels(),
      storeDir: dir,
      labelFn: async () => ({ type: 'sticker', token: 't', alias: [] }),
      knownIds: new Set(),
      rejectedIds: new Set(),
      opts: { concurrency: 1, maxPending: 5 },
      log: () => {},
    });
    assert.equal(q.enqueue({ id: 'same', filePath: 'x', ext: '.gif' }), true);
    assert.equal(q.enqueue({ id: 'same', filePath: 'x', ext: '.gif' }), false);
    await waitIdle(q);
  });

  await checkAsync('并发上限 2：慢 labelFn 下同时最多 2 个在跑', async () => {
    const dir = path.join(root, 'q-conc');
    mkdirSync(dir, { recursive: true });
    let running = 0;
    let peak = 0;
    const q = new LabelQueue({
      index: { async add() { return true; } },
      manifest: { async remove() {} },
      labels: makeLabels(),
      storeDir: dir,
      labelFn: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await sleep(30);
        running -= 1;
        return { type: 'sticker', token: 't', alias: [] };
      },
      knownIds: new Set(),
      rejectedIds: new Set(),
      opts: { concurrency: 2, maxPending: 5 },
      log: () => {},
    });
    for (const id of ['a', 'b', 'c', 'd']) q.enqueue({ id, filePath: 'x', ext: '.gif' });
    await waitIdle(q);
    assert.equal(peak, 2, `并发峰值应为 2，实际 ${peak}`);
  });

  await checkAsync('成功出口：写索引 + 写 _labels.jsonl + knownIds 增长 + 清单被清', async () => {
    const dir = path.join(root, 'q-ok');
    mkdirSync(dir, { recursive: true });
    const knownIds = new Set();
    let removed = null;
    const q = new LabelQueue({
      index: { async add(e) { assert.equal(e.token, '摸头开心'); return true; } },
      manifest: { async remove(id) { removed = id; } },
      labels: makeLabels(),
      storeDir: dir,
      labelFn: async () => ({ type: 'sticker', token: '摸头开心', alias: ['摸头笑'], caption: 'c' }),
      knownIds,
      rejectedIds: new Set(),
      opts: { concurrency: 1, maxPending: 5 },
      log: () => {},
    });
    q.enqueue({ id: 'ok1', filePath: path.join(dir, 'ok1.gif'), ext: '.gif' });
    await waitIdle(q);
    assert.equal(knownIds.has('ok1'), true, 'knownIds 应记录已入索引的 id');
    assert.equal(removed, 'ok1', 'finally 必须从清单移除 id');
    const labels = await makeLabels().readAll();
    assert.ok(labels.some((r) => String(r.token || '').includes('摸头开心')), '_labels 流水应追加打标记录');
  });

  await checkAsync('rejected 出口：文件移入 rejected/、不进索引、记入 rejectedIds', async () => {
    const dir = path.join(root, 'q-rej');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'rej1.png');
    writeFileSync(file, Buffer.from([0x89, 0x50]));
    const rejectedIds = new Set();
    const knownIds = new Set();
    const q = new LabelQueue({
      index: { async add() { throw new Error('不该调索引'); } },
      manifest: { async remove() {} },
      labels: makeLabels(),
      storeDir: dir,
      labelFn: async () => ({ type: 'other' }),
      knownIds,
      rejectedIds,
      opts: { concurrency: 1, maxPending: 5 },
      log: () => {},
    });
    q.enqueue({ id: 'rej1', filePath: file, ext: '.png' });
    await waitIdle(q);
    assert.equal(existsSync(file), false, '原位置文件应被移走');
    assert.equal(existsSync(path.join(dir, 'rejected', 'rej1.png')), true, '应移入 rejected/');
    assert.equal(rejectedIds.has('rej1'), true);
    assert.equal(knownIds.size, 0, 'rejected 不该进索引集合');
  });

  await checkAsync('失败出口：labelFn 抛错 → 删文件 + 清清单', async () => {
    const dir = path.join(root, 'q-fail');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'fail1.gif');
    writeFileSync(file, Buffer.from([0x47, 0x49]));
    let removed = null;
    const q = new LabelQueue({
      index: { async add() { return true; } },
      manifest: { async remove(id) { removed = id; } },
      labels: makeLabels(),
      storeDir: dir,
      labelFn: async () => { throw new Error('ollama down'); },
      knownIds: new Set(),
      rejectedIds: new Set(),
      opts: { concurrency: 1, maxPending: 5 },
      log: () => {},
    });
    q.enqueue({ id: 'fail1', filePath: file, ext: '.gif' });
    await waitIdle(q);
    assert.equal(existsSync(file), false, '失败即丢弃：文件应被删除');
    assert.equal(removed, 'fail1', '失败也要从清单移除');
  });

  await checkAsync('token 撞名（index.add 返回 false）→ 删文件', async () => {
    const dir = path.join(root, 'q-dup-token');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'dup1.gif');
    writeFileSync(file, Buffer.from([0x47, 0x49]));
    const q = new LabelQueue({
      index: { async add() { return false; } },
      manifest: { async remove() {} },
      labels: makeLabels(),
      storeDir: dir,
      labelFn: async () => ({ type: 'sticker', token: '撞名', alias: [] }),
      knownIds: new Set(),
      rejectedIds: new Set(),
      opts: { concurrency: 1, maxPending: 5 },
      log: () => {},
    });
    q.enqueue({ id: 'dup1', filePath: file, ext: '.gif' });
    await waitIdle(q);
    assert.equal(existsSync(file), false, 'token 撞名应按失败处理，删除文件');
  });

  // ─── 7. StickerCollector.save 全流程（fetch 桩，不联网）─────────
  console.log('\n[7] save 全流程');

  await checkAsync('prefilter 拦下时不发起任何下载', async () => {
    fetchCalls = 0;
    fetchStubBody = Buffer.from('x');
    const c = makeCollector({ minSeenTimes: 1, maxPrefilterBytes: 10 });
    const r = await c.save('http://x/a.gif', { fileSize: 999, key: 'no-dl' });
    assert.equal(r.dropped, true);
    assert.equal(r.reason, 'too_large_for_sticker');
    assert.equal(fetchCalls, 0, '前置过滤必须在下载之前完成');
  });

  await checkAsync('队列满时不发起任何下载（先判容量再下载）', async () => {
    fetchCalls = 0;
    fetchStubBody = Buffer.from('x');
    const c = makeCollector({ minSeenTimes: 1, maxPending: 0 });
    const r = await c.save('http://x/a.gif', { key: 'full' });
    assert.equal(r.dropped, true);
    assert.equal(r.reason, 'queue_full');
    assert.equal(fetchCalls, 0, '队列满了就不该下载');
  });

  await checkAsync('正常保存：落盘 + 清单 + 打标后入索引 + 清单清空', async () => {
    fetchCalls = 0;
    fetchStubBody = Buffer.from('normal-image-bytes');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5 });
    // 用可控的两段式：直接替换队列的 labelFn，避免真的调 Ollama
    c.queue.labelFn = async () => ({ type: 'sticker', token: '测试表情', alias: ['别名'] });

    const id = md5(fetchStubBody);
    const r = await c.save('http://x/a.gif', { key: 'normal' });
    assert.equal(r.saved, true);
    assert.equal(r.id, id);
    assert.equal(fetchCalls, 1, '应只下载一次');

    const file = path.join(c.dir, `${id}.gif`);
    assert.equal(existsSync(file), true, '文件应平铺落在 stickers 目录');

    await waitIdle(c.queue);
    const doc = await readIndex(c);
    assert.equal(doc.stickers.length, 1, '索引应新增一条');
    assert.equal(doc.stickers[0].token, '测试表情');
    assert.equal(doc.stickers[0].file, `${id}.gif`, '索引 file 应为平铺名');
    assert.equal(c.manifest.items.length, 0, '结算后清单必须清空');
    assert.equal(c.knownIds.has(id), true);
  });

  await checkAsync('同内容第二次 → dedup skip，不重复下载打标', async () => {
    fetchStubBody = Buffer.from('dedup-image');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5 });
    c.queue.labelFn = async () => ({ type: 'sticker', token: '去重表情', alias: [] });
    const id = md5(fetchStubBody);
    c.knownIds.add(id); // 模拟已在索引中
    const r = await c.save('http://x/a.gif', { key: 'dedup' });
    assert.equal(r.skipped, true);
    assert.equal(r.id, id);
    assert.equal((await readIndex(c)).stickers.length, 0, 'dedup 不该新增索引条目');
  });

  await checkAsync('判为非表情包 → 移入 rejected/，索引不变', async () => {
    fetchStubBody = Buffer.from('not-a-sticker');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5 });
    c.queue.labelFn = async () => ({ type: 'other' });
    const id = md5(fetchStubBody);
    const r = await c.save('http://x/b.png', { key: 'rejected' });
    assert.equal(r.saved, true);
    await waitIdle(c.queue);
    assert.equal(existsSync(path.join(c.dir, 'rejected', `${id}.png`)), true, '应移入 rejected/');
    assert.equal(existsSync(path.join(c.dir, `${id}.png`)), false);
    assert.equal(c.rejectedIds.has(id), true);
    assert.equal((await readIndex(c)).stickers.length, 0, '非表情包不该进索引');
    assert.equal(c.manifest.items.length, 0, '清单应清空');
  });

  await checkAsync('打标失败 → 文件删除、清单清空（失败即丢弃）', async () => {
    fetchStubBody = Buffer.from('will-fail');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5 });
    c.queue.labelFn = async () => { throw new Error('label error'); };
    const id = md5(fetchStubBody);
    const r = await c.save('http://x/c.gif', { key: 'fail' });
    assert.equal(r.saved, true);
    await waitIdle(c.queue);
    assert.equal(existsSync(path.join(c.dir, `${id}.gif`)), false, '失败必须删文件');
    assert.equal(c.manifest.items.length, 0, '清单应清空');
  });

  await checkAsync('enqueue 失败（入队被拒）→ 回滚清单并删文件', async () => {
    fetchStubBody = Buffer.from('enqueue-fail');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5 });
    const id = md5(fetchStubBody);
    // 模拟"容量检查已通过，但真正入队那一刻被拒"的窄窗口
    c.queue.enqueue = () => false;
    const r = await c.save('http://x/d.gif', { key: 'enq' });
    assert.equal(r.dropped, true);
    assert.equal(r.reason, 'enqueue_failed');
    assert.equal(existsSync(path.join(c.dir, `${id}.gif`)), false, '入队失败要删掉刚写的文件');
    assert.equal(c.manifest.items.length, 0, '清单要回滚');
  });

  // ─── 8. cleanup 崩溃窗口（对照文档崩溃窗口表）──────────────────
  console.log('\n[8] cleanup 崩溃窗口');

  await checkAsync('清单有 id + 文件在 + 未入索引 → 删除', async () => {
    const c = makeCollector();
    writeFileSync(path.join(c.dir, 'orphan1.gif'), Buffer.from('x'));
    c.manifest.items = [{ id: 'orphan1', ext: '.gif' }];
    await c.cleanup();
    assert.equal(existsSync(path.join(c.dir, 'orphan1.gif')), false, '崩溃遗留应被清理');
    assert.equal(c.manifest.items.length, 0, '清理后清单复位');
  });

  await checkAsync('清单有 id + 已入索引 → 保留（注册后、清清单前崩溃）', async () => {
    const c = makeCollector();
    writeFileSync(path.join(c.dir, 'indexed1.gif'), Buffer.from('x'));
    c.knownIds.add('indexed1');
    c.manifest.items = [{ id: 'indexed1', ext: '.gif' }];
    await c.cleanup();
    assert.equal(existsSync(path.join(c.dir, 'indexed1.gif')), true, '已入索引的文件绝不能删');
    assert.equal(c.manifest.items.length, 0);
  });

  await checkAsync('清单有 id + 文件已不在（rejected/失败路径崩溃）→ 不报错', async () => {
    const c = makeCollector();
    c.manifest.items = [{ id: 'gone1', ext: '.gif' }];
    await c.cleanup(); // 文件不存在
    assert.equal(c.manifest.items.length, 0);
  });

  await checkAsync('清单为空 → 不动任何文件（人工未登记文件绝对安全）', async () => {
    const c = makeCollector();
    const manual = path.join(c.dir, '人工未登记.jpg');
    writeFileSync(manual, Buffer.from('manual'));
    await c.cleanup();
    assert.equal(existsSync(manual), true, '清单外文件必须原样保留');
  });

  await checkAsync('混合场景：只清未入索引的，已入索引的保留', async () => {
    const c = makeCollector();
    writeFileSync(path.join(c.dir, 'keep.gif'), Buffer.from('k'));
    writeFileSync(path.join(c.dir, 'drop.gif'), Buffer.from('d'));
    c.knownIds.add('keep');
    c.manifest.items = [{ id: 'keep', ext: '.gif' }, { id: 'drop', ext: '.gif' }];
    await c.cleanup();
    assert.equal(existsSync(path.join(c.dir, 'keep.gif')), true);
    assert.equal(existsSync(path.join(c.dir, 'drop.gif')), false);
  });

  // ─── 9. 崩溃恢复集成：留清单重启 → init() 清掉 ────────────────
  console.log('\n[9] 崩溃恢复集成');

  await checkAsync('上次崩溃遗留清单 + 孤儿文件 → init() 清理并复位', async () => {
    const dir = path.join(root, 'crash-store');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'leftover.gif'), Buffer.from('left'));
    // 遗留清单写进库（StickerCollector 的清单名固定 stickers/_pending.json）
    putRaw('stickers/_pending.json', JSON.stringify({ items: [{ id: 'leftover', ext: '.gif' }] }));

    const collector = new StickerCollector({
      stickers: { dir, indexName: 'crash-index.json', map: new Map() },
      config: { stickers: { autoCollect: { enabled: true } }, vision: {} },
      log: () => {},
      storage: DB.storage,
    });
    await collector.init();

    assert.equal(existsSync(path.join(dir, 'leftover.gif')), false, '重启应清掉遗留');
    assert.deepEqual(
      (await DB.doc.load('stickers/_pending.json')).items,
      [],
      '清单应复位为空',
    );
  });

  await checkAsync('init() 播种 rejectedIds（rejected/ 已有文件不再重复打标）', async () => {
    const dir = path.join(root, 'rejected-seed');
    mkdirSync(path.join(dir, 'rejected'), { recursive: true });
    writeFileSync(path.join(dir, 'rejected', 'known-bad.png'), Buffer.from('bad'));
    const collector = new StickerCollector({
      stickers: { dir, indexName: 'rejected-index.json', map: new Map() },
      config: { stickers: { autoCollect: { enabled: true } }, vision: {} },
      log: () => {},
      storage: DB.storage,
    });
    await collector.init();
    assert.equal(collector.rejectedIds.has('known-bad'), true, '应扫 rejected/ 播种');
  });

  await checkAsync('knownIds 从索引播种（启动时 map 里的文件 id）', async () => {
    const dir = path.join(root, 'seed-known');
    mkdirSync(dir, { recursive: true });
    const collector = new StickerCollector({
      stickers: {
        dir,
        indexName: 'seed-known-index.json',
        map: new Map([['摸头', path.join(dir, 'abc123.jpg')]]),
      },
      config: { stickers: { autoCollect: { enabled: true } }, vision: {} },
      log: () => {},
      storage: DB.storage,
    });
    assert.equal(collector.knownIds.has('abc123'), true, '应从 map 的文件名播种去重集合');
  });

  await checkAsync('enabled=false 时 save 直接跳过', async () => {
    fetchCalls = 0;
    const collector = new StickerCollector({
      stickers: { dir: path.join(root, 'off'), indexName: 'off-index.json', map: new Map() },
      config: { stickers: { autoCollect: { enabled: false } }, vision: {} },
      log: () => {},
      storage: DB.storage,
    });
    const r = await collector.save('http://x/a.gif', {});
    assert.equal(r.skipped, true);
    assert.equal(r.reason, 'disabled');
    assert.equal(fetchCalls, 0);
  });

  // ─── 10. shouldCollect（收集链路独立准入，v4）───────────────────
  console.log('\n[10] shouldCollect 独立准入（不看 atSelf / 权限 / seen）');

  const baseParsed = {
    userId: 10001,
    kind: 'group',
    groupId: 555,
    images: [{ url: 'http://x/a.gif', file: 'a.gif', fileSize: 12345 }],
  };
  const baseConfig = { blockedUsers: [999], allowedGroups: [555] };

  check('shouldCollect: parsed 为 null → unparseable', () => {
    assert.equal(shouldCollect(null, baseConfig, 1), 'unparseable');
  });

  check('shouldCollect: 自己发的图 → self（数字/字符串 selfId 都认）', () => {
    assert.equal(shouldCollect({ ...baseParsed, userId: 777 }, baseConfig, 777), 'self');
    assert.equal(shouldCollect({ ...baseParsed, userId: 777 }, baseConfig, '777'), 'self');
  });

  check('shouldCollect: 黑名单 → blocked-user', () => {
    assert.equal(shouldCollect({ ...baseParsed, userId: 999 }, baseConfig, 777), 'blocked-user');
  });

  check('shouldCollect: 非白名单群 → group-not-allowed', () => {
    assert.equal(shouldCollect({ ...baseParsed, groupId: 666 }, baseConfig, 777), 'group-not-allowed');
  });

  check('shouldCollect: 无图 → no-image', () => {
    assert.equal(shouldCollect({ ...baseParsed, images: [] }, baseConfig, 777), 'no-image');
  });

  check('shouldCollect: 群内带图且未 @ bot → 放行（本次改造的核心）', () => {
    const parsed = { ...baseParsed, atSelf: false, atAll: false };
    assert.equal(shouldCollect(parsed, baseConfig, 777), null);
  });

  check('shouldCollect: 私聊无 private 权限也放行（不看权限）', () => {
    const parsed = { ...baseParsed, kind: 'private', groupId: null };
    assert.equal(shouldCollect(parsed, baseConfig, 777), null);
  });

  check('shouldCollect: selfId 为 null 时不判 self', () => {
    assert.equal(shouldCollect({ ...baseParsed, userId: 777 }, baseConfig, null), null);
  });

  check('shouldCollect + parseMessage: 不 @ bot 的群图片消息被放行', () => {
    const event = {
      post_type: 'message',
      message_type: 'group',
      self_id: 777,
      user_id: 10001,
      group_id: 555,
      message_id: 1,
      message: [{ type: 'image', data: { url: 'http://x/a.gif', file: 'a.gif', file_size: 12345 } }],
      sender: { nickname: '路人' },
    };
    const parsed = parseMessage(event, event.self_id, { perms: null, limits: {} });
    assert.ok(parsed, 'parseMessage 应解析成功');
    assert.equal(parsed.atSelf, false, '这条消息确实没 @ bot');
    assert.equal(shouldCollect(parsed, baseConfig, event.self_id), null, '没 @ bot 也该收');
  });

  check('shouldCollect + parseMessage: bot 自己发的图被拦（OneBot 回显）', () => {
    const event = {
      post_type: 'message',
      message_type: 'group',
      self_id: 777,
      user_id: 777,
      group_id: 555,
      message_id: 2,
      message: [{ type: 'image', data: { url: 'http://x/b.gif', file: 'b.gif' } }],
      sender: { nickname: 'bot' },
    };
    const parsed = parseMessage(event, event.self_id, { perms: null, limits: {} });
    assert.equal(shouldCollect(parsed, baseConfig, event.self_id), 'self');
  });

  const COLLECT_LIMITS = { maxBytes: 20 * 1024 * 1024, maxImages: 10 }; // 与 index.mjs 保持一致

  check('COLLECT_LIMITS: 超过 20MB 的图在 parseMessage 阶段就被过滤', () => {
    const event = {
      post_type: 'message',
      message_type: 'group',
      self_id: 777,
      user_id: 10001,
      group_id: 555,
      message_id: 3,
      message: [{ type: 'image', data: { url: 'http://x/big.gif', file: 'big.gif', file_size: 25 * 1024 * 1024 } }],
      sender: { nickname: '路人' },
    };
    const parsed = parseMessage(event, event.self_id, { perms: null, limits: COLLECT_LIMITS });
    assert.equal(parsed.images.length, 0, '硬上限之外的图不该进入收集');
    assert.equal(parsed.totalImages, 1);
    assert.equal(shouldCollect(parsed, baseConfig, event.self_id), 'no-image');
  });

  check('COLLECT_LIMITS: 单条消息最多 10 张（防刷屏打爆队列）', () => {
    const message = [];
    for (let i = 0; i < 15; i += 1) {
      message.push({ type: 'image', data: { url: `http://x/${i}.gif`, file: `${i}.gif`, file_size: 1000 } });
    }
    const event = {
      post_type: 'message',
      message_type: 'group',
      self_id: 777,
      user_id: 10001,
      group_id: 555,
      message_id: 4,
      message,
      sender: { nickname: '路人' },
    };
    const parsed = parseMessage(event, event.self_id, { perms: null, limits: COLLECT_LIMITS });
    assert.equal(parsed.images.length, 10, '应截断到 10 张');
    assert.equal(parsed.totalImages, 15);
  });

  check('COLLECT_LIMITS: 2MB 的图仍进 images（交给 prefilter 判体积）', () => {
    const event = {
      post_type: 'message',
      message_type: 'group',
      self_id: 777,
      user_id: 10001,
      group_id: 555,
      message_id: 5,
      message: [{ type: 'image', data: { url: 'http://x/m.gif', file: 'm.gif', file_size: 3 * 1024 * 1024 } }],
      sender: { nickname: '路人' },
    };
    const parsed = parseMessage(event, event.self_id, { perms: null, limits: COLLECT_LIMITS });
    assert.equal(parsed.images.length, 1, '3MB 图应进入 images，由 prefilter 拦');
    assert.equal(
      prefilter({ fileSize: parsed.images[0].fileSize, textLen: 0, key: 'm.gif' }, { minSeenTimes: 1 }, new Map()),
      'too_large_for_sticker'
    );
  });

  // ─── 11. DailyQuota（每日入库配额，v4）──────────────────────────
  console.log('\n[11] DailyQuota 每日配额');

  const todayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  await checkAsync('DailyQuota: 未达上限放行，hit 累加到上限', async () => {
    const q = new DailyQuota({ doc: DB.doc, name: 'q1.json' }, { cap: 2, log: () => {} });
    assert.equal(q.available(), true);
    assert.equal(q.hit(), true);
    assert.equal(q.hit(), true);
    assert.equal(q.available(), false);
    assert.equal(q.hit(), false, '达上限后 hit 返回 false');
    await q.flush();
  });

  await checkAsync('DailyQuota: cap<=0 表示不限', async () => {
    const q = new DailyQuota({ doc: DB.doc, name: 'q0.json' }, { cap: 0, log: () => {} });
    for (let i = 0; i < 100; i += 1) q.hit();
    assert.equal(q.available(), true);
    await q.flush();
  });

  await checkAsync('DailyQuota: 跨天自动重置（注入 now）', async () => {
    let now = new Date('2026-10-24T10:00:00');
    const q = new DailyQuota({ doc: DB.doc, name: 'q2.json' }, { cap: 2, log: () => {}, now: () => now });
    q.hit();
    q.hit();
    assert.equal(q.available(), false);
    now = new Date('2026-10-25T10:00:00');
    assert.equal(q.available(), true, '跨天后应重置');
    assert.equal(q.count, 0);
    await q.flush();
  });

  await checkAsync('DailyQuota: load 读回同日计数；跨天文件视为 0', async () => {
    const p = 'q3.json';
    putDoc(p, { date: todayKey(), count: 5 });
    assert.equal((await new DailyQuota({ doc: DB.doc, name: p }, { log: () => {} }).load()).count, 5, '同日应读回计数');

    putDoc(p, { date: '2000-01-01', count: 5 });
    assert.equal((await new DailyQuota({ doc: DB.doc, name: p }, { log: () => {} }).load()).count, 0, '跨天文件应视为 0');
  });

  await checkAsync('DailyQuota: flush 落盘后可被 load 读回', async () => {
    const p = 'q4.json';
    const q = new DailyQuota({ doc: DB.doc, name: p }, { cap: 20, log: () => {} });
    q.hit();
    q.hit();
    await q.flush();
    assert.equal((await new DailyQuota({ doc: DB.doc, name: p }, { log: () => {} }).load()).count, 2);
  });

  await checkAsync('dailyCap 达上限 → save 返回 daily_cap，一次都不下载', async () => {
    fetchCalls = 0;
    fetchStubBody = Buffer.from('cap-test');
    const c = makeCollector({ minSeenTimes: 1, dailyCap: 1 });
    c.quota.hit(); // 打满
    const r = await c.save('http://x/cap.gif', { key: 'cap' });
    assert.equal(r.dropped, true);
    assert.equal(r.reason, 'daily_cap');
    assert.equal(fetchCalls, 0, '配额满时不该下载');
    assert.equal(c.seenTimes.get('cap'), undefined, '配额满时不该累加复用计数');
    await c.quota.flush();
  });

  await checkAsync('配额只被真正入库占用：rejected 不占', async () => {
    fetchStubBody = Buffer.from('quota-rejected');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5, dailyCap: 5 });
    c.queue.labelFn = async () => ({ type: 'other' });
    await c.save('http://x/q.png', { key: 'qr' });
    await waitIdle(c.queue);
    assert.equal(c.quota.count, 0, '判为非表情包不该占配额');
  });

  await checkAsync('配额只被真正入库占用：打标失败不占', async () => {
    fetchStubBody = Buffer.from('quota-failed');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5, dailyCap: 5 });
    c.queue.labelFn = async () => {
      throw new Error('label error');
    };
    await c.save('http://x/qf.png', { key: 'qf' });
    await waitIdle(c.queue);
    assert.equal(c.quota.count, 0, '打标失败不该占配额');
  });

  await checkAsync('入库成功 → 配额 +1', async () => {
    fetchStubBody = Buffer.from('quota-ok');
    const c = makeCollector({ minSeenTimes: 1, concurrency: 1, maxPending: 5, dailyCap: 5 });
    c.queue.labelFn = async () => ({ type: 'sticker', token: '配额图', alias: [] });
    await c.save('http://x/q2.png', { key: 'qok' });
    await waitIdle(c.queue);
    assert.equal(c.quota.count, 1, '入库成功应占 1 个配额');
    await c.quota.flush();
  });
} finally {
  globalThis.fetch = realFetch;
  DB.cleanup();
  rmSync(root, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} 项失败，${passed} 项通过`);
  process.exitCode = 1;
} else {
  console.log(`\n全部通过: ${passed}/${passed}`);
}
