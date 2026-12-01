// 回复协议单测：不启动 bridge、不调用模型。
import { parseReply, buildMessages } from '../src/define/reply-protocol.mjs';

let failed = 0;
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`PASS  ${label}`);
  } else {
    console.log(`FAIL  ${label}\n  expected ${e}\n  actual   ${a}`);
    failed++;
  }
};

const opts = { enabled: true, prefix: '::' };

// 1. 纯文本
eq(parseReply('今晚吃啥', opts), { directives: [], body: '今晚吃啥', unknown: [] }, 'plain text');

// 2. :: at
eq(
  parseReply(':: at\n今晚吃啥', opts),
  { directives: [{ name: 'at' }], body: '今晚吃啥', unknown: [] },
  ':: at'
);

// 3. 多指令
eq(
  parseReply(':: quote at\n看这个', opts),
  { directives: [{ name: 'quote' }, { name: 'at' }], body: '看这个', unknown: [] },
  ':: quote at'
);

// 4. 未知指令 + 已知指令：吞掉控制行，未知记入 unknown
eq(
  parseReply(':: at unknown\n正文', opts),
  { directives: [{ name: 'at' }], body: '正文', unknown: ['unknown'] },
  'known + unknown directive'
);

// 5. 全部未知：保留整行为正文
eq(
  parseReply(':: nope\n正文', opts),
  { directives: [], body: ':: nope\n正文', unknown: [] },
  'all unknown keeps line'
);

// 6. 预留指令 img 视为未知
eq(
  parseReply(':: img=cat.png\n看图', opts),
  { directives: [], body: ':: img=cat.png\n看图', unknown: [] },
  'reserved directive stays as text'
);

// 7. 旧 @@ 写法已移除：现在当普通文本
eq(
  parseReply('@@ 在', opts),
  { directives: [], body: '@@ 在', unknown: [] },
  '@@ is plain text now'
);

// 8. 控制行不在第一行：也解析（模型实践中有"先寒暄再 :: voice="的写法，
//    漏解析会导致指令字面泄露成群消息且语音不触发——2026-10-23 线上复现）
eq(
  parseReply('你好\n:: at', opts),
  { directives: [{ name: 'at' }], body: '你好', unknown: [] },
  'directive on later line parsed'
);

// 8b. 线上复现用例：寒暄 + voice 指令 + 日文正文
eq(
  parseReply('日语啊\n行，我试试，念得不好别笑\n\n:: voice=shy\nこんにちは、ユキです。', opts),
  {
    directives: [{ name: 'voice', arg: 'shy' }],
    body: '日语啊\n行，我试试，念得不好别笑\n\nこんにちは、ユキです。',
    unknown: [],
  },
  'voice directive after lead-in (reported case)'
);

// 8c. 多个控制行分散在不同行
eq(
  parseReply(':: at\n你好\n:: voice=happy\n走吧', opts),
  {
    directives: [{ name: 'at' }, { name: 'voice', arg: 'happy' }],
    body: '你好\n走吧',
    unknown: [],
  },
  'multiple directive lines across text'
);

// 8d. 后续行的未知指令仍保留为正文
eq(
  parseReply('你好\n:: nope', opts),
  { directives: [], body: '你好\n:: nope', unknown: [] },
  'unknown directive on later line kept'
);

// 8e. 防误触发（全行扫描的边界）：普通正文不得凭空产生指令
eq(
  parseReply('今儿天气不错\n::>\n::( 难过', opts),
  { directives: [], body: '今儿天气不错\n::>\n::( 难过', unknown: [] },
  'emoticon-like :: lines are plain text'
);
eq(
  parseReply('他说这样回：你好啊', opts),
  { directives: [], body: '他说这样回：你好啊', unknown: [] },
  'full-width colon is not the prefix'
);
eq(
  parseReply('：：voice=happy\n今天不想说话', opts),
  { directives: [], body: '：：voice=happy\n今天不想说话', unknown: [] },
  'full-width :: is not the prefix'
);
eq(
  parseReply(':: voice\n今天不想说话', opts),
  { directives: [], body: ':: voice\n今天不想说话', unknown: [] },
  'voice without arg is not a directive'
);
eq(
  parseReply('他说 :: voice=happy 真好玩', opts),
  { directives: [], body: '他说 :: voice=happy 真好玩', unknown: [] },
  'directive token inside a sentence is not consumed'
);
eq(
  parseReply('::\n---\n:::', opts),
  { directives: [], body: '::\n---\n:::', unknown: [] },
  'bare colons are plain text'
);

