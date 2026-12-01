/**
 * event_type 契约测试（docs/event-type-plan.md §3.1 / P1）。
 *
 * 覆盖：格式校验与归一化 / `src.*` 保留命名空间 / 撞名问题（reflect）/
 * 安全兜底 / 幂等。运行：node test/event-type-check.mjs
 */
import {
  EVENT_TYPE_RE,
  EVENT_TYPE_MAX_LEN,
  EVENT_TYPE_SUGGESTIONS,
  EVENT_TYPE_PROMPT_HINT,
  normalizeEventType,
  isValidEventType,
  sourceFallbackEventType,
  resolveEventType,
  isFallbackEventType,
  canMergeByEventType,
} from '../src/memory/event-type.mjs';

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

// ============================================================
// 1. 合法值（开放命名空间：一级 + 二级都收）
// ============================================================
for (const ok of [
  'naming', 'calling', 'technical', 'reflect', 'daily', 'plan',
  'emotion.missed', 'plan.promise', 'meta.gate', 'a', 'a1_b', 'x9',
]) {
  assert(`合法：${ok}`, isValidEventType(ok));
}

// ============================================================
// 2. 归一化（trim / 小写 / 空白转下划线）
// ============================================================
{
  const cases = [
    ['  naming  ', 'naming'],
    ['Technical', 'technical'],
    ['Technical Review', 'technical_review'],
    [' PLAN.Promise ', 'plan.promise'],
    ['Emotion.missed', 'emotion.missed'],
  ];
  for (const [input, want] of cases) {
    const got = normalizeEventType(input);
    assert(`归一化 ${JSON.stringify(input)} → ${want}`, got === want, `got=${got}`);
  }
  // 幂等：归一化结果再走一次不变
  assert('归一化幂等', normalizeEventType(normalizeEventType(' PLAN.Promise ')) === 'plan.promise');
}

// ============================================================
// 3. 非法值（含类型与非字符串）
// ============================================================
for (const bad of [
  null, undefined, 123, {}, [], true, '', '   ',
  '1naming',        // 数字开头
  '_naming',        // 下划线开头
  'Naming!',        // 非法字符
  'a.b.c',          // 两级命名空间
  'naming.',        // 点后为空
  '.naming',        // 点前为空
  'naming|src:chat',// header 串（不是 et）
  'a'.repeat(EVENT_TYPE_MAX_LEN + 1), // 超长
]) {
  assert(`非法：${JSON.stringify(bad)}`, normalizeEventType(bad) === null, '被误收');
}
assert(`长度上限边界 ${EVENT_TYPE_MAX_LEN} 字符收`, normalizeEventType('a'.repeat(EVENT_TYPE_MAX_LEN)) !== null);

// ============================================================
// 4. src.* 保留命名空间（核心修正：原方案 fallback 值与推荐词表撞名）
// ============================================================
{
  assert('LLM 输出 src.chat 被拒（保留命名空间）', normalizeEventType('src.chat') === null);
  assert('LLM 输出 src.heartbeat 被拒', normalizeEventType('src.heartbeat') === null);
  assert('LLM 输出 src. 前缀一律被拒', normalizeEventType('src.whatever') === null);

  // 撞名问题的正面验证：LLM 自拟的 reflect 与 fallback 的 src.reflect 必须可分
  const llmReflect = normalizeEventType('reflect');
  const fbReflect = sourceFallbackEventType('reflect');
  assert('LLM 自拟 reflect ≠ fallback src.reflect（撞名已解除）',
    llmReflect === 'reflect' && fbReflect === 'src.reflect' && llmReflect !== fbReflect);
  assert('fallback 值可被 isFallbackEventType 识别', isFallbackEventType(fbReflect) === true);
  assert('LLM 自拟值不被误判为 fallback', isFallbackEventType(llmReflect) === false);
}

// ============================================================
// 5. 安全兜底（每个 source 都有非 NULL 落点）
// ============================================================
{
  assert('chat → src.chat', sourceFallbackEventType('chat') === 'src.chat');
  assert('heartbeat → src.heartbeat', sourceFallbackEventType('heartbeat') === 'src.heartbeat');
  assert('reflect → src.reflect', sourceFallbackEventType('reflect') === 'src.reflect');
  assert('未知 source → src.unknown（绝不返回 NULL）', sourceFallbackEventType('weird') === 'src.unknown');
  assert('null source → src.unknown', sourceFallbackEventType(null) === 'src.unknown');

  // 兜底值本身必须"看起来合法"——否则下游统计/分组会看到畸形串
  for (const s of ['chat', 'heartbeat', 'reflect', 'weird']) {
    assert(`兜底值格式合法：${s}`, EVENT_TYPE_RE.test(sourceFallbackEventType(s)));
  }
}

