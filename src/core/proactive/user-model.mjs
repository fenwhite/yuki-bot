import { docHandle } from '../../store/ports.mjs';

/**
 * 用户模型（B5）：data/proactive/users/<qq>/user-model.json。
 *
 * Sophia 用户建模的本地化：全部规则式、零额外 LLM 调用——被动回复成功
 * （onInteraction）时顺带更新，不碰主链路（任何异常只 log）。
 *
 *   affect        正/负向词表计情绪 streak（连续负向 ≥ careNegStreak → careMode）
 *   topics        #xxx# 与「xxx」提取，name→count，超出 maxTopics 丢最早插入的
 *   activeHours   互动发生的小时（0-23）聚合成 {hour: count}，snapshot 取 top 3
 *   responsiveness  主人回应主动消息的间隔；截断均值（丢一个最高一个最低），
 *                 单条极值（秒回/隔天回）带不漂
 *   notes         :: note= 顺带记的主人事实，FIFO 上限 notesMax
 *
 * careMode 不改变任何硬判定（探针/闸都不读它），只进两处：
 *   ① probe 成功返回的 softSignals.careMode（heartbeat 观测）
 *   ② assembler 的 system 层陪伴指令（换语气不安静）
 */

const DEFAULT_POS_WORDS = [
  '开心', '高兴', '哈哈', '嘻嘻', '喜欢', '想吃', '好玩', '不错', '真棒',
  '谢谢', '感谢', '好看', '期待', '舒服', '满意', '可爱', '有趣', '过瘾', '么么', '爱你',
];

const DEFAULT_NEG_WORDS = [
  '累', '烦', '难过', '不开心', '郁闷', '气死', '讨厌', '好惨', '崩溃',
  '焦虑', '压力', '头疼', '胃疼', '失眠', '挨训', '被骂', '心累', '委屈', '好困', '不想干',
];

/** 截断均值：少于 3 个样本退化为普通均值；≥3 丢一个最高一个最低。 */
export function truncatedMean(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  if (samples.length < 3) {
    return Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const trimmed = sorted.slice(1, -1);
  return Math.round(trimmed.reduce((a, b) => a + b, 0) / trimmed.length);
}

/**
 * activeHours 规整：新格式 {hour: count} 原样收（顺手滤脏值）；老格式是原始
 * 小时数组 [20,20,...]——load 时折叠成聚合值，历史数据不丢、无需单独迁移。
 * 两者都不是 → 空对象。
 */
function foldActiveHours(raw) {
  if (Array.isArray(raw)) {
    const out = {};
    for (const h of raw) {
      const hour = Number(h);
      if (Number.isInteger(hour) && hour >= 0 && hour <= 23) out[hour] = (out[hour] ?? 0) + 1;
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const hour = Number(k);
      const count = Number(v);
      if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(count) && count > 0) {
        out[hour] = count;
      }
    }
    return out;
  }
  return {};
}

export const emptyUserModel = (qq) => ({
  qq: String(qq),
  affect: { posStreak: 0, negStreak: 0 },
  topics: {},
  activeHours: {},
  responsiveness: { avgReplyMs: null, samples: [] },
  notes: [],
});

/** 读盘恢复：缺字段用默认值补（配置/代码升级后老数据不炸）。 */
export function reviveUserModel(raw, qq) {
  const base = emptyUserModel(qq);
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    qq: String(qq),
    affect: { ...base.affect, ...(raw.affect || {}) },
    responsiveness: {
      avgReplyMs: raw.responsiveness?.avgReplyMs ?? null,
      samples: Array.isArray(raw.responsiveness?.samples) ? raw.responsiveness.samples : [],
    },
    topics: raw.topics && typeof raw.topics === 'object' ? raw.topics : {},
    activeHours: foldActiveHours(raw.activeHours),
    notes: Array.isArray(raw.notes) ? raw.notes : [],
  };
}

export class UserModelStore {
  /**
   * @param {{doc?:object, name?:string, qq?:string, careNegStreak?:number,
   *          notesMax?:number, maxTopics?:number, responsivenessSamples?:number,
   *          posWords?:string[], negWords?:string[], now?:()=>number, log?:Function}} opts
   *   doc+name=端口签名（storage-plan；file 驱动已移除，无 {path} 旧签名）
   */
  constructor({
    doc,
    name,
    qq,
    careNegStreak,
    notesMax,
    maxTopics,
    responsivenessSamples,
    posWords,
    negWords,
    now,
    log,
  }) {
    this.store = docHandle({ doc, name, log });
    this.now = now || (() => Date.now());
    this.log = log || (() => {});
    this.careNegStreak = careNegStreak ?? 2;
    this.notesMax = notesMax ?? 20;
    this.maxTopics = maxTopics ?? 30;
    this.responsivenessSamples = responsivenessSamples ?? 20;
    this.posWords = Array.isArray(posWords) && posWords.length > 0 ? posWords : DEFAULT_POS_WORDS;
    this.negWords = Array.isArray(negWords) && negWords.length > 0 ? negWords : DEFAULT_NEG_WORDS;
    // 真实 qq 由调用方传入（目录名即 qq，Map key 现成）；缺失时退化为空串，
    // load 再兜底读文件里的旧值。不传的后果是 data.qq 恒空——曾因此
    // user-model.json 的 qq 字段从落盘第一天起就是 ""（自反馈闭环：
    // 读回 '' 写回 ''），故创建处必须传。
    this.qq = String(qq ?? '');
    this.data = emptyUserModel(this.qq);
  }

