/**
 * 上下文装配器（B3）：把状态摘要 / 近期群聊 / 念头 / 用户模型拼成
 * 决策内核的 prompt（{ system, user } 两层）。
 *
 * 与旧 _buildPrompt（A/B 策略二选一、30 字引子）的区别：
 *   - 信息量接近"多条原文"方案，但数据全部来自 recent.json 零额外存储成本
 *   - 念头段是必需段：logged 念头非空时恒注入——主动消息因此出现连续性
 *     （"他提过周末看展，我记着了"），这是 L4 念头系统体验的雏形；
 *     没有这一段，B1 采的念头在 L3 只是尸体（只被标记，不被读取）
 *   - 任何一段数据缺失 → 整段省略不报错（用户模型尤其如此）
 *   - careMode（B5）进 system 层：陪伴指令是语气约束不是素材，
 *     放 user 层会被模型当成"一条待处理信息"而不是行为准则
 *   - channel（群/私聊）：状态摘要"没在群里说话/没在私聊里说话"按渠道措辞，
 *     默认 'group'（测试旧调用姿势不变）
 *
 * DSH 单入口没有独立 system 参数：两层由内核拼进 taskText 头部
 * （与被动链路一致，别想着改 dsh.mjs 的调用契约）。
 */

import { EVENT_TYPE_PROMPT_HINT } from '../../memory/event-type.mjs';

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

const fmtLocal = (ts) => {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}（周${WEEKDAYS[d.getDay()]}）`;
};

/** system 层：反元对话约束（跳元防护 = 这句 + JSON 强约束）。 */
const SYSTEM_BASE =
  '你正在进行一次例行自检。这不是用户刚刚发言，是你自己琢磨要不要主动说点什么。\n' +
  '不要提及系统、自检、自动触发这类词。只输出 JSON，不要输出其他任何内容。';

/** reflect 专用 system 开场白（heartbeat tick）：不开口，只是回想。 */
const REFLECT_SYSTEM_BASE =
  '你正在自己待着，没有打算跟任何人说话，只是随便想想。\n' +
  '不要提及系统、自检、自动触发这类词。只输出 JSON，不要输出其他任何内容。';

/** JSON 任务说明（内核的输入契约；字段与 DecisionResult 一一对应）。 */
const TASK_BLOCK = (maxChars) => `
## 任务
判断此刻值不值得主动找他搭一句话。
想他说过的事、想他可能感兴趣的东西；也可以只是突然想到什么。
只输出 JSON，格式：
{
  "internalActivity": "一句话描述此刻想说什么（不想说就写此刻的真实想法）",
  "event_type": "这句念头的事件类型（英文短标识，可选；写不出就省略）",
  "baseMotivation": 1-5 的整数,
  "shouldSpeak": true 或 false,
  "message": "shouldSpeak 为 true 时要说的那句话（${maxChars} 字以内，口语，一条就够；可带至多一个 [表情:NAME] 表情包，NAME 从你人格里知道的那些选，不知道有哪些 NAME 就写 [表情:?]，系统会给你当前可用列表再选），否则 null",
  "voice": "想附语音时填情绪名（从你熟悉的情绪里选，拿不准 default），不想发语音就 null",
  "userStateGuess": "一句话推测主人现在可能在干嘛/什么心情（可选，仅记录不外发）",
  "usedThoughtIds": "你这句话实际依据了念头段里的哪几条（填 #id 数组，如 [\"#t_xxx\"]；没依据就 []）"
}

event_type 说明（可选字段，写不出就整个省略，系统会给它兜底）：
${EVENT_TYPE_PROMPT_HINT}`;

/** reflect 任务说明（heartbeat tick）：两字段必填 + 可选标注（§8.1，v2.4 增强）。 */
const REFLECT_TASK_BLOCK = `
## 任务
你现在没打算开口。回顾一下最近几天你们聊过什么、你记着的关于他的事，
产生一个你之后可能问他、或想接着聊的念头。
只输出 JSON，格式：
{
  "internalActivity": "一句话描述此刻想到什么（值得之后问/聊的具体事）",
  "event_type": "这句念头的事件类型（英文短标识，可选；写不出就省略）",
  "baseMotivation": 1-5 的整数,
  "importance": 0 到 1 的小数（这条念头有多重要，可选）,
  "decayTau": 5、30 或 90（这条念头大概几天后就无所谓了，可选）,
  "expiresAt": "如果是限期的事（比如「明天问他」）填 ISO 时间，否则 null",
  "underlying_observation": "这条念头背后的事实观察（一句话，可选，如「他昨天熬到很晚」）"
}

