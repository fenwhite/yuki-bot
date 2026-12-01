/**
 * thought 命中审计日志测试。
 *
 * 覆盖三档：
 *   1) 中长文本命中 → 审计流出现 1 行，含 userInput / llmOutput / 命中 thought + 得分；
 *   2) 短追问改写 → rewritten=true 且 rewrittenText 落库；
 *   3) 未命中（gated / 无 items）→ 不产生审计行。
 *
 * 关键：Router 与 Proactive 共享同一 storage，插入的 thought 才能被 memorySegmentForPassive 检索到；
 * 并通过覆盖 _thoughtStore 注入可控 embedFn（绕开真实 Ollama）。
 */
import { tmpSqlite, noop } from './helpers/tmp-sqlite.mjs';
import assert from 'node:assert';
import { Router } from '../src/core/router.mjs';
import { Proactive } from '../src/core/proactive.mjs';
import { ThoughtStore } from '../src/core/proactive/thoughts.mjs';
import { logHandle } from '../src/store/ports.mjs';

const f32 = (arr) => new Float32Array(arr);
const NOW = 1700000000000;
const QQ = '111';
const AUDIT_NAME = 'thought-audit.jsonl';

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
    console.log(`[PASS] ${name}`);
  } else {
    failed += 1;
    console.log(`[FAIL] ${name}`);
  }
}

const db = tmpSqlite('thought-audit');
const storage = db.storage;

const proactive = new Proactive({
  config: {
    enabled: false,
    targetUsers: [QQ],
    targetGroupId: 1,
    targetName: '主人',
    memory: { embed: { enabled: true, model: 'bge-m3' } },
    thoughts: { maxItems: 200, maxAgeDays: 7 },
  },
  dataDir: db.dir,
  storage,
  sessions: null,
  runner: { isCircuitOpen: () => false, run: async () => ({ ok: true, text: '他叫什么名字' }) },
  sendMsg: async () => {},
  log: noop,
  now: () => NOW,
});
await proactive.load();

const audit = logHandle({ logPort: storage.logs, name: AUDIT_NAME });

const router = new Router({
  config: {
    replyProtocol: { enabled: true, prefix: '::' },
    errorReply: '脑子卡住了',
    maxReplySegments: 3,
    maxReplyChars: 1500,
    segmentDelayMinMs: 0,
    segmentDelayMaxMs: 0,
    allowedGroups: [1],
    seenSize: 100,
  },
  dataDir: db.dir,
  storage,
  sessions: { get: () => null, set: async () => {}, delete: async () => {} },
  usage: null,
  perms: null,
  callDsh: async () => ({ ok: true, text: '' }),
  sendMsg: async () => {},
  getMsg: null,
  sanitize: null,
  vision: null,
  voice: null,
  outbox: null,
  stickers: null,
  log: noop,
  thoughtAudit: audit,
  memorySegment: (hit, text) => proactive.memorySegmentForPassive(hit, text),
});

// 注入 2 条 thought + 向量（enabled:false 避免 add 触发 _backfill 触网）
const ins = new ThoughtStore({ db: proactive._memDb, qq: QQ, embed: { enabled: false }, log: noop, now: () => NOW });
const t1 = ins.add({ content: '周末想去看那个展', source: 'chat', qq: QQ });
ins.repo.setEmbedding(t1.id, f32([1, 0, 0]), 'bge-m3', NOW);
const t2 = ins.add({ content: '另一条无关记忆', source: 'chat', qq: QQ });
ins.repo.setEmbedding(t2.id, f32([0, 1, 0]), 'bge-m3', NOW);

// 覆盖 _thoughtStore：注入可控 embedFn（真实 Ollama 不可在测试里烧）
// 相关 query → [1,0,0]（命中 t1）；含「无关」→ [0,0,1]（与两条都正交 → 不命中）
const origTS = proactive._thoughtStore.bind(proactive);
proactive._thoughtStore = (qq) => {
  const s = origTS(qq);
  s._embedFn = async (text) => (String(text).includes('无关') ? f32([0, 0, 1]) : f32([1, 0, 0]));
  return s;
};