// 8f. note 指令（rest 协议，B1）：arg 取等号后原文，中文带空格不拆
eq(
  parseReply(':: note=周末问他 展会 怎么样', opts),
  { directives: [{ name: 'note', arg: '周末问他 展会 怎么样' }], body: '', unknown: [] },
  'note keeps full text with spaces (rest protocol)'
);
eq(
  parseReply('你好\n:: note=周末问他 展会 怎么样\n明天见', opts),
  {
    directives: [{ name: 'note', arg: '周末问他 展会 怎么样' }],
    body: '你好\n明天见',
    unknown: [],
  },
  'note directive on later line parsed'
);

// 8g. note 与 voice 分行各行其道
eq(
  parseReply(':: voice=happy\n:: note=周末问他 展会 怎么样\n走', opts),
  {
    directives: [{ name: 'voice', arg: 'happy' }, { name: 'note', arg: '周末问他 展会 怎么样' }],
    body: '走',
    unknown: [],
  },
  'note and voice on separate lines'
);

// 8h. note 无参数 → 未知指令，保留为正文（与 voice 无参数同行为）
eq(
  parseReply(':: note=\n正文', opts),
  { directives: [], body: ':: note=\n正文', unknown: [] },
  'note without arg stays as text'
);

// 8i. 一行只允许一个 rest 指令：note 行其余 token 并入 arg（文档化行为）
eq(
  parseReply(':: note=去看展 :: at', opts),
  { directives: [{ name: 'note', arg: '去看展 :: at' }], body: '', unknown: [] },
  'rest directive swallows the whole line'
);

// 8j. rest 行首是指令名+空格的（"note xxx=1"）不算 rest 行，走普通 token 路径
eq(
  parseReply(':: note xxx=1\n正文', opts),
  { directives: [], body: ':: note xxx=1\n正文', unknown: [] },
  'space before = is not a rest line'
);

// 8k. et 指令（v2.7，念头 event_type；非 rest，与 note 配对）
eq(
  parseReply(':: note=周末问他 展会 怎么样\n:: et=plan.promise', opts),
  {
    directives: [
      { name: 'note', arg: '周末问他 展会 怎么样' },
      { name: 'et', arg: 'plan.promise' },
    ],
    body: '',
    unknown: [],
  },
  'et on its own line, paired with note'
);
eq(
  parseReply(':: et=technical\n正文', opts),
  { directives: [{ name: 'et', arg: 'technical' }], body: '正文', unknown: [] },
  'et parsed on first line'
);
// 8l. et 无参数 → 未知指令，保留为正文（与 note 无参数同行为，方案文档化的已知边界）
eq(
  parseReply(':: et=\n正文', opts),
  { directives: [], body: ':: et=\n正文', unknown: [] },
  'et without arg stays as text'
);
// 8m. 只有 note 没有 et 仍然合法（et 可选，旧 prompt 不改也能跑 → 系统兜底）
eq(
  parseReply(':: note=他昨天熬到三点', opts),
  { directives: [{ name: 'note', arg: '他昨天熬到三点' }], body: '', unknown: [] },
  'note without et is still valid (et optional)'
);
// 8n. et 不拼任何消息段（build 返回空数组，与 voice 同款）
{
  const segs = buildMessages(
    { kind: 'group', userId: 111, messageId: 9 },
    parseReply(':: et=naming\n在呢', opts),
    [[{ type: 'text', data: { text: '在呢' } }]]
  );
  eq(
    segs,
    [[{ type: 'text', data: { text: '在呢' } }]],
    'et builds no message segment'
  );
}

// 9. 关闭解析
eq(
  parseReply(':: at\n在', { enabled: false }),
  { directives: [], body: ':: at\n在', unknown: [] },
  'disabled keeps everything'
);

// 9b. prefix 为空字符串时不解析控制行
eq(
  parseReply(':: at\n在', { enabled: true, prefix: '' }),
  { directives: [], body: ':: at\n在', unknown: [] },
  'empty prefix disables control line'
);

// 10. 组装：群聊 at
const hitGroup = { kind: 'group', userId: 2320131959, messageId: 1 };
const segs = [[{ type: 'text', data: { text: '今晚吃啥' } }], [{ type: 'text', data: { text: '快说' } }]];
const planAt = { directives: [{ name: 'at' }] };
eq(
  buildMessages(hitGroup, planAt, segs),
  [
    [
      { type: 'at', data: { qq: '2320131959' } },
      { type: 'text', data: { text: ' ' } },
      { type: 'text', data: { text: '今晚吃啥' } },
    ],
    [{ type: 'text', data: { text: '快说' } }],
  ],
  'assemble at into first message only'
);

// 11. 私聊忽略 at
eq(
  buildMessages({ kind: 'private', userId: 1, messageId: 2 }, planAt, segs),
  segs,
  'private ignores group-only directive'
);

// 12. 无指令原样返回
eq(buildMessages(hitGroup, { directives: [] }, segs), segs, 'no directive returns segments');

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
