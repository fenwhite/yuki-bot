// 集成测试：错误感知与延迟告知（ErrorMemory）
//   - ErrorMemory 单元：note/peek/drain、封顶丢最旧、过期、enabled=false
//   - Router._process：agent 失败只记录不重跑 + 降级文案照发；下次成功带入 notice 且清除
//   - Router._processVisionAsync：describe !ok（reply 策略，非 too-large）→ 记录
//   - Deliverer._sendVoice：synth !ok → 记录
//   - Deliverer._sendTextMessages：stickers 未命中 → 记录 + miss 日志
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from '../src/core/router.mjs';
import { Deliverer } from '../src/core/deliver.mjs';
import { ErrorMemory } from '../src/core/error-memory.mjs';
import { Stickers } from '../src/infra/stickers/stickers.mjs';
import { tmpSqlite } from './helpers/tmp-sqlite.mjs';
import {
  normalizeAgentError,
  normalizeVisionError,
  normalizeVoiceError,
  normalizeStickerError,
} from '../src/define/error.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(__dirname, '..', 'config.json'), 'utf8'));

// Deliverer 投递策略投影（与 router.mjs 接线同款：显式传 7 个字段，不持整个 config）
const deliverCfg = {
  replyProtocol: config.replyProtocol,
  errorReply: config.errorReply,
  voiceErrorReply: config.voice?.errorReply,
  segmentDelayMinMs: config.segmentDelayMinMs,
  segmentDelayMaxMs: config.segmentDelayMaxMs,
  maxReplySegments: config.maxReplySegments,
  maxReplyChars: config.maxReplyChars,
};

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

function makeHit(text = 'hi', userId = 123) {
  return {
    kind: 'private',
    sessionKey: `private:${userId}`,
    userId,
    groupId: null,
    targetId: userId,
    messageId: 1,
    senderName: 'Tester',
    isMaster: false,
    atSelf: false,
    text,
    images: [],
    totalImages: 0,
    rejectedImages: 0,
    replied: [],
    count: 1,
  };
}

// --- 1. ErrorMemory 单元 ---
{
  const em = new ErrorMemory({ maxPerSession: 3, maxAgeMs: 100, log: noopLog });
  em.note('s1', normalizeAgentError({ code: 'TURN_ERROR', message: 'boom' }));
  em.note('s1', normalizeVoiceError('tts-failed'));
  check('em peek 2 after 2 notes', em.peek('s1').length === 2, `len=${em.peek('s1').length}`);
  check('em size counts all', em.size === 2, `size=${em.size}`);
  em.drain('s1');
  check('em drain clears', em.peek('s1').length === 0);

  for (let i = 0; i < 5; i++) em.note('s2', normalizeStickerError(`t${i}`));
  const p = em.peek('s2');
  check('em cap at maxPerSession', p.length === 3, `len=${p.length}`);
  check('em cap drops oldest', p[0].message === 't2', `oldest=${p[0].message}`);

  em.note('s3', normalizeAgentError({ code: 'TIMEOUT' }));
  await new Promise((r) => setTimeout(r, 120));
  check('em expired purged on peek', em.peek('s3').length === 0, `len=${em.peek('s3').length}`);

  const emOff = new ErrorMemory({ enabled: false, log: noopLog });
  emOff.note('x', normalizeAgentError({ code: 'TURN_ERROR' }));
  check('em disabled is no-op', emOff.peek('x').length === 0);
  check('em disabled size 0', emOff.size === 0);
}

// --- 2. Router._process：agent 失败 → 记录 + 降级，下次成功 → 带入 notice 且清除 ---
const emDB = tmpSqlite('error-memory');
function makeScriptedRouter(scripts, log = noopLog) {
  let calls = 0;
  let lastInput = null;
  const sent = [];
  const r = new Router({
    config,
    dataDir: '/tmp/qq-bot-test-em',
    storage: emDB.storage,
    sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
    usage: { check: () => null, add: async () => {}, total: 0, usedBy: () => 0 },
    perms: { has: () => false },
    callDsh: async (args) => {
      calls++;
      lastInput = args.text;
      const s = scripts[Math.min(calls - 1, scripts.length - 1)];
      return s;
    },
    sendMsg: async (hit, segs) => {
      sent.push(segs.map((s) => s.data?.text ?? '').join(''));
    },
    sanitize: null,
    log,
  });
  return { r, getCalls: () => calls, getLastInput: () => lastInput, getSent: () => sent };
}

