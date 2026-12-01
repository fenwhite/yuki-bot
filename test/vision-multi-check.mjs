// 多图视觉链路测试（图文同窗 + 多图描述）
//   - visionLimits：只给 maxBytes——数量截断上移到 router，段解析层不截
//   - parseSegments：只排体积、不截数量；rejectedImages 语义 = 图太大
//   - MergeWindow：窗口内多条消息的图片全部聚合（此前 {...first} 只留首条，后续图静默丢失）
//   - Vision.describe：多图遍历、部分失败 ok:true + failed 计数、全失败 reason 归并
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSegments, visionLimits } from '../src/define/message.mjs';
import { MergeWindow } from '../src/middleware/merge-window.mjs';
import { Vision } from '../src/infra/vision.mjs';
import { Router } from '../src/core/router.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(__dirname, '..', 'config.json'), 'utf8'));

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`[PASS] ${name}`);
  } else {
    fail++;
    console.log(`[FAIL] ${name} ${detail}`);
  }
}
const noopLog = () => {};

// --- 1. 段解析层：只排体积，不截数量 ---
{
  const limits = visionLimits({ vision: { maxBytes: 1024, maxImages: 1 } });
  check('visionLimits 不返回 maxImages', !('maxImages' in limits), `keys=${Object.keys(limits)}`);
  check('visionLimits 返回 maxBytes', limits.maxBytes === 1024, `got=${limits.maxBytes}`);

  const three = parseSegments([imgSeg('a'), imgSeg('b'), imgSeg('c')], limits);
  check('3 张图不被数量截断（maxImages 在 config 里是 1 也不截）', three.images.length === 3, `got=${three.images.length}`);
  check('3 张图 totalImages=3', three.totalImages === 3, `got=${three.totalImages}`);
  check('3 张图 rejectedImages=0', three.rejectedImages === 0, `got=${three.rejectedImages}`);

  const big = parseSegments([imgSeg('a', 2048), imgSeg('b'), imgSeg('c')], visionLimits({ vision: { maxBytes: 1024 } }));
  check('1 张超体积：images 剩 2', big.images.length === 2, `got=${big.images.length}`);
  check('1 张超体积：rejectedImages=1（语义=太大）', big.rejectedImages === 1, `got=${big.rejectedImages}`);
  check('1 张超体积：totalImages 仍是 3', big.totalImages === 3, `got=${big.totalImages}`);
}

// --- 2. MergeWindow：窗口内多条消息的图片聚合 ---
{
  const got = [];
  const mw = new MergeWindow({
    config: { mergeWindowMs: 1000 },
    log: noopLog,
    onReady: (m) => got.push(m),
  });
  // 第一条：连发 2 张，其中 1 张太大被段解析排掉
  mw.push(mwHit('第一条', [{ url: 'http://x/1.png' }], 2, 11));
  // 第二条：2 张都正常
  mw.push(mwHit('第二条', [{ url: 'http://x/2.png' }, { url: 'http://x/3.png' }], 2, 22));
  mw.flush('k');
  mw.stop();

  const m = got[0];
  check('flush 产出 1 条', got.length === 1, `got=${got.length}`);
  check('两条消息的图都保留（核心：此前 {...first} 只留首条）', m?.images.length === 3, `got=${m?.images.length}`);
  check('totalImages 聚合为 4', m?.totalImages === 4, `got=${m?.totalImages}`);
  check('rejectedImages 聚合为 1', m?.rejectedImages === 1, `got=${m?.rejectedImages}`);
  check('text 两行拼接', m?.text === '第一条\n第二条', `got=${JSON.stringify(m?.text)}`);
  check('count=2', m?.count === 2, `got=${m?.count}`);
  check('会话字段沿用首条', m?.userId === 11, `got=${m?.userId}`);

  // 单条消息 flush：行为与聚合前一致（回归）
  const got1 = [];
  const mw1 = new MergeWindow({ config: { mergeWindowMs: 1000 }, log: noopLog, onReady: (x) => got1.push(x) });
  mw1.push(mwHit('只有一条', [{ url: 'http://x/1.png' }], 1, 33));
  mw1.flush('k');
  mw1.stop();
  check('单条 flush：图不丢', got1[0]?.images.length === 1, `got=${got1[0]?.images.length}`);
  check('单条 flush：count=1', got1[0]?.count === 1, `got=${got1[0]?.count}`);
}

