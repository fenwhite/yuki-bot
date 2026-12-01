import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Stickers, stripStickerTokens } from '../src/infra/stickers/stickers.mjs';
import { tmpSqlite } from './helpers/tmp-sqlite.mjs';

// 自测：不依赖测试框架，只用 node:assert。
const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-stickers-'));
const dir = path.join(root, 'stickers');
mkdirSync(dir);

// 1x1 假 JPEG：内容随意，几字节即可。
const stickerFile = path.join(dir, '饿了.jpg');
writeFileSync(stickerFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

// 索引走 DocPort（file 驱动已删）
const DB = tmpSqlite('stickers-check');
const indexName = 'stickers-check-index.json';
const indexDocData = {
  version: 1,
  stickers: [
    { token: '饿了', file: '饿了.jpg', alias: ['想吃'] },
    // 下面两条应被跳过：路径穿越 + 文件缺失
    { token: '坏', file: '../outside.jpg' },
    { token: '缺', file: '不存在.jpg' },
  ],
};
await DB.doc.save(indexName, indexDocData);

const logs = [];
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

const stickers = new Stickers({
  dir,
  indexDoc: DB.doc,
  indexName,
  maxPerMessage: 1,
  log: (line) => logs.push(line),
});
await stickers.load();

const fileUrl = pathToFileURL(stickerFile).href;
const imageSegment = { type: 'image', data: { file: fileUrl } };

try {
  check('load: 只收录存在的 token/alias（2 个）', () => {
    assert.equal(stickers.size, 2);
  });

  check('load: 缺失文件与越权路径都有 WARN', () => {
    assert.ok(logs.some((line) => line.includes('[stickers] WARN: missing file')));
    assert.ok(logs.some((line) => line.includes('[stickers] WARN: unsafe file')));
  });

  check('纯文本原样返回单个 text 段', () => {
    assert.deepEqual(stickers.render('这我必吃'), [{ type: 'text', data: { text: '这我必吃' } }]);
  });

  check('空文本不产生空 text 段', () => {
    assert.deepEqual(stickers.render(''), []);
  });

  check('已知 token 变成 image + text', () => {
    assert.deepEqual(stickers.render('[表情:饿了] 这我必吃'), [
      imageSegment,
      { type: 'text', data: { text: ' 这我必吃' } },
    ]);
  });

  check('image.file 为 pathToFileURL 生成的 file:/// URL', () => {
    const [image] = stickers.render('[表情:饿了]');
    assert.equal(image.data.file, fileUrl);
    assert.ok(image.data.file.startsWith('file:///'));
  });

  check('别名同样可替换', () => {
    assert.deepEqual(stickers.render('[表情:想吃]'), [imageSegment]);
  });

  check('未知 token 原样保留', () => {
    assert.deepEqual(stickers.render('前缀[表情:不存在]后缀'), [
      { type: 'text', data: { text: '前缀[表情:不存在]后缀' } },
    ]);
  });

  check('两个 token 只替换第一个，第二个保留字面量', () => {
    assert.deepEqual(stickers.render('[表情:饿了][表情:想吃]'), [
      imageSegment,
      { type: 'text', data: { text: '[表情:想吃]' } },
    ]);
  });

  check('含 .. 的路径条目被拒绝', () => {
    assert.deepEqual(stickers.render('[表情:坏]'), [{ type: 'text', data: { text: '[表情:坏]' } }]);
    assert.equal(stickers.size, 2);
  });

  check('applyToSegments: 每条消息独立计数并保持顺序', () => {
    const applied = stickers.applyToSegments([
      ['[表情:饿了] A', 'B'],
      ['[表情:饿了][表情:想吃]'],
    ]);
    assert.deepEqual(applied, [
      [imageSegment, { type: 'text', data: { text: ' A' } }, { type: 'text', data: { text: 'B' } }],
      [imageSegment, { type: 'text', data: { text: '[表情:想吃]' } }],
    ]);
  });

  // —— 新能力：hasQuery / listAvailable / stripStickerTokens / refresh ——
  check('hasQuery: [表情:?] 命中', () => {
    assert.equal(stickers.hasQuery('说点啥[表情:?]'), true);
  });

  check('hasQuery: 全角 [表情：？] 命中', () => {
    assert.equal(stickers.hasQuery('说点啥[表情:？]'), true);
  });

  check('hasQuery: 普通 token 不命中', () => {
    assert.equal(stickers.hasQuery('说点啥[表情:饿了]'), false);
  });

  check('hasQuery: 无 token 不命中', () => {
    assert.equal(stickers.hasQuery('说点啥也没'), false);
  });

  check('hasQuery: 空文本 / null / undefined 不命中', () => {
    assert.equal(stickers.hasQuery(''), false);
    assert.equal(stickers.hasQuery(null), false);
    assert.equal(stickers.hasQuery(undefined), false);
  });

  check('listAvailable: 加载后平铺 token+别名', () => {
    const list = stickers.listAvailable();
    assert.equal(list, '饿了、想吃');
  });

  await checkAsync('listAvailable: 空索引返回空串', async () => {
    const emptyDir = path.join(root, 'empty');
    mkdirSync(emptyDir);
    const emptyName = 'empty-index.json';
    await DB.doc.save(emptyName, { version: 1, stickers: [] });
    const s = new Stickers({ dir: emptyDir, indexDoc: DB.doc, indexName: emptyName, log: () => {} });
    await s.load();
    assert.equal(s.listAvailable(), '');
  });

  check('stripStickerTokens: 剥掉所有 [表情:X]', () => {
    assert.equal(stripStickerTokens('前缀[表情:饿了]中[表情:不存在]后'), '前缀中后');
  });

  check('stripStickerTokens: 也剥不定项 ? 占位', () => {
    assert.equal(stripStickerTokens('说啥[表情:?]呢'), '说啥呢');
  });

  check('stripStickerTokens: 无 token 原样', () => {
    assert.equal(stripStickerTokens('啥也没'), '啥也没');
    assert.equal(stripStickerTokens(''), '');
    assert.equal(stripStickerTokens(null), '');
  });

  await checkAsync('refresh: 新增 token 后不重启即可见', async () => {
    // 在索引里追加一个新 token：开心 -> 饿了.jpg（复用现有文件，省得建图）
    await DB.doc.save(indexName, {
      version: 1,
      stickers: [
        { token: '饿了', file: '饿了.jpg', alias: ['想吃'] },
        { token: '开心', file: '饿了.jpg' },
      ],
    });
    const ok = await stickers.refresh();
    assert.equal(ok, true);
    assert.equal(stickers.size, 3);
    const list = stickers.listAvailable();
    assert.equal(list, '饿了、想吃、开心');
    // render 同样可见新 token
    const segs = stickers.render('[表情:开心]');
    assert.equal(segs.length, 1);
    assert.equal(segs[0].type, 'image');
    assert.equal(segs[0].data.file, fileUrl);
  });

  await checkAsync('refresh: 坏 JSON 保留旧 map + WARN', async () => {
    const before = stickers.size;
    // 塞坏 JSON 进 docs 表（模拟损坏）
    DB.storage.db.prepare('INSERT OR REPLACE INTO docs (name, json, updated_at) VALUES (?,?,?)')
      .run(indexName, '{ not json ', new Date().toISOString());
    const ok = await stickers.refresh();
    assert.equal(ok, false);
    assert.equal(stickers.size, before);
  });

  await checkAsync('refresh: 索引被删 保留旧 map + WARN', async () => {
    const before = stickers.size;
    await DB.doc.remove(indexName);
    const ok = await stickers.refresh();
    assert.equal(ok, false);
    assert.equal(stickers.size, before);
  });
} finally {
  DB.cleanup();
  rmSync(root, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`\n${failed} 项失败，${passed} 项通过`);
  process.exitCode = 1;
} else {
  console.log(`\n全部通过: ${passed}/${passed}`);
}
