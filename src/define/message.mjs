import { sessionKey } from '../utils/keys.mjs';

/**
 * 入站消息解析层（纯函数，无 I/O、无状态）。
 *
 * 从 router.mjs 抽出的原因：这一段是"把 OneBot 事件变成一个可判定的 hit"，
 * 全部是确定性的数据变换，跟队列/发送/额度没有关系。抽出来后可以直接
 * 用事件字面量单测，不用装配整个 Router。
 *
 * 职责边界：
 *   summarizeEvent  事件 → 一行日志（不展开 data，避免图片 base64 撑爆日志）
 *   parseSegments   消息段数组 → text / at / reply / 图片 分类结果
 *   parseMessage    事件 + selfId → hit（会话路由字段 + 内容 + 段解析结果）
 *   buildTaskText   hit → 喂给 DSH 的文本（含引用块与主人标记）
 *   resolveReplies  引用消息展开（唯一 async，需要注入 getMsg）
 */

const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * 段解析需要的图片体积上限（来自 config.vision）。
 *
 * 注意：`maxImages`（每轮最多看几张）**不在这里**——数量截断在 router 每轮只做一次，
 * 作用于「主消息图 + 引用图 + 合并窗口内所有消息图」的合集。放在段解析里会让
 * 一条消息的图还没进队列就被砍，引用图还得跟主消息图抢名额。
 *
 * @param {object} [config]
 */
export function visionLimits(config) {
  return {
    maxBytes: config?.vision?.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES,
  };
}

/**
 * 入口摘要：把消息事件压缩成一行日志。
 *
 * 只提取标量字段、消息段类型计数和文本预览，**不展开 `message[].data`**，
 * 避免图片 base64 / forward 嵌套内容把日志撑爆。
 *
 * @param {object} event OneBot 11 消息事件
 * @returns {string} 形如 `pt=message mt=group gid=123 uid=456 mid=789 self=1 segs=[textx1,atx1] text="hi"`
 */
export function summarizeEvent(event) {
  const msg = Array.isArray(event?.message) ? event.message : [];
  const segCounts = {};
  let textPreview = '';
  for (const seg of msg) {
    const t = seg?.type || 'unknown';
    segCounts[t] = (segCounts[t] || 0) + 1;
    if (t === 'text' && typeof seg.data?.text === 'string') textPreview += seg.data.text;
  }
  const segSummary = Object.entries(segCounts).map(([k, v]) => `${k}x${v}`).join(',') || '-';
  const preview = textPreview.length > 80 ? textPreview.slice(0, 80) + '…' : textPreview;
  return [
    `pt=${event?.post_type ?? '-'}`,
    `mt=${event?.message_type ?? '-'}`,
    `sub=${event?.sub_type ?? '-'}`,
    `gid=${event?.group_id ?? '-'}`,
    `uid=${event?.user_id ?? '-'}`,
    `mid=${event?.message_id ?? '-'}`,
    `self=${event?.self_id ?? '-'}`,
    `segs=[${segSummary}]`,
    `text=${JSON.stringify(preview)}`,
  ].join(' ');
}

/**
 * 解析消息段数组：段类型分类 + 图片大小预判/截断。纯同步、无副作用。
 *
 * 主消息与 reply 引用消息共用本函数，保证两者解析口径一致。
 *
 * 「@他人」渲染：at 段的 qq 既不是 "all"（@全体成员）也不是 selfId
 * （@机器人自己）时，在 text 的原始位置插入 `[at:QQ]` 占位符，让 agent
 * 看得见消息 @ 了谁。@ 机器人与 @ 全体成员不进 text——门禁判定走 atSelf /
 * atAll 布尔值，文本侧保持现状。占位符风格对齐 deliver 侧的 [表情:NAME]，
 * 将来若要做 QQ→昵称映射可无歧义替换。selfId 缺省（null）时无法区分
 * 自己，非 all 的 at 全部渲染。
 *
 * 图片预判只排除 `file_size` 明确超限的段；`file_size` 缺失（0）时放行，
 * 由视觉层下载时再兜底判断。
 *
 * 数量截断是**调用方可选**的：limits 里给了 maxImages 才截。
 * 主链路（router）走 `visionLimits`，**故意不带 maxImages**——数量截断由 router
 * 在每轮做一次（见 router._processVisionAsync），放在这里会让一条消息的图还没
 * 进队列就被砍、引用图还得跟主消息图抢名额。
 * 收集链路（`index.mjs` 的 COLLECT_LIMITS）带 maxImages=10，用来防一条消息
 * 十几张图瞬间打爆待处理队列——它跟视觉链路的目标不同，所以保留。
 *
 * @param {object[]} segments 消息段数组
 * @param {{maxBytes?:number, maxImages?:number}} [limits]
 * @param {number|string} [selfId] 机器人 QQ，用于把「@自己」排除出占位符渲染
 * @returns {{
 *   text: string,
 *   atList: string[],
 *   replies: string[],
 *   faces: object[],
 *   records: object[],
 *   forwards: object[],
 *   images: Array<{url?:string, file?:string, fileSize:number}>,
 *   totalImages: number,
 *   rejectedImages: number
 * }}
 */