// --- 3. Vision.describe：多图遍历 ---
{
  // 全成功
  const v1 = makeVision({ loads: [ok(), ok()], calls: ['一只猫', '一只狗'] });
  const r1 = await v1.describe([{ url: 'a' }, { url: 'b' }]);
  check('全成功：ok=true', r1.ok === true, `got=${JSON.stringify(r1)}`);
  check('全成功：两张都描述到', r1.text === '一只猫\n一只狗', `got=${JSON.stringify(r1.text)}`);
  check('全成功：failed=0', r1.failed === 0, `got=${r1.failed}`);

  // 部分失败（1 张超时）
  const v2 = makeVision({ loads: [ok(), ok(), ok()], calls: ['猫', '狗', timeoutErr()] });
  const r2 = await v2.describe([{ url: 'a' }, { url: 'b' }, { url: 'c' }]);
  check('部分失败：仍 ok=true', r2.ok === true, `got=${JSON.stringify(r2)}`);
  check('部分失败：failed=1', r2.failed === 1, `got=${r2.failed}`);
  check('部分失败：成功的两张都在', r2.text === '猫\n狗', `got=${JSON.stringify(r2.text)}`);

  // 部分失败（1 张太大，下载阶段就被拒）
  const v3 = makeVision({ loads: [ok(), { ok: false, reason: 'too-large' }], calls: ['猫'] });
  const r3 = await v3.describe([{ url: 'a' }, { url: 'b' }]);
  check('部分失败(太大)：ok=true', r3.ok === true, `got=${JSON.stringify(r3)}`);
  check('部分失败(太大)：failed=1', r3.failed === 1, `got=${r3.failed}`);

  // 全失败-混杂：timeout 在前 → 归并 timeout（走 failedReply + 记 note）
  const v4 = makeVision({ loads: [ok(), { ok: false, reason: 'too-large' }], calls: [timeoutErr()] });
  const r4 = await v4.describe([{ url: 'a' }, { url: 'b' }]);
  check('全败混杂：ok=false', r4.ok === false, `got=${JSON.stringify(r4)}`);
  check('全败混杂：reason=timeout（非 too-large 优先）', r4.reason === 'timeout', `got=${r4.reason}`);

  // 全失败-混杂：too-large 在前，同样归并 timeout
  const v5 = makeVision({ loads: [{ ok: false, reason: 'too-large' }, ok()], calls: [timeoutErr()] });
  const r5 = await v5.describe([{ url: 'a' }, { url: 'b' }]);
  check('全败混杂(反序)：reason=timeout', r5.reason === 'timeout', `got=${r5.reason}`);

  // 全失败-纯 too-large → 归并 too-large（走 tooLargeReply，不记 note）
  const v6 = makeVision({ loads: [{ ok: false, reason: 'too-large' }, { ok: false, reason: 'too-large' }] });
  const r6 = await v6.describe([{ url: 'a' }, { url: 'b' }]);
  check('全败纯太大：reason=too-large', r6.reason === 'too-large', `got=${r6.reason}`);

  // 全失败-推理返回空
  const v7 = makeVision({ loads: [ok(), ok()], calls: [null, null] });
  const r7 = await v7.describe([{ url: 'a' }, { url: 'b' }]);
  check('全败空返回：reason=empty', r7.reason === 'empty', `got=${r7.reason}`);

  // 单图抛普通异常不逃逸
  const v8 = makeVision({ loads: [ok()], calls: [new Error('boom')] });
  const r8 = await v8.describe([{ url: 'a' }]);
  check('推理抛普通异常：归并为 empty 不逃逸', r8.ok === false && r8.reason === 'empty', `got=${JSON.stringify(r8)}`);

  // 图片没有 url/file
  const v9 = makeVision({});
  const r9 = await v9.describe([{}]);
  check('无 url：reason=download-failed', r9.reason === 'download-failed', `got=${r9.reason}`);

  // 空输入
  const v10 = makeVision({});
  const r10 = await v10.describe([]);
  check('空输入：reason=empty', r10.ok === false && r10.reason === 'empty', `got=${JSON.stringify(r10)}`);

  // 单图不受影响（回归）
  const v11 = makeVision({ loads: [ok()], calls: ['一张图'] });
  const r11 = await v11.describe([{ url: 'a' }]);
  check('单图：ok=true 且 failed=0', r11.ok === true && r11.failed === 0 && r11.text === '一张图', `got=${JSON.stringify(r11)}`);
}