{
  const scripts = [
    { ok: false, code: 'TURN_ERROR', message: 'boom', usage: { totalTokens: 1 } },
    { ok: true, text: 'recovered', sessionId: 'sid', usage: { totalTokens: 1 } },
  ];
  const { r, getCalls, getLastInput, getSent } = makeScriptedRouter(scripts);
  const hit = makeHit();

  await r._process(hit);
  check('agent fail: only 1 callDsh', getCalls() === 1, `calls=${getCalls()}`);
  check('agent fail: error noted in memory', r.errors.peek(hit.sessionKey).length === 1);
  check('agent fail: degraded errorReply sent', getSent()[0] === config.errorReply, `got=${getSent()[0]}`);

  await r._process(hit);
  const input = getLastInput();
  check('agent recover: 2nd callDsh', getCalls() === 2, `calls=${getCalls()}`);
  check('agent recover: input contains notice', input.includes('系统备注'), `input=${input.slice(0, 60)}`);
  check('agent recover: input contains error desc', input.includes('模型回合错误'), `input=${input.slice(0, 120)}`);
  check('agent recover: recovered text delivered', getSent()[1] === 'recovered', `got=${getSent()[1]}`);
  check('agent recover: notice drained after success', r.errors.peek(hit.sessionKey).length === 0);

  // 第三次调用：已无积压，输入不应再带 notice
  const scripts2 = [{ ok: true, text: 'again', sessionId: 'sid', usage: { totalTokens: 1 } }];
  const { r: r3, getLastInput: getInput3 } = makeScriptedRouter(scripts2);
  await r3._process(hit);
  check('agent clean: no notice when empty', !getInput3().includes('系统备注'), `input=${getInput3().slice(0, 60)}`);
}