event_type 说明（可选字段，写不出就整个省略，系统会给它兜底）：
${EVENT_TYPE_PROMPT_HINT}`;

export class Assembler {
  /**
   * @param {{cfg:object, log?:Function}} opts
   */
  constructor({ cfg, log }) {
    this.cfg = cfg || {};
    this.log = log || (() => {});
  }

  /**
   * @param {{st:object, recent:Array, thoughts:Array, lookback?:Array,
   *          userModel:object|null,
   *          cfg:object, now:number, displayName:string, channel?:'group'|'private',
   *          mode?:'decide'|'reflect'}} input
   *   mode='decide'（缺省）：开口决策 prompt（旧调用姿势不变）；
   *   mode='reflect'：heartbeat tick 内省 prompt——状态摘要只留时间，
   *   任务换成两字段，素材段（recent/thoughts/userModel）完全复用。
   *   lookback（§6 回看通道，v2.4）：最近 24h 说过的 consumed 念头，只读日志视图。
   * @returns {{system:string, user:string}}
   */
  build({ st, recent = [], thoughts = [], lookback = [], userModel = null, now, displayName = '主人', channel = 'group', mode = 'decide' }) {
    const maxChars = this.cfg.kernel?.maxChars ?? this.cfg.limits?.maxChars ?? 60;
    const idleMinutes = st?.lastInteractionAt ? Math.max(1, Math.round((now - st.lastInteractionAt) / 60000)) : 0;
    const dailyCap = this.cfg.probe?.dailyCap ?? this.cfg.limits?.perUserDaily ?? 3;
    const today = st?.proactiveDay === dayKey(now) ? st.proactiveToday : 0;
    const where = channel === 'private' ? '私聊' : '群';
    const isReflect = mode === 'reflect';

    const parts = [];

    // ── 状态摘要：reflect 只留时间（idleMinutes/proactiveToday 是"要不要开口"的
    //    条件，对内省无意义；时间有用——内省要感知上午还是深夜）──
    if (isReflect) {
      parts.push(`## 状态摘要\n- 当前本地时间：${fmtLocal(now)}`);
    } else {
      parts.push(
        `## 状态摘要\n` +
          `- 主人已 ${idleMinutes} 分钟没在${where}里说话\n` +
          `- 当前本地时间：${fmtLocal(now)}\n` +
          `- 今天你已经主动搭话 ${today} 次（上限 ${dailyCap}）`
      );
    }

    // ── 近期群聊（只记用户侧；bot 说过什么 active session 自己知道）──
    if (recent.length > 0) {
      const lines = recent.map((r) => `${r.name || r.userId}: ${r.text}`).join('\n');
      parts.push(`## 近期群聊（${displayName}说过的话）\n${lines}`);
    }

    // ── 念头列表（必需段：非空时恒在；reflect 也看自己的旧念头——内省要连续性）──
    // 行格式（§5.4 v2.4）：#id 供 decide 回报 usedThoughtIds；时效/强度标注供
    // 模型判断「这条还能不能提」。content 不可改（B0 冻结）。
    if (thoughts.length > 0) {
      const lines = thoughts
        .map((t) => {
          const tags = [`#${t.id}`];
          if (t.expiresAt != null) tags.push(`时效|至 ${fmtLocal(Date.parse(t.expiresAt))}`);
          else tags.push(`强度 ${Number(t.strength ?? 1).toFixed(1)}`);
          if (t.status === 'consolidated') tags.push('已巩固');
          return `- ${tags.join(' | ')} ${t.content}`;
        })
        .join('\n');
      parts.push(`## 你记着的念头（content 不可改，是当时的原话）\n${lines}`);
    }

    // ── 回看段（§6，v2.4）：最近说过的 consumed 念头，只读——知道别重复提 ──
    if (lookback.length > 0) {
      const lines = lookback
        .map((t) => `- ${fmtLocal(Date.parse(t.consumedAt))} ${t.content}`)
        .join('\n');
      parts.push(`## 最近说过的（回看，别重复这些话题）\n${lines}`);
    }

    // ── 用户模型段（B5：话题 / 活跃时段 / 主人事实；无数据整段省略）──
    const modelBlock = this._userModelBlock(userModel);
    if (modelBlock) parts.push(modelBlock);

    // ── JSON 任务说明（按 mode 选）──
    parts.push(isReflect ? REFLECT_TASK_BLOCK : TASK_BLOCK(maxChars));

    return {
      system: this._systemBlock(userModel?.careMode === true, isReflect),
      user: parts.join('\n\n'),
    };
  }

  /** system 层：反元对话约束 + 陪伴模式指令（B5）+ 信条块（B6，空则省略）。 */
  _systemBlock(careMode = false, isReflect = false) {
    let out = isReflect ? REFLECT_SYSTEM_BASE : SYSTEM_BASE;
    if (careMode) {
      out +=
        '\n\n## 当前模式：陪伴\n' +
        '主人最近情绪不太好。不耍宝、不玩梗，短句，先问状态再说别的。';
    }
    // creed 兼容两种配置形态：数组（B3 测试直传）或 { lines: [...] }（config.json 块）
    const raw = this.cfg.creed;
    const creed = Array.isArray(raw) ? raw : Array.isArray(raw?.lines) ? raw.lines : [];
    if (creed.length > 0) {
      out += `\n\n## 你的信条（身份锚，任何决定都对照这几条）\n` +
        creed.map((c, i) => `${i + 1}. ${c}`).join('\n');
    }
    return out;
  }

  /** 用户模型段（B5）：话题 / 活跃时段 / 主人事实；全空则整段省略。 */
  _userModelBlock(userModel) {
    if (!userModel) return null;
    const lines = [];
    if (Array.isArray(userModel.topics) && userModel.topics.length > 0) {
      lines.push(`## 他常聊的话题\n${userModel.topics.map((t) => t.name).join('、')}`);
    }
    if (Array.isArray(userModel.activeHours) && userModel.activeHours.length > 0) {
      const hours = userModel.activeHours.map((h) => `${h.hour} 点`).join('、');
      lines.push(`## 他通常活跃的时段\n${hours}左右在线`);
    }
    // TODO 是否已重复
    if (Array.isArray(userModel.notes) && userModel.notes.length > 0) {
      lines.push(`## 你记着的关于他的事\n${userModel.notes.map((n) => `- ${n}`).join('\n')}`);
    }
    if (lines.length === 0) return null;
    return lines.join('\n\n');
  }
}

const dayKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
