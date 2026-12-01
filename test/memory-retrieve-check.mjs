/**
 * 检索门控测试（thought.md §5.2 v2.6 实测标定）。
 * 覆盖：normal 两阶段门控（below-low / 直入选 / 灰带 flat-margin / 尾部截断）
 * / short 领先幅度判据（below-floor / flat-margin / flat-pool / 只注入 top1）
 * / 池 <4 只信 margin / z 按全池算 / 无向量与空池的 reason。
 * 运行：node test/memory-retrieve-check.mjs
 */
import {
  retrieveForContext,
  searchSimilar,
  poolStats,
  isShortInput,
  FOLLOWUP_RE,
  RETRIEVE_DEFAULTS,
  resolvePreRank,
} from '../src/memory/retrieve.mjs';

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

/** 把 3 维浮点数组打包成 Float32Array（归一化后使用）。 */
const f32 = (a) => Float32Array.from(a);

/**
 * mock repo：poolCandidatesRaw 返回固定行（embedding 为 BLOB）。
 * @param {Array<{id:string, vec:number[]}>} items
 */
function mockRepo(items) {
  const rows = items.map(({ id, vec }) => {
    const v = f32(vec);
    return { id, qq: 'u1', content: `content-${id}`, status: 'active', embedding: Buffer.from(v.buffer) };
  });
  return { poolCandidatesRaw: () => rows };
}

// ── poolStats / 基础工具 ───────────────────────────────────
{
  const s = poolStats([0.60, 0.50, 0.40, 0.30]);
  // 均值 0.45，样本标准差 = sqrt(((0.15)^2+(0.05)^2+(0.05)^2+(0.15)^2)/3) = sqrt(0.05/3)=0.1291
  assert('poolStats 均值正确', Math.abs(s.mean - 0.45) < 1e-9, `mean=${s.mean}`);
  assert('poolStats 样本标准差(n-1)', Math.abs(s.std - Math.sqrt(0.05 / 3)) < 1e-9, `std=${s.std}`);
  assert('poolStats z=(top1-mean)/std', Math.abs(s.z - (0.60 - s.mean) / s.std) < 1e-9, `z=${s.z}`);
  const one = poolStats([0.7]);
  assert('poolStats 单元素 std=0 z=0', one.std === 0 && one.z === 0);
  const empty = poolStats([]);
  assert('poolStats 空池不崩', empty.mean === 0 && empty.std === 0 && empty.z === 0);
}
{
  assert('isShortInput 中文 <6 判短', isShortInput('名字') === true);
  assert('isShortInput 中长判长', isShortInput('西红柿炒蛋怎么做') === false);
  assert('isShortInput 空串非短', isShortInput('') === false);
  // v2.6：`哪` 单独放宽（「改到哪了」「哪天」这类省略式追问）
  assert('FOLLOWUP_RE 放宽为「哪」', FOLLOWUP_RE.test('改到哪了') && FOLLOWUP_RE.test('哪天'));
  assert('FOLLOWUP_RE 不误命中闲聊', !FOLLOWUP_RE.test('好的') && !FOLLOWUP_RE.test('哈哈'));
}

// ── 无向量 / 空池 ──────────────────────────────────────────
{
  const repo = mockRepo([{ id: 'a', vec: [1, 0, 0] }]);
  const r = await retrieveForContext(repo, async () => null, 'u1', '名字', {});
  assert('embed 失败 → gated no-vector', r.gated === true && r.reason === 'no-vector' && r.items.length === 0);
  assert('gated 时诊断字段齐全', r.top === 0 && r.margin === 0 && r.z === 0 && r.mode === 'normal');
}
{
  const repo = mockRepo([]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '名字', {});
  assert('空池 → gated no-hit', r.gated === true && r.reason === 'no-hit');
}