// --- 3. Router._processVisionAsync：describe !ok（非 too-large）→ 记录 ---
{
  const sent = [];
  const r = new Router({
    config,
    dataDir: '/tmp/qq-bot-test-em-vision',
    storage: emDB.storage,
    sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
    usage: { check: () => null, add: async () => {}, total: 0, usedBy: () => 0 },
    perms: { has: () => false },
    callDsh: async () => ({ ok: true, text: 'x', sessionId: 'sid', usage: { totalTokens: 1 } }),
    sendMsg: async (hit, segs) => sent.push(segs.map((s) => s.data?.text ?? '').join('')),
    sanitize: null,
    vision: { enabled: true, useAsync: true, describe: async () => ({ ok: false, reason: 'timeout' }) },
    log: noopLog,
  });
  const hit = makeHit();
  hit.images = [{ url: 'http://example.com/a.png' }];
  hit.totalImages = 1;
  await r._processVisionAsync(hit);
  const noted = r.errors.peek(hit.sessionKey);
  check('vision fail: noted 1', noted.length === 1, `len=${noted.length}`);
  check('vision fail: source=vision', noted[0]?.source === 'vision', `src=${noted[0]?.source}`);
  check('vision fail: code=TIMEOUT', noted[0]?.code === 'TIMEOUT', `code=${noted[0]?.code}`);
  check('vision fail: failedReply sent', sent[0] === (config.vision.failedReply ?? '图没加载出来，重发一次？'), `got=${sent[0]}`);

  // too-large 不记录
  const r2 = new Router({
    config,
    dataDir: '/tmp/qq-bot-test-em-vision2',
    storage: emDB.storage,
    sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
    usage: { check: () => null, add: async () => {}, total: 0, usedBy: () => 0 },
    perms: { has: () => false },
    callDsh: async () => ({ ok: true, text: 'x', sessionId: 'sid', usage: { totalTokens: 1 } }),
    sendMsg: async () => {},
    sanitize: null,
    vision: { enabled: true, useAsync: true, describe: async () => ({ ok: false, reason: 'too-large' }) },
    log: noopLog,
  });
  const hit2 = makeHit();
  hit2.images = [{ url: 'http://example.com/b.png' }];
  hit2.totalImages = 1;
  await r2._processVisionAsync(hit2);
  check('vision too-large: not noted', r2.errors.peek(hit2.sessionKey).length === 0);

  // 部分失败（看到一张、没看到一张）：不算服务失败，不记 note——
  // LLM 已通过"另有 N 张没看到"知道情况，且本轮它有内容可回
  let partialInput = null;
  const sentPartial = [];
  const rPart = new Router({
    config,
    dataDir: '/tmp/qq-bot-test-em-vision3',
    sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
    usage: { check: () => null, add: async () => {}, total: 0, usedBy: () => 0 },
    perms: { has: () => false },
    callDsh: async (args) => {
      partialInput = args.text;
      return { ok: true, text: '看到了', sessionId: 'sid', usage: { totalTokens: 1 } };
    },
    sendMsg: async (hit, segs) => sentPartial.push(segs.map((s) => s.data?.text ?? '').join('')),
    sanitize: null,
    vision: { enabled: true, useAsync: true, describe: async () => ({ ok: true, text: '一只猫', failed: 1 }) },
    log: noopLog,
  });
  const hitPart = makeHit('看图');
  hitPart.images = [{ url: 'http://example.com/c.png' }, { url: 'http://example.com/d.png' }];
  hitPart.totalImages = 2;
  await rPart._processVisionAsync(hitPart);
  check('vision 部分失败：不记 note', rPart.errors.peek(hitPart.sessionKey).length === 0, `len=${rPart.errors.peek(hitPart.sessionKey).length}`);
  check('vision 部分失败：miss hint 进 agent 输入', partialInput?.includes('（另有 1 张图片没看到）'), `input=${JSON.stringify(partialInput?.slice(0, 80))}`);
  check('vision 部分失败：正文照发', sentPartial[0] === '看到了', `sent=${JSON.stringify(sentPartial)}`);
}

// --- 4. Deliverer._sendVoice：synth !ok → 记录 ---
{
  const notes = [];
  const em = { note: (sk, e) => notes.push({ sk, ...e }), peek: () => [], drain: () => [] };
  const d = new Deliverer({
    ...deliverCfg,
    sendMsg: async () => {},
    voice: {
      enabled: true,
      canSend: () => ({ ok: true }),
      synth: async () => ({ ok: false, reason: 'tts-failed' }),
      noteSent: () => {},
    },
    errorMemory: em,
    log: noopLog,
  });
  const hit = makeHit();
  await d._sendVoice(hit, 'hello', 'default');
  check('tts fail: noted 1', notes.length === 1, `len=${notes.length}`);
  check('tts fail: source=tts', notes[0]?.source === 'tts', `src=${notes[0]?.source}`);
  check('tts fail: code=EXTERNAL', notes[0]?.code === 'EXTERNAL', `code=${notes[0]?.code}`);

  // too-long 也记（决策②）
  const notes2 = [];
  const em2 = { note: (sk, e) => notes2.push({ sk, ...e }), peek: () => [], drain: () => [] };
  const d2 = new Deliverer({
    ...deliverCfg,
    sendMsg: async () => {},
    voice: { enabled: true, canSend: () => ({ ok: true }), synth: async () => ({ ok: false, reason: 'too-long' }), noteSent: () => {} },
    errorMemory: em2,
    log: noopLog,
  });
  await d2._sendVoice(makeHit(), 'hello', 'default');
  check('tts too-long: noted', notes2.length === 1 && notes2[0].code === 'TOO_LONG', `n=${notes2.length} code=${notes2[0]?.code}`);
}