// --- 4. Router._processVisionAsync：每轮截断（maxImages）+ 三类"没看到"合并计数 ---
{
  // 一条消息 4 张图，maxImages=3 → 只送 3 张给视觉，剩下 1 张计入提示
  const a = makeRouter(async () => ({ ok: true, text: '一只猫', failed: 0 }));
  await a.r._processVisionAsync(visionHit('看图', 4, 4, 0));
  check('每轮截断：4 张只送 3 张给视觉', a.getSeen()?.length === 3, `got=${a.getSeen()?.length}`);
  check('每轮截断：输入写明看到 3 张', a.getInput()?.includes('（对方发来 3 张图片'), `input=${JSON.stringify(a.getInput()?.slice(0, 60))}`);
  check('每轮截断：被截的 1 张计入没看到', a.getInput()?.includes('（另有 1 张图片没看到）'), `input=${JSON.stringify(a.getInput()?.slice(0, 80))}`);

  // 合并窗口 3 条消息各 2 张 → 聚合 6 张 → 仍只送 3 张（否则 30 次串行 Ollama 破 180s）
  const b = makeRouter(async () => ({ ok: true, text: '图', failed: 0 }));
  const mergedHit = visionHit('合并', 6, 6, 0);
  mergedHit.count = 3;
  await b.r._processVisionAsync(mergedHit);
  check('合并窗口聚合后仍只送 3 张', b.getSeen()?.length === 3, `got=${b.getSeen()?.length}`);

  // 三类合并：2 张太大 + 3 张超限 + 1 张加载失败 → 8 张里看到 2 张
  const c = makeRouter(async () => ({ ok: true, text: '猫\n狗', failed: 1 }));
  await c.r._processVisionAsync(visionHit('看图', 6, 8, 2));
  check('三类合并：没看到 6 张', c.getInput()?.includes('（另有 6 张图片没看到）'), `input=${JSON.stringify(c.getInput()?.slice(0, 100))}`);
  check('三类合并：仍不阻断回复', c.getSent()[0] === 'ok', `sent=${JSON.stringify(c.getSent())}`);

  // 全部正常：不出现任何"没看到"提示
  const d = makeRouter(async () => ({ ok: true, text: '猫', failed: 0 }));
  await d.r._processVisionAsync(visionHit('看图', 2, 2, 0));
  check('全正常：无 miss hint', !d.getInput()?.includes('没看到'), `input=${JSON.stringify(d.getInput()?.slice(0, 80))}`);
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);

// —— helpers ——
function imgSeg(name, size = 0) {
  return { type: 'image', data: { url: `http://example.com/${name}.png`, file_size: size } };
}

function mwHit(text, images, totalImages, userId) {
  return {
    sessionKey: 'k',
    kind: 'private',
    text,
    images,
    totalImages,
    rejectedImages: totalImages - images.length,
    userId,
    replied: [],
  };
}

/** 只装 Router 的视觉路径：describe 用假的，顺便捕获"送进视觉的图"与"喂给 agent 的输入"。 */
function makeRouter(describe) {
  let input = null;
  let seen = null;
  const sent = [];
  const r = new Router({
    config,
    dataDir: '/tmp/qq-bot-test-vision-multi',
    sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
    usage: { check: () => null, add: async () => {}, total: 0, usedBy: () => 0 },
    perms: { has: () => false },
    callDsh: async (args) => {
      input = args.text;
      return { ok: true, text: 'ok', sessionId: 'sid', usage: { totalTokens: 1 } };
    },
    sendMsg: async (hit, segs) => sent.push(segs.map((s) => s.data?.text ?? '').join('')),
    sanitize: null,
    vision: {
      enabled: true,
      useAsync: true,
      describe: async (imgs) => {
        seen = imgs;
        return describe(imgs);
      },
    },
    log: noopLog,
  });
  return { r, getInput: () => input, getSeen: () => seen, getSent: () => sent };
}

function visionHit(text, imageCount, totalImages, rejected) {
  const images = [];
  for (let i = 0; i < imageCount; i++) images.push({ url: `http://x/${i}.png` });
  return {
    kind: 'private',
    sessionKey: 'private:123',
    userId: 123,
    groupId: null,
    targetId: 123,
    messageId: 1,
    senderName: 'Tester',
    isMaster: false,
    atSelf: false,
    text,
    images,
    totalImages,
    rejectedImages: rejected,
    replied: [],
    count: 1,
  };
}

function ok() {
  return { ok: true, data: Buffer.from('fake-image-bytes') };
}

function timeoutErr() {
  const e = new Error('The operation was aborted due to timeout');
  e.name = 'TimeoutError';
  return e;
}

/** 按调用序号喂 _load / _call 结果的假视觉实例。 */
function makeVision({ loads = [], calls = [] } = {}) {
  const v = new Vision(
    {
      enabled: true,
      maxBytes: 1024,
      timeoutMs: 50,
      model: 'qwen3-vl:8b',
      baseUrl: 'http://127.0.0.1:11434/v1',
      prompt: '描述',
      maxImages: config.vision.maxImages,
    },
    noopLog
  );
  let li = 0;
  let ci = 0;
  v._load = async () => loads[li++] ?? ok();
  v._call = async () => {
    const c = calls[ci++];
    if (typeof c === 'string') return c;
    if (c === null || c === undefined) return null;
    throw c;
  };
  return v;
}
