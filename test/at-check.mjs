// AT 占位符解析测试（@他人渲染进 text）
//   - parseSegments：「@他人」→ [at:QQ] 占位符（位置保留）；@自己 / @all 不渲染；atList 口径不变
//   - parseMessage：hit.selfId 挂载；atSelf 判定不受影响
//   - resolveReplies：引用消息同口径渲染（@他人渲染 / @自己不渲染 / getMsg 失败静默跳过）
//   - MergeWindow：窗口内多条消息的 at 占位符随 text 合并保留
//   - buildTaskText：引用块与正文都含占位符
//   - Router.shouldReply：经 sanitize 链路后占位符完好（端到端）
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMessage, parseSegments, buildTaskText, resolveReplies } from '../src/define/message.mjs';
import { MergeWindow } from '../src/middleware/merge-window.mjs';
import { Router } from '../src/core/router.mjs';
import { PermissionStore } from '../src/utils/permissions.mjs';
import { tmpSqlite } from './helpers/tmp-sqlite.mjs';
import { buildSanitizeChain } from '../src/utils/sanitize.mjs';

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

const SELF = 3780123744; // 与 test-sanitize-e2e.mjs 保持同一个机器人 QQ
const GID = config.allowedGroups[0];

function groupEvent(message, extra = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: GID,
    user_id: 123456,
    self_id: SELF,
    message_id: Math.floor(Math.random() * 1e9),
    sender: { card: 'Tester', nickname: 'TesterNick' },
    message,
    ...extra,
  };
}

// --- 1. parseSegments：占位符渲染与位置保留 ---
{
  const head = parseSegments(
    [
      { type: 'at', data: { qq: '123456' } },
      { type: 'text', data: { text: '你好' } },
    ],
    {},
    SELF
  );
  check('at 在文本前：占位符位置保留', head.text === '[at:123456]你好', `got ${JSON.stringify(head.text)}`);
  check('at 在文本前：atList 仍收录 qq', head.atList.length === 1 && head.atList[0] === '123456');

  const mid = parseSegments(
    [
      { type: 'text', data: { text: '看看 ' } },
      { type: 'at', data: { qq: '123456' } },
      { type: 'text', data: { text: ' 说了啥' } },
    ],
    {},
    SELF
  );
  check('at 在文本中：占位符位置保留', mid.text === '看看 [at:123456] 说了啥', `got ${JSON.stringify(mid.text)}`);

  const tail = parseSegments(
    [
      { type: 'text', data: { text: '同意 ' } },
      { type: 'at', data: { qq: '123456' } },
    ],
    {},
    SELF
  );
  check('at 在文本尾：占位符位置保留', tail.text === '同意 [at:123456]', `got ${JSON.stringify(tail.text)}`);

  const withImg = parseSegments(
    [
      { type: 'at', data: { qq: '111' } },
      { type: 'image', data: { url: 'http://127.0.0.1/1.jpg', file_size: 1000 } },
      { type: 'text', data: { text: ' 看这图' } },
    ],
    {},
    SELF
  );
  check(
    'at 与 image 混合：互不干扰',
    withImg.text === '[at:111] 看这图' && withImg.images.length === 1,
    `text=${JSON.stringify(withImg.text)} images=${withImg.images.length}`
  );

  const dup = parseSegments(
    [
      { type: 'at', data: { qq: '111' } },
      { type: 'at', data: { qq: '111' } },
    ],
    {},
    SELF
  );
  check('重复 @同一人：两个占位符', dup.text === '[at:111][at:111]', `got ${JSON.stringify(dup.text)}`);

  const none = parseSegments([{ type: 'text', data: { text: '纯文本' } }], {}, SELF);
  check('无 at 段：text 原样', none.text === '纯文本');
}

// --- 2. parseSegments：@自己 / @all 不渲染 ---
{
  const selfAt = parseSegments(
    [
      { type: 'at', data: { qq: String(SELF) } },
      { type: 'text', data: { text: ' 你好' } },
    ],
    {},
    SELF
  );
  check('@机器人自己：不进 text', selfAt.text === ' 你好', `got ${JSON.stringify(selfAt.text)}`);
  check('@机器人自己：atList 仍收录', selfAt.atList[0] === String(SELF));

  const allAt = parseSegments(
    [
      { type: 'at', data: { qq: 'all' } },
      { type: 'text', data: { text: ' 通知' } },
    ],
    {},
    SELF
  );
  check('@全体成员：不进 text', allAt.text === ' 通知', `got ${JSON.stringify(allAt.text)}`);
  check('@全体成员：atList 收录 all', allAt.atList[0] === 'all');

  const mix = parseSegments(
    [
      { type: 'at', data: { qq: String(SELF) } },
      { type: 'at', data: { qq: '111' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'at', data: { qq: '222' } },
      { type: 'text', data: { text: '看' } },
    ],
    {},
    SELF
  );
  check('混合 at：只渲染他人', mix.text === '[at:111][at:222]看', `got ${JSON.stringify(mix.text)}`);
  check('混合 at：atList 收录全部四个', mix.atList.length === 4, `got ${mix.atList.length}`);

  const noSelf = parseSegments(
    [
      { type: 'at', data: { qq: String(SELF) } },
      { type: 'text', data: { text: 'x' } },
    ],
    {}
  );
  check('selfId 缺省：非 all 的 at 全部渲染', noSelf.text === `[at:${SELF}]x`, `got ${JSON.stringify(noSelf.text)}`);
}

// --- 3. parseMessage：hit.selfId 与 atSelf 判定 ---
{
  const hit = parseMessage(
    groupEvent([
      { type: 'at', data: { qq: String(SELF) } },
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: ' 你好' } },
    ]),
    SELF
  );
  check('parseMessage：hit.selfId 挂载', hit.selfId === String(SELF), `got ${hit.selfId}`);
  check('parseMessage：atSelf 判定不受影响', hit.atSelf === true);
  check('parseMessage：text 含他人占位符', hit.text === '[at:999] 你好', `got ${JSON.stringify(hit.text)}`);
  check('parseMessage：atList 含自己与他人', hit.atList.length === 2, `got ${hit.atList.length}`);

  const priv = parseMessage(
    {
      post_type: 'message',
      message_type: 'private',
      user_id: 123456,
      self_id: SELF,
      message_id: 2,
      message: [{ type: 'text', data: { text: '私聊' } }],
    },
    SELF
  );
  check('parseMessage：私聊 selfId 挂载', priv.selfId === String(SELF));
}