  async load() {
    const raw = await this.store.read();
    this.data = reviveUserModel(raw, this.qq || raw?.qq || '');
    return this;
  }

  /** careMode：负向情绪连续 streak 达阈值（阈值进配置，默认 2）。 */
  get careMode() {
    return this.data.affect.negStreak >= this.careNegStreak;
  }

  /**
   * 一条被动互动（主人的群消息）：情绪 streak + 话题 + 活跃时段。
   * @param {{text:string, ts?:number}} msg
   */
  observeChat({ text, ts }) {
    try {
      const t = String(text ?? '');
      const when = ts ?? this.now();

      const { pos, neg } = this._score(t);
      if (pos > neg) {
        this.data.affect.posStreak += 1;
        this.data.affect.negStreak = 0;
      } else if (neg > pos) {
        this.data.affect.negStreak += 1;
        this.data.affect.posStreak = 0;
      } else {
        // 中性/无信号： streak 清零——careMode 要的是"连续"低落
        this.data.affect.posStreak = 0;
        this.data.affect.negStreak = 0;
      }

      for (const topic of this._extractTopics(t)) {
        if (!(topic in this.data.topics) && Object.keys(this.data.topics).length >= this.maxTopics) {
          delete this.data.topics[Object.keys(this.data.topics)[0]]; // FIFO 丢最早插入
        }
        this.data.topics[topic] = (this.data.topics[topic] ?? 0) + 1;
      }

      // 聚合存储：{hour: count}——最多 24 个键，天然有界，无需截尾
      const hour = new Date(when).getHours();
      this.data.activeHours[hour] = (this.data.activeHours[hour] ?? 0) + 1;

      return this._save();
    } catch (e) {
      this.log(`[user-model] observeChat failed (ignored): ${e.message}`);
    }
  }

  /**
   * 主人回应了主动消息：间隔进响应率样本（截断均值防极值漂移）。
   * @param {number} replyMs 从主动发送到主人回话的毫秒数
   */
  observeReply(replyMs) {
    try {
      const ms = Number(replyMs);
      if (!Number.isFinite(ms) || ms <= 0) return;
      const s = this.data.responsiveness.samples;
      s.push(Math.round(ms));
      if (s.length > this.responsivenessSamples) s.shift();
      this.data.responsiveness.avgReplyMs = truncatedMean(s);
      return this._save();
    } catch (e) {
      this.log(`[user-model] observeReply failed (ignored): ${e.message}`);
    }
  }

  /** :: note= 顺带记主人事实（FIFO）。 */
  addNote(content) {
    try {
      const c = String(content ?? '').trim();
      if (!c) return;
      this.data.notes.push(c);
      if (this.data.notes.length > this.notesMax) {
        this.data.notes.splice(0, this.data.notes.length - this.notesMax);
      }
      return this._save();
    } catch (e) {
      this.log(`[user-model] addNote failed (ignored): ${e.message}`);
    }
  }

  /** 给装配器的视图（topics top5 / 活跃时段 top3 / 全量 notes）。 */
  snapshot() {
    const d = this.data;
    const topics = Object.entries(d.topics)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
    const activeHours = Object.entries(d.activeHours)
      .map(([hour, count]) => ({ hour: Number(hour), count }))
      .sort((a, b) => b.count - a.count || a.hour - b.hour)
      .slice(0, 3);
    return {
      careMode: this.careMode,
      affect: { ...d.affect },
      topics,
      activeHours,
      responsiveness: {
        avgReplyMs: d.responsiveness.avgReplyMs,
        samples: d.responsiveness.samples.length,
      },
      notes: [...d.notes],
    };
  }

  _score(text) {
    let pos = 0;
    let neg = 0;
    for (const w of this.posWords) if (text.includes(w)) pos++;
    for (const w of this.negWords) if (text.includes(w)) neg++;
    return { pos, neg };
  }

  _extractTopics(text) {
    const out = [];
    const re = /#([^#\s]{1,12})#|「([^」]{1,20})」/g;
    let m;
    while ((m = re.exec(text)) !== null) out.push(m[1] ?? m[2]);
    return out;
  }

  _save() {
    return this.store.write(this.data);
  }
}