// ── normal 模式 ───────────────────────────────────────────
{
  // top=0.20 < low(0.50) → 整批不注入
  const repo = mockRepo([{ id: 'a', vec: [0.2, 0.98, 0] }]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '不相关的话', {});
  assert('normal 低于 lowThresh → below-low', r.gated === true && r.reason === 'below-low');
  assert('below-low 仍回传 top 供诊断', Math.abs(r.top - 0.2) < 1e-6, `top=${r.top}`);
}
{
  // top=0.90 ≥ high(0.75) → 直接入选（不看 margin）
  const repo = mockRepo([
    { id: 'a', vec: [0.9, 0.436, 0] },
    { id: 'b', vec: [0.88, 0.47, 0] },
  ]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '高度相关', {});
  assert('normal top≥high → 直入选', r.gated === false && r.reason === 'ok' && r.items.length === 2);
}
{
  // 灰带 top=0.60，margin=0.02 < 0.04 → flat-margin（v2.6 新阈值）
  const repo = mockRepo([
    { id: 'a', vec: [0.6, 0.8, 0] },
    { id: 'b', vec: [0.58, 0.815, 0] },
  ]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '灰带平票', {});
  assert('normal 灰带 margin<0.04 → flat-margin', r.gated === true && r.reason === 'flat-margin');
}
{
  // 灰带：top=0.70（< high 0.75），margin=0.08 ≥ 0.04 → 入选；
  // 尾部 floor = max(low 0.50, top-0.10=0.60) = 0.60 → 0.62 留、0.58 裁。
  // 这条同时守住 v2.6 的收紧：旧 tailDrop=0.15 → floor=0.55，0.58 会入选。
  const repo = mockRepo([
    { id: 'a', vec: [0.70, 0.714, 0] },
    { id: 'b', vec: [0.62, 0.785, 0] },
    { id: 'c', vec: [0.58, 0.815, 0] },
  ]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '记忆系统改到哪一步了', {});
  assert('normal 灰带 margin≥0.04 → 入选', r.gated === false && r.reason === 'ok');
  assert('normal 尾部按 top-0.10 截断（0.58 被裁）', r.items.length === 2, `n=${r.items.length}`);
  assert('normal 尾部截断后按 score 降序', r.items[0].obj.id === 'a' && r.items[1].obj.id === 'b');
}

// ── short 模式 ────────────────────────────────────────────
{
  // top=0.20 < shortFloor(0.30) → below-floor
  const repo = mockRepo([
    { id: 'a', vec: [0.2, 0.98, 0] },
    { id: 'b', vec: [0.1, 0.995, 0] },
  ]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '？', { mode: 'short' });
  assert('short 低于 shortFloor → below-floor', r.gated === true && r.reason === 'below-floor');
}
{
  // top=0.46 ≥ 0.30，margin=0.026 < 0.03 → flat-margin（「在吗」实测口径）
  const repo = mockRepo([
    { id: 'a', vec: [0.46, 0.888, 0] },
    { id: 'b', vec: [0.434, 0.901, 0] },
  ]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '在吗', { mode: 'short' });
  assert('short margin<0.03 → flat-margin', r.gated === true && r.reason === 'flat-margin');
}
{
  // margin 够但 z 不够（池≥4）：top 与其他 3 条接近 → flat-pool
  const repo = mockRepo([
    { id: 'a', vec: [0.56, 0.828, 0] },
    { id: 'b', vec: [0.52, 0.854, 0] },
    { id: 'c', vec: [0.51, 0.86, 0] },
    { id: 'd', vec: [0.50, 0.866, 0] },
  ]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '那件事呢', { mode: 'short' });
  assert('short 池≥4 且 z<2.0 → flat-pool', r.gated === true && r.reason === 'flat-pool', `z=${r.z}`);
}
{
  // 池 <4：标准差没意义 → 只信 margin（不判 z），通过则只注入 top1
  const repo = mockRepo([
    { id: 'a', vec: [0.63, 0.777, 0] },
    { id: 'b', vec: [0.47, 0.883, 0] },
    { id: 'c', vec: [0.30, 0.954, 0] },
  ]);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', '名字', { mode: 'short' });
  assert('short 池<4 不判 z（margin 足即放行）', r.gated === false && r.reason === 'ok', `z=${r.z}`);
  assert('short 通过只注入 top1', r.items.length === 1 && r.items[0].obj.id === 'a');
}

// ── z 按全池算（不是 top-k）─────────────────────────────────
{
  // 6 条候选，q=[1,0,0] → score 恰为各向量第 0 维（经 float32 存储后的值）
  const items = [
    { id: 'a', vec: [0.63, 0.777, 0] },
    { id: 'b', vec: [0.35, 0.937, 0] },
    { id: 'c', vec: [0.33, 0.944, 0] },
    { id: 'd', vec: [0.31, 0.951, 0] },
    { id: 'e', vec: [0.30, 0.954, 0] },
    { id: 'f', vec: [0.29, 0.957, 0] },
  ];
  const repo = mockRepo(items);
  const r = await retrieveForContext(repo, async () => f32([1, 0, 0]), 'u1', 'yuki', {
    mode: 'short',
    limit: 3,
  });
  const scores = items.map(({ vec }) => f32(vec)[0]);
  const full = poolStats(scores).z;
  const top3 = poolStats(scores.slice(0, 3)).z;
  assert('z 按全池算（非 top-k 截断）', Math.abs(r.z - full) < 1e-9, `z=${r.z} full=${full}`);
  assert('全池 z 大于 top-k 截断 z（截断会低估）', full > top3, `full=${full.toFixed(2)} top3=${top3.toFixed(2)}`);
  assert('short 注入仍受 limit 约束（只 top1）', r.items.length === 1);
}