// --- 5. Deliverer._sendTextMessages：stickers 未命中 → 记录 + miss 日志 ---
{
  const notes = [];
  const logs = [];
  const em = { note: (sk, e) => notes.push({ sk, ...e }), peek: () => [], drain: () => [] };
  // render 不替换任何 token → [表情:nope] 原样留在 text 段
  const stickers = { render: (text) => [{ type: 'text', data: { text } }] };
  const d = new Deliverer({
    ...deliverCfg,
    sendMsg: async () => {},
    stickers,
    errorMemory: em,
    log: (m) => logs.push(m),
  });
  const hit = makeHit();
  await d._sendTextMessages(hit, { body: 'hi [表情:nope] ok', directives: [] });
  check('sticker miss: noted 1', notes.length === 1, `len=${notes.length}`);
  check('sticker miss: source=sticker', notes[0]?.source === 'sticker', `src=${notes[0]?.source}`);
  check('sticker miss: message=nope', notes[0]?.message === 'nope', `msg=${notes[0]?.message}`);
  check('sticker miss: miss log printed', logs.some((m) => m.includes('[stickers] miss') && m.includes('nope')), `logs=${JSON.stringify(logs)}`);
}

// --- 6. enabled=false：Router 行为退回现状（不记录、降级照发） ---
{
  const cfg = { ...config, errorMemory: { enabled: false } };
  const sent = [];
  const r = new Router({
    config: cfg,
    dataDir: '/tmp/qq-bot-test-em-off',
    storage: emDB.storage,
    sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
    usage: { check: () => null, add: async () => {}, total: 0, usedBy: () => 0 },
    perms: { has: () => false },
    callDsh: async () => ({ ok: false, code: 'TURN_ERROR', message: 'boom', usage: { totalTokens: 1 } }),
    sendMsg: async (hit, segs) => sent.push(segs.map((s) => s.data?.text ?? '').join('')),
    sanitize: null,
    log: noopLog,
  });
  const hit = makeHit();
  await r._process(hit);
  check('disabled: no note', r.errors.peek(hit.sessionKey).length === 0);
  check('disabled: degraded still sent', sent[0] === config.errorReply, `got=${sent[0]}`);
}