async function deliverAudit(hit, llmText) {
  await router._deliver(hit, { text: llmText });
  await audit.flush();
}

// ── 用例 1：中长文本命中 ──
{
  const hit = {
    kind: 'group', groupId: 1, userId: QQ, sessionKey: QQ, messageId: 1,
    senderName: 'aki', isMaster: true, count: 1, text: '周末想去看那个展',
  };
  const seg = await proactive.memorySegmentForPassive(hit, hit.text);
  check('1a 召回段非空', typeof seg === 'string' && seg.length > 0);
  check('1b hit._thoughtRecall 已挂', !!hit._thoughtRecall);
  check('1c 判定为命中', hit._thoughtRecall.hit === true);
  check('1d 命中 1 条 thought', hit._thoughtRecall.hits.length === 1);
  check('1e 命中内容正确', hit._thoughtRecall.hits[0].content === '周末想去看那个展');
  check('1f 得分为 1.0', Math.abs(hit._thoughtRecall.hits[0].score - 1.0) < 1e-6);
  check('1g 未触发改写', hit._thoughtRecall.rewritten === false);

  await deliverAudit(hit, '去去去，我早就想去了\n:: note=周末问他展会看得怎么样');
  const rows = await audit.readAll();
  check('1h 审计流出现 1 行', rows.length === 1);
  check('1i 含用户输入原文', rows[0].userInput === '周末想去看那个展');
  check('1j 含 LLM 原始输出（含 :: 协议）', rows[0].llmOutput.includes(':: note='));
  check('1k 含命中 thought 及得分', rows[0].hits.length === 1 && Math.abs(rows[0].hits[0].score - 1.0) < 1e-6);
  check('1l rewritten 字段为 false', rows[0].rewritten === false);
  check('1m kind 记录为 group', rows[0].kind === 'group');
}

// ── 用例 2：短追问改写 ──
{
  const hit = {
    kind: 'group', groupId: 1, userId: QQ, sessionKey: QQ, messageId: 2,
    senderName: 'aki', isMaster: true, count: 1, text: '名字呢',
  };
  const seg = await proactive.memorySegmentForPassive(hit, hit.text);
  check('2a 触发改写', hit._thoughtRecall.rewritten === true);
  check('2b 改写文本落库', hit._thoughtRecall.rewrittenText === '他叫什么名字');
  check('2c 改写后仍命中', hit._thoughtRecall.hit === true);

  await deliverAudit(hit, '你给我起名叫 yuki 啦');
  const rows = await audit.readAll();
  check('2d 审计追加到第 2 行', rows.length === 2);
  check('2e 第二行 rewritten=true 且含改写文本', rows[1].rewritten === true && rows[1].rewrittenText === '他叫什么名字');
  check('2f 第二行用户输入为原始短问', rows[1].userInput === '名字呢');
  check('2g queryText 为改写后的完整句', rows[1].queryText === '他叫什么名字');
}

// ── 用例 3：未命中 → 不产生审计行 ──
{
  const before = (await audit.readAll()).length;
  const hit = {
    kind: 'group', groupId: 1, userId: QQ, sessionKey: QQ, messageId: 3,
    senderName: 'aki', isMaster: true, count: 1, text: '完全无关的一句话',
  };
  const seg = await proactive.memorySegmentForPassive(hit, hit.text);
  check('3a 召回段为空（未命中）', seg === '');
  check('3b 判定为未命中', hit._thoughtRecall.hit === false);

  await deliverAudit(hit, '好的');
  const after = (await audit.readAll()).length;
  check('3c 审计行数不变', after === before);
}

console.log(`\n${passed} passed, ${failed} failed`);
db.cleanup();
process.exit(failed > 0 ? 1 : 0);