export function parseSegments(segments, limits = {}, selfId = null) {
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  // 不给 maxImages 就一条不截（主链路如此，数量截断在 router 每轮做一次）
  const maxImages = limits.maxImages ?? Infinity;
  const selfStr = selfId != null ? String(selfId) : null;

  const textParts = [];
  const atList = [];
  const replies = [];
  const faces = [];
  const records = [];
  const forwards = [];
  const allImages = [];

  for (const seg of segments) {
    const type = seg?.type;
    const data = seg?.data || {};
    switch (type) {
      case 'text':
        if (typeof data.text === 'string') textParts.push(data.text);
        break;
      case 'at':
        // data.qq 可能是数字，也可能是特殊值 "all"
        if (data.qq != null) {
          const qq = String(data.qq);
          atList.push(qq);
          // 「@他人」→ [at:QQ] 占位符；@自己（selfStr）与 @全体成员（all）不渲染
          if (qq !== 'all' && qq !== selfStr) textParts.push(`[at:${qq}]`);
        }
        break;
      case 'reply':
        if (data.id != null) replies.push(String(data.id));
        break;
      case 'face':
      case 'mface':
        faces.push(data);
        break;
      case 'record':
        records.push(data);
        break;
      case 'forward':
        // data.content 内是嵌套 message 数组，需要时由下游递归展开
        forwards.push(data);
        break;
      case 'image':
        if (data.url || data.file) allImages.push(seg);
        break;
      default:
        break;
    }
  }

  // —— 图片过滤（体积必过滤，数量按调用方给的 maxImages 可选截）——
  // 主链路不带 maxImages，所以它拿到的 rejectedImages 语义纯粹是「图太大」，
  // 不必再跟「本轮超 maxImages」分开，也就不用拆成两个桶。
  // 引用图也不必再跟主消息图抢名额。
  const sizeOk = allImages.filter((s) => {
    const size = Number(s.data?.file_size || 0);
    return !size || size <= maxBytes;
  });
  const accepted = sizeOk.slice(0, maxImages);

  return {
    text: textParts.join(''),
    atList,
    replies,
    faces,
    records,
    forwards,
    images: accepted.map((s) => ({
      url: s.data.url,
      file: s.data.file,
      fileSize: Number(s.data.file_size || 0),
    })),
    totalImages: allImages.length,
    // 主链路（不带 maxImages）里这就是"因体积超限被排掉的张数"
    rejectedImages: allImages.length - accepted.length,
  };
}

/**
 * 统一解析消息事件：段类型分类 + 会话字段构造。
 *
 * 纯同步、无副作用（不写 seen、不调 API、不跑净化链），
 * 所有"要不要回复"的判断留给 guard。
 *
 * 返回对象同时包含：
 *   1. 会话路由字段：kind / scope / targetId / sessionKey / groupId / messageType
 *   2. 发送者与内容：userId / senderName / isMaster / selfId / text / messageId
 *   3. 段解析结果：segments / images / totalImages / rejectedImages /
 *                  atSelf / atAll / atList / replies / faces / records / forwards
 *   4. reply 展开占位：replied（由 {@link resolveReplies} 异步填充，可直接先给空数组）
 *
 * text 中的「@他人」已渲染为 `[at:QQ]` 占位符（@ 机器人与 @全体成员不渲染）。
 *
 * @param {object} event OneBot 11 消息事件
 * @param {number|string} [selfId] 机器人 QQ，用于判定是否 @ 自己
 * @param {{perms?:object, limits?:object}} [opts]
 * @returns {null | object} 非消息事件 / 未知 message_type 时返回 null
 */