// ── searchSimilar 排序与 limit ────────────────────────────
{
  const repo = mockRepo([
    { id: 'a', vec: [0.3, 0.954, 0] },
    { id: 'b', vec: [0.9, 0.436, 0] },
    { id: 'c', vec: [0.6, 0.8, 0] },
  ]);
  const hits = searchSimilar(repo, 'u1', f32([1, 0, 0]), { limit: 2 });
  assert('searchSimilar 按 score 降序', hits[0].obj.id === 'b' && hits[1].obj.id === 'c');
  assert('searchSimilar 遵守 limit', hits.length === 2);
  const all = searchSimilar(repo, 'u1', f32([1, 0, 0]), { limit: Infinity });
  assert('searchSimilar limit:Infinity 返回全池（z 计算用）', all.length === 3);
}

// ── searchSimilar 两段式 preRank（大池截到 top-k 再打分；小池全量不变）──
{
  // preRank 已硬编码开启（key=hybrid / top=10 / poolThreshold=30），不再由 config 控制
  const def = resolvePreRank(null, 'q');
  assert('resolvePreRank 无配置→硬编码 hybrid+top10+pool30', def.key === 'hybrid' && def.top === 10 && def.poolThreshold === 30 && def.queryText === 'q');
  const def2 = resolvePreRank({}, 'q');
  assert('resolvePreRank 空对象→同样硬编码', def2.key === 'hybrid' && def2.top === 10 && def2.poolThreshold === 30);
  const none = resolvePreRank({ preRank: 'none' }, 'q');
  assert('resolvePreRank 即便 config 写 none 也硬编码开启', none.key === 'hybrid' && none.top === 10 && none.poolThreshold === 30);
  const pr = resolvePreRank({ preRankWeights: { lexical: 0.5, recency: 0.2, strength: 0.3 } }, '周末');
  assert('resolvePreRank 权重来自 config（其余硬编码）', !!pr && pr.key === 'hybrid' && pr.top === 10 && pr.poolThreshold === 30 && pr.queryText === '周末');

  // 大池 40 行，全部 embedding=[1,0,0]（dot 全等），只有词面重叠区分预排序
  const big = Array.from({ length: 40 }, (_, i) => ({ id: 'a' + i, vec: [1, 0, 0] }));
  const bigRepo = mockRepo(big);
  const full = searchSimilar(bigRepo, 'u1', f32([1, 0, 0]), { limit: Infinity });
  assert('大池无 preRank 全量打分（40）', full.length === 40, `len=${full.length}`);

  // lexical 预排序：query='a5' 与 content-a5 有字 bigram 重叠，应进 top10 被打分
  const lexPr = { key: 'lexical', top: 10, poolThreshold: 30, weights: { lexical: 1 }, queryText: 'a5' };
  const cut = searchSimilar(bigRepo, 'u1', f32([1, 0, 0]), { limit: Infinity, preRank: lexPr });
  assert('大池 preRank 只给 top10 解码+dot', cut.length === 10, `len=${cut.length}`);
  assert('preRank 命中词面重叠的 a5', cut.some((h) => h.obj.id === 'a5'), `ids=${cut.map((h) => h.obj.id).join(',')}`);

  // 小池（3 行）即便开着 preRank 也不截断：池<=poolThreshold 走全量
  const smallRepo = mockRepo([
    { id: 's0', vec: [1, 0, 0] },
    { id: 's1', vec: [1, 0, 0] },
    { id: 's2', vec: [1, 0, 0] },
  ]);
  const smallPr = resolvePreRank({}, 's1');
  const small = searchSimilar(smallRepo, 'u1', f32([1, 0, 0]), { limit: Infinity, preRank: smallPr });
  assert('小池 preRank 不截断（全量 3）', small.length === 3, `len=${small.length}`);
}

// ── 短输入不再硬短路（v2.6：词表只决定改写，不决定检不检）──
{
  assert('短输入仍会走检索（mode=short 而非 return ""）',
    isShortInput('嗯') === true && !FOLLOWUP_RE.test('嗯'));
  assert('追问词表仍用于判定是否改写', FOLLOWUP_RE.test('为什么') && FOLLOWUP_RE.test('那件事呢'));
}

// ── 阈值默认值（v2.6 标定值）──────────────────────────────
{
  assert('默认 marginThresh=0.04', RETRIEVE_DEFAULTS.marginThresh === 0.04);
  assert('默认 tailDrop=0.10', RETRIEVE_DEFAULTS.tailDrop === 0.10);
  assert('默认 shortFloor=0.30', RETRIEVE_DEFAULTS.shortFloor === 0.30);
  assert('默认 shortMargin=0.03', RETRIEVE_DEFAULTS.shortMargin === 0.03);
  assert('默认 zFloor=2.0', RETRIEVE_DEFAULTS.zFloor === 2.0);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log('FAILED:');
  for (const f of failures) console.log(`  - ${f}`);
}
process.exit(fail === 0 ? 0 : 1);