// ============================================================
// 6. resolveEventType 完整链
// ============================================================
{
  const a = resolveEventType('naming', 'chat');
  assert('合法值直接采信（fallback=false）', a.eventType === 'naming' && a.fallback === false);

  const b = resolveEventType(undefined, 'chat');
  assert('缺失 → 兜底（fallback=true）', b.eventType === 'src.chat' && b.fallback === true);

  const c = resolveEventType('Naming!', 'heartbeat');
  assert('非法值 → 兜底（fallback=true）', c.eventType === 'src.heartbeat' && c.fallback === true);

  const d = resolveEventType('src.chat', 'chat');
  assert('伪造 fallback 前缀 → 仍走兜底', d.eventType === 'src.chat' && d.fallback === true);

  assert('resolve 永不返回 null/undefined',
    [a, b, c, d].every((r) => typeof r.eventType === 'string' && r.eventType.length > 0));
}

// ============================================================
// 7. prompt 片段（assembler 与回填脚本共用同一口径）
// ============================================================
{
  assert('推荐词表 6–8 个（字段越少模型越稳）',
    EVENT_TYPE_SUGGESTIONS.length >= 5 && EVENT_TYPE_SUGGESTIONS.length <= 8,
    `n=${EVENT_TYPE_SUGGESTIONS.length}`);
  assert('词表里每个值本身合法', EVENT_TYPE_SUGGESTIONS.every(([k]) => isValidEventType(k)));
  // 词表里不能有 src.*（会教模型去用保留命名空间）
  assert('词表不含保留命名空间', EVENT_TYPE_SUGGESTIONS.every(([k]) => !k.startsWith('src.')));
  assert('prompt 片段含全部推荐值', EVENT_TYPE_SUGGESTIONS.every(([k]) => EVENT_TYPE_PROMPT_HINT.includes(k)));
  assert('prompt 片段声明了 src. 保留', EVENT_TYPE_PROMPT_HINT.includes('src.'));
}

// ============================================================
// 8. 去重硬规则 canMergeByEventType（方案 §3.3；正反两侧都要覆盖）
// ============================================================
{
  // 真实 et：必须相同才允许合并
  assert('同 et → 可合并', canMergeByEventType('naming', 'naming') === true);
  assert('异 et → 不合并（保护共享专名的多条念头）',
    canMergeByEventType('naming', 'calling') === false);
  assert('异 et（含命名空间）→ 不合并', canMergeByEventType('plan.promise', 'daily.plan') === false);
  assert('同命名空间 et → 可合并', canMergeByEventType('plan.promise', 'plan.promise') === true);

  // 未标注：不阻断去重（存量数据回填前全为 NULL）
  assert('两侧都未标注 → 可合并', canMergeByEventType(null, null) === true);
  assert('一侧未标注 → 可合并', canMergeByEventType('naming', null) === true);
  assert('另一侧未标注 → 可合并', canMergeByEventType(null, 'naming') === true);
  assert('空串视为未标注 → 可合并', canMergeByEventType('', 'naming') === true);

  // fallback 值 = 未标注：两个不同 fallback 不代表类型不同
  assert('两个不同 fallback → 可合并', canMergeByEventType('src.chat', 'src.heartbeat') === true);
  assert('fallback × 真实 et → 可合并', canMergeByEventType('src.chat', 'naming') === true);
  assert('真实 et × fallback → 可合并', canMergeByEventType('naming', 'src.reflect') === true);
  assert('相同 fallback → 可合并', canMergeByEventType('src.chat', 'src.chat') === true);

  // 对称性（规则必须是对称关系，否则结果依赖写入顺序）
  const samples = [null, '', 'naming', 'calling', 'src.chat', 'src.heartbeat', 'plan.promise'];
  let symmetric = true;
  for (const a of samples) {
    for (const b of samples) {
      if (canMergeByEventType(a, b) !== canMergeByEventType(b, a)) symmetric = false;
    }
  }
  assert('规则对称（结果不依赖写入顺序）', symmetric);
}

console.log(fail === 0 ? `\nALL PASS (${pass})` : `\n${fail} FAILED / ${pass + fail}`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
process.exit(fail === 0 ? 0 : 1);