export function parseMessage(event, selfId, opts = {}) {
  if (!event || event.post_type !== 'message') return null;
  if (!Array.isArray(event.message)) return null;
  if (event.message_type !== 'group' && event.message_type !== 'private') return null;

  const s = parseSegments(event.message, opts.limits, selfId);

  const sender = event.sender || {};
  const userId = Number(event.user_id);
  const senderName = (sender.card || sender.nickname || String(event.user_id)).trim();
  const isMaster = opts.perms ? opts.perms.has(userId, '*') : false;

  let kind, scope, targetId, groupId = null;
  if (event.message_type === 'group') {
    kind = 'group';
    scope = 'group';
    groupId = Number(event.group_id);
    targetId = groupId;
  } else {
    kind = 'private';
    scope = 'private';
    targetId = userId;
  }

  const selfStr = selfId != null ? String(selfId) : null;

  return {
    // 会话路由
    kind,
    scope,
    targetId,
    sessionKey: sessionKey(userId, scope), // 群聊沿用 "<QQ号>"，私聊 "private:<QQ号>"
    groupId,
    messageType: event.message_type,
    // 发送者
    userId,
    senderName,
    isMaster,
    selfId: selfStr,
    // 内容
    text: s.text,
    messageId: event.message_id,
    // 段解析结果
    segments: event.message,
    images: s.images,
    totalImages: s.totalImages,
    rejectedImages: s.rejectedImages,
    atSelf: selfStr != null && s.atList.includes(selfStr),
    atAll: s.atList.includes('all'),
    atList: s.atList,
    replies: s.replies,
    faces: s.faces,
    records: s.records,
    forwards: s.forwards,
    // reply 展开结果（resolveReplies 填充）
    replied: [],
  };
}

/**
 * 拼给 agent 的输入文本。
 *
 * 若有引用消息，先按 replied 顺序拼出引用块，再拼发送者头与正文。
 * 引用里的图片以 `[N张图]` 标注，实际内容由视觉流程补充描述。
 *
 * @param {object} hit
 * @returns {string}
 */
const fmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function buildTaskText(hit) {
  const time = fmt.format(new Date()); 
  const prefix = `(${time}) ${hit.senderName}(${hit.userId})：`;
  const masterTag = hit.isMaster ? '（来自主人）' : '';

  let quoted = '';
  const replied = hit.replied || [];
  if (replied.length > 0) {
    quoted =
      replied
        .map((r) => {
          const img = r.totalImages ? ` [${r.totalImages}张图]` : '';
          return `（引用消息 ${r.id}：${r.text || '[无文本]'}${img}）`;
        })
        .join('\n') + '\n';
  }

  const body = hit.text.includes('\n')
    ? `${masterTag}${prefix}\n${hit.text}`
    : `${masterTag}${prefix}${hit.text}`;
  return quoted + body;
}

/**
 * 展开 reply 段：对每个被引用 message_id 调 getMsg，结果写入 hit.replied。
 *
 * 必须在准入判定通过之后调用，避免对不回复的消息浪费 API 请求；
 * 放在去重标记之后，防止并发重复拉取。
 *
 * 单个引用失败（已撤回 / 太久远 / getMsg 未注入）时跳过并记日志，
 * 不阻塞主流程——此时 replied 里不出现该项，下游按"无引用"处理。
 *
 * 每条 replied 项：{ id, text, images, totalImages, rejectedImages, segments }
 * 引用里的图片与主消息图片**分开存放**，到 router 里合并后统一按每轮 maxImages 截断
 *（各自先截的话，引用图会挤掉主消息图的名额）。
 * 引用消息的 text 与主消息同口径：「@他人」渲染为 [at:QQ] 占位符，
 * @ 机器人与 @ 全体成员不渲染（用 hit.selfId 判定）。
 *
 * @param {object} hit 原地写 replied
 * @param {{getMsg?:Function, log?:Function, limits?:object}} opts
 * @returns {Promise<void>}
 */
export async function resolveReplies(hit, { getMsg, log, limits } = {}) {
  if (!getMsg || !hit.replies?.length) return;

  for (const id of hit.replies) {
    try {
      const msg = await getMsg(id);
      if (!msg || !Array.isArray(msg.message)) continue;
      const s = parseSegments(msg.message, limits, hit.selfId);
      hit.replied.push({
        id,
        text: s.text,
        images: s.images,
        totalImages: s.totalImages,
        rejectedImages: s.rejectedImages,
        segments: msg.message,
      });
    } catch (e) {
      log?.(`[router] get_msg ${id} failed: ${e.message}`);
    }
  }
}