// --- 4. resolveReplies：引用消息同口径 ---
{
  const base = [
    { type: 'at', data: { qq: String(SELF) } },
    { type: 'reply', data: { id: '55' } },
    { type: 'text', data: { text: ' 评价一下' } },
  ];

  const hitOther = parseMessage(groupEvent(base), SELF);
  await resolveReplies(hitOther, {
    getMsg: async () => ({
      message: [
        { type: 'at', data: { qq: '777' } },
        { type: 'text', data: { text: '原消息' } },
      ],
    }),
    limits: {},
  });
  check(
    'resolveReplies：引用里 @他人渲染',
    hitOther.replied.length === 1 && hitOther.replied[0].text === '[at:777]原消息',
    `got ${JSON.stringify(hitOther.replied[0]?.text)}`
  );

  const hitSelf = parseMessage(groupEvent(base), SELF);
  await resolveReplies(hitSelf, {
    getMsg: async () => ({
      message: [
        { type: 'at', data: { qq: String(SELF) } },
        { type: 'text', data: { text: '原消息' } },
      ],
    }),
    limits: {},
  });
  check(
    'resolveReplies：引用里 @自己不渲染',
    hitSelf.replied[0].text === '原消息',
    `got ${JSON.stringify(hitSelf.replied[0]?.text)}`
  );

  const hitFail = parseMessage(groupEvent(base), SELF);
  await resolveReplies(hitFail, {
    getMsg: async () => {
      throw new Error('boom');
    },
    limits: {},
  });
  check('resolveReplies：getMsg 失败静默跳过', hitFail.replied.length === 0);
}

// --- 5. MergeWindow：窗口内多条消息的 at 都保留 ---
{
  let merged = null;
  const mw = new MergeWindow({
    config: { mergeWindowMs: 10, mergeMaxWaitMs: 50, mergeMaxMessages: 10 },
    log: () => {},
    onReady: (m) => {
      merged = m;
    },
  });

  const first = parseMessage(
    groupEvent([
      { type: 'at', data: { qq: String(SELF) } },
      { type: 'at', data: { qq: '111' } },
      { type: 'text', data: { text: ' 看看' } },
    ]),
    SELF
  );
  const second = parseMessage(
    groupEvent([
      { type: 'at', data: { qq: '222' } },
      { type: 'text', data: { text: ' 评价' } },
    ]),
    SELF
  );
  mw.push(first);
  mw.push(second);
  await new Promise((r) => setTimeout(r, 120));
  mw.stop();

  check(
    'MergeWindow：两条消息的 at 占位符都保留',
    merged?.text === '[at:111] 看看\n[at:222] 评价',
    `got ${JSON.stringify(merged?.text)}`
  );
}

// --- 6. buildTaskText：引用块与正文都含占位符 ---
{
  const hit = {
    senderName: 'Tester',
    userId: 123456,
    isMaster: false,
    text: '[at:111] 看看',
    replied: [{ id: '55', text: '[at:777]原消息', totalImages: 0 }],
  };
  const t = buildTaskText(hit);
  check(
    'buildTaskText：引用块与正文都含占位符',
    t.includes('（引用消息 55：[at:777]原消息）') && t.includes('[at:111] 看看'),
    `got ${JSON.stringify(t)}`
  );
}

// --- 7. Router.shouldReply 端到端：sanitize 后占位符完好 ---
{
  const perms = new PermissionStore(config.permissions, () => {});
  const sanitize = buildSanitizeChain(config, () => {});
  const t = tmpSqlite('at-check');
  const router = new Router({
    config,
    dataDir: join(os.tmpdir(), 'qq-bot-at-check-data'),
    storage: t.storage,
    sessions: { get: () => null, set: async () => {}, delete: async () => {}, load: async () => {} },
    usage: { check: () => null, add: async () => {}, load: async () => {}, total: 0, usedBy: () => 0 },
    perms,
    sanitize,
    callDsh: async () => ({ ok: true, text: 'mock', sessionId: 'sid-1', usage: { totalTokens: 1 } }),
    sendMsg: async () => {},
    log: () => {},
  });

  const { hit } = await router.shouldReply(
    groupEvent([
      { type: 'at', data: { qq: String(SELF) } },
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: ' 你好' } },
    ]),
    SELF
  );
  check(
    '端到端：shouldReply 命中且占位符经 sanitize 完好',
    hit?.text === '[at:999] 你好',
    `got ${JSON.stringify(hit?.text)}`
  );

  const { hit: hitDirty } = await router.shouldReply(
    groupEvent([
      { type: 'at', data: { qq: String(SELF) } },
      { type: 'at', data: { qq: '999' } },
      { type: 'text', data: { text: ' 你\u200B好' } },
    ]),
    SELF
  );
  check(
    '端到端：零宽字符被 sanitize 清除，占位符不受影响',
    hitDirty?.text === '[at:999] 你好',
    `got ${JSON.stringify(hitDirty?.text)}`
  );
  router.stop();
  t.cleanup();
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