// --- 7. 表情包二跳（对话延续，非失败重跑）：注入 / 不二跳 / 二次失败不 note / 仍写 ? 不剥离 ---
// 用真实 Stickers 实例（临时目录）跑端到端，验证注入链路与 deliver 的 miss 路径衔接。
{
  const sroot = mkdtempSync(path.join(os.tmpdir(), 'em-stickers-'));
  const sdir = path.join(sroot, 'stickers');
  mkdirSync(sdir);
  writeFileSync(path.join(sdir, '饿了.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  // 索引走 DocPort（file 驱动已删），写进 emDB 的 docs 表
  const sindexName = 'em-stickers-index.json';
  await emDB.doc.save(sindexName, { version: 1, stickers: [{ token: '饿了', file: '饿了.jpg', alias: ['想吃'] }] });
  const realStickers = await new Stickers({ dir: sdir, indexDoc: emDB.doc, indexName: sindexName, maxPerMessage: 1, log: noopLog }).load();

  function makeStickerRouter(scripts, stickers) {
    let calls = 0;
    const inputs = [];
    const sent = [];
    const logs = [];
    const r = new Router({
      config,
      dataDir: path.join(sroot, 'data'),
      storage: emDB.storage,
      sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
      usage: { check: () => null, add: async () => {}, total: 0, usedBy: () => 0 },
      perms: { has: () => false },
      callDsh: async (args) => {
        calls++;
        inputs.push(args.text);
        return scripts[Math.min(calls - 1, scripts.length - 1)];
      },
      sendMsg: async (hit, segs) =>
        sent.push(segs.map((s) => (s.type === 'image' ? '<IMG>' : (s.data?.text ?? ''))).join('')),
      sanitize: null,
      stickers,
      log: (l) => logs.push(l),
    });
    return { r, getCalls: () => calls, getInputs: () => inputs, getSent: () => sent, getLogs: () => logs };
  }

  // 7a. 首轮 [表情:?] → 二跳注入，二次输入含「当前可用：」+ 索引内名字，最终正常投递
  {
    const scripts = [
      { ok: true, text: '想说点啥[表情:?]', sessionId: 's', usage: { totalTokens: 1 } },
      { ok: true, text: '那就[表情:饿了]吧', sessionId: 's', usage: { totalTokens: 1 } },
    ];
    const { r, getCalls, getInputs, getSent, getLogs } = makeStickerRouter(scripts, realStickers);
    const hit = makeHit('hi', 1001);
    await r._process(hit);
    check('sticker query: 2nd call happens', getCalls() === 2, `calls=${getCalls()}`);
    check('sticker query: 2nd input has 当前可用', (getInputs()[1] ?? '').includes('当前可用：'), `in=${getInputs()[1]?.slice(0, 40)}`);
    check('sticker query: 2nd input has index token', (getInputs()[1] ?? '').includes('饿了'));
    check('sticker query: image delivered', (getSent()[0] ?? '').includes('<IMG>'), `sent=${JSON.stringify(getSent())}`);
    check('sticker query: inject log printed', getLogs().some((l) => l.includes('[stickers] query placeholder hit')));
    check('sticker query: drained after success', r.errors.peek(hit.sessionKey).length === 0);
  }

  // 7b. 首轮写具体未知名 → 不二跳，字面文本照发 + 1 条 sticker miss
  {
    const scripts = [{ ok: true, text: '来个[表情:不存在]', sessionId: 's', usage: { totalTokens: 1 } }];
    const { r, getCalls, getSent } = makeStickerRouter(scripts, realStickers);
    const hit = makeHit('hi', 1002);
    await r._process(hit);
    check('unknown name: no 2nd call', getCalls() === 1, `calls=${getCalls()}`);
    check('unknown name: literal text sent', (getSent()[0] ?? '').includes('[表情:不存在]'), `sent=${JSON.stringify(getSent())}`);
    const noted = r.errors.peek(hit.sessionKey);
    check('unknown name: 1 sticker note', noted.length === 1 && noted[0].source === 'sticker', JSON.stringify(noted));
    check('unknown name: message=不存在', noted[0]?.message === '不存在', `msg=${noted[0]?.message}`);
  }

  // 7c. 二次调用失败 → 发 errorReply 且**不 note**（Q1：handled）
  {
    const scripts = [
      { ok: true, text: '说点啥[表情:?]', sessionId: 's', usage: { totalTokens: 1 } },
      { ok: false, code: 'TURN_ERROR', message: 'boom', usage: { totalTokens: 1 } },
    ];
    const { r, getCalls, getSent } = makeStickerRouter(scripts, realStickers);
    const hit = makeHit('hi', 1003);
    await r._process(hit);
    check('2nd fail: 2nd call happened', getCalls() === 2, `calls=${getCalls()}`);
    check('2nd fail: errorReply sent', getSent().some((s) => s === config.errorReply), JSON.stringify(getSent()));
    check('2nd fail: NOT noted (handled)', r.errors.peek(hit.sessionKey).length === 0, JSON.stringify(r.errors.peek(hit.sessionKey)));
  }

  // 7d. 二次仍写 [表情:?] → 字面保留不剥离 + 记 1 条 sticker（Q2：不放弃功能）
  {
    const scripts = [
      { ok: true, text: '说点啥[表情:?]', sessionId: 's', usage: { totalTokens: 1 } },
      { ok: true, text: '还是[表情:?]吧', sessionId: 's', usage: { totalTokens: 1 } },
    ];
    const { r, getCalls, getSent } = makeStickerRouter(scripts, realStickers);
    const hit = makeHit('hi', 1004);
    await r._process(hit);
    check('still ?: 2nd call happened', getCalls() === 2, `calls=${getCalls()}`);
    check('still ?: placeholder kept (not stripped)', (getSent()[0] ?? '').includes('[表情:?]'), `sent=${JSON.stringify(getSent())}`);
    const noted = r.errors.peek(hit.sessionKey);
    check('still ?: 1 sticker note', noted.length === 1 && noted[0].source === 'sticker', JSON.stringify(noted));
    check('still ?: message=?', noted[0]?.message === '?', `msg=${noted[0]?.message}`);
  }

  // 7e. 索引为空 → 剥 token 发正文，不 note
  {
    const eroot = mkdtempSync(path.join(os.tmpdir(), 'em-stickers-'));
    const edir = path.join(eroot, 'stickers');
    mkdirSync(edir);
    // 空索引走 DocPort（file 驱动已删）
    await emDB.doc.save('em-empty-index.json', { version: 1, stickers: [] });
    const emptyStickers = await new Stickers({ dir: edir, indexDoc: emDB.doc, indexName: 'em-empty-index.json', log: noopLog }).load();
    const scripts = [{ ok: true, text: '说点啥[表情:?]', sessionId: 's', usage: { totalTokens: 1 } }];
    const { r, getCalls, getSent } = makeStickerRouter(scripts, emptyStickers);
    const hit = makeHit('hi', 1005);
    await r._process(hit);
    check('empty index: no 2nd call', getCalls() === 1, `calls=${getCalls()}`);
    check('empty index: token stripped', !(getSent()[0] ?? '').includes('[表情:'), `sent=${JSON.stringify(getSent())}`);
    check('empty index: body still sent', (getSent()[0] ?? '').includes('说点啥'), `sent=${JSON.stringify(getSent())}`);
    check('empty index: not noted', r.errors.peek(hit.sessionKey).length === 0);
    rmSync(eroot, { recursive: true, force: true });
  }

  rmSync(sroot, { recursive: true, force: true });
}

// --- 8. deliver 感知点（第五个）：整条全败 note / 部分败不记 / 空正文 note ---
{
  // 8a. 整条回复所有段都发送失败 → note 一条 deliver/SEND_FAILED
  const notes = [];
  const d = new Deliverer({
    ...deliverCfg,
    sendMsg: async () => {
      throw new Error('napcat down');
    },
    errorMemory: { note: (sk, e) => notes.push(e), peek: () => [], drain: () => [] },
    log: noopLog,
  });
  await d._sendTextMessages(makeHit(), { body: 'hi', directives: [] });
  check('deliver all-fail: noted 1', notes.length === 1, `len=${notes.length}`);
  check('deliver all-fail: source=deliver', notes[0]?.source === 'deliver', `src=${notes[0]?.source}`);
  check('deliver all-fail: code=SEND_FAILED', notes[0]?.code === 'SEND_FAILED', `code=${notes[0]?.code}`);

  // 8b. 部分段失败（主体已送达）→ 不记
  const notes2 = [];
  let n = 0;
  const d2 = new Deliverer({
    ...deliverCfg,
    sendMsg: async () => {
      n++;
      if (n === 1) throw new Error('first segment fail');
    },
    errorMemory: { note: (sk, e) => notes2.push(e), peek: () => [], drain: () => [] },
    log: noopLog,
  });
  await d2._sendTextMessages(makeHit(), { body: 'a\nb', directives: [] });
  check('deliver partial-fail: not noted', notes2.length === 0, `len=${notes2.length}`);

  // 8c. 空正文（只有控制行）→ note agent/EMPTY + 发 errorReply
  const notes3 = [];
  const sent3 = [];
  const d3 = new Deliverer({
    ...deliverCfg,
    sendMsg: async (hit, segs) => sent3.push(segs.map((s) => s.data?.text ?? '').join('')),
    errorMemory: { note: (sk, e) => notes3.push(e), peek: () => [], drain: () => [] },
    log: noopLog,
  });
  await d3.deliver(makeHit(), ':: voice=happy');
  check('empty body: noted 1', notes3.length === 1, `len=${notes3.length}`);
  check('empty body: source=agent code=EMPTY', notes3[0]?.source === 'agent' && notes3[0]?.code === 'EMPTY', JSON.stringify(notes3[0]));
  check('empty body: errorReply sent', sent3[0] === config.errorReply, `got=${sent3[0]}`);
}

console.log('---');
console.log(`PASS=${pass} FAIL=${fail}`);
process.exit(fail === 0 ? 0 : 1);
